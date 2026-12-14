/**
 * Bounded, prioritised tile work (PH-09, PEWORK-90, slice 1). A deterministic state machine over a
 * `MemoryBudget` and a `ResidencyTable`: no GPU, no timers, no `Date.now`. The loader, executor and
 * retirer are injected async functions, so a test controls timing with promises it resolves by
 * hand. Time is a logical `tick` that advances once per job admitted to prepare.
 *
 * LIFECYCLE. `queued` -> `preparing` -> `pinned` -> `executing` -> `retiring` -> `done`, or
 * `cancelled` or `failed` from any non-terminal state.
 *  - PREPARE: the job is admitted when fewer than `maxPreparedJobs` jobs are preparing or pinned.
 *    Admission is ONE atomic call to `ResidencyTable.ensureResident`: it reserves every tile the
 *    job reads or writes plus its scratch (`extra`) in one transaction, evicting only unpinned,
 *    acknowledged, idle tiles and only when that is enough, and pins every tile of the job. A job
 *    is admitted whole or not at all, so it can never start on a half-reserved footprint.
 *  - PIN: tiles to read that are not resident are paged in through the loader, at most
 *    `maxPendingLoads` at a time (the rest wait in a priority-ordered load queue). The job is
 *    `pinned` when all of them are resident.
 *  - EXECUTE: at most `maxConcurrentSubmissions` jobs execute at once. Outputs become visible only
 *    through the scheduler, on executor success (`finishWrite`, which makes the tile DIRTY): an
 *    executor must not mutate resident tiles in place before it succeeds, because a failed or
 *    cancelled job is never published and leaves them as they were.
 *  - RETIRE: a job that writes tiles holds a readback ticket from execute start to the end of its
 *    retire step, at most `maxReadbacks` at once, so a backlog of readbacks stops new writers from
 *    starting (backpressure) instead of piling up memory. The retire function hands the outputs to
 *    their backing owner and acknowledges them through the context. A job is `done` when retire
 *    RETURNS, not when its outputs are backed: whatever is still dirty is listed in
 *    `unbackedOutputs` and stays resident and non-evictable. If retire fails the job fails and the
 *    outputs stay dirty: the sole copy is never dropped.
 *
 * PRIORITY AND AGING. Ranks: preview 0, commit 1, export 2, background 3 (lower runs first). A
 * queued job's effective rank is its rank minus `floor((tick - enqueuedAt) / agingTicks)`, never
 * below 0; ties go to the earlier submission. So a continuous preview stream cannot starve a
 * commit: the bound, proved in the tests, is that at most `rank * agingTicks` jobs submitted AFTER
 * a job can be admitted before it, in addition to the jobs that were already ahead of it. The bound
 * holds while resources are available; HEAD-OF-LINE: when the best queued job cannot be admitted
 * for want of memory it waits and nothing behind it is admitted, because letting small jobs pass
 * would starve the big one. Per-priority queue caps stop a preview flood from filling the door a
 * commit or export must come through. NOT preemptive: a job already prepared keeps its slot, so a
 * background job that is preparing delays a commit by at most one preparation.
 *
 * BACKPRESSURE happens before anything is allocated. `submit` allocates nothing at all: it refuses
 * with a typed value when the priority's queue is full or when the job could never fit the caps
 * beside the RETAINED pools (a pool is freed only by its owner or by a device loss, so waiting for
 * jobs to finish cannot help; submit again once the pool is gone), and otherwise only enqueues.
 * A job blocked only by dirty tiles that no backing owner acknowledges is still admitted and
 * waits: that wedge is the owner's acknowledgement problem, not a capacity one, and it is visible
 * as `diagnostics().stalled`. Memory is taken at admission, and a job
 * whose admission is refused stays queued and untouched.
 *
 * CANCELLATION releases pins, claims and the reservation exactly once, from any state. A queued
 * or preparing or pinned job releases everything at the call. An EXECUTING job is different, on
 * purpose: its pins are dropped at once and its state is `cancelled` at once, its executor is
 * handed an abort signal, but the GPU cannot be revoked, so its scratch reservation, its tiles'
 * in-flight marks and its submission slot are held until the executor settles; releasing scratch
 * a running submission still uses would let another job alias it. A job cancelled while RETIRING
 * is treated the same way, except the retire step is not aborted: it may be the transfer that
 * saves a sole copy, and dirty outputs are never discarded by cancellation. Superseding: a newer
 * preview with the same `(documentId, supersedeKey)` cancels the older one while it is queued,
 * preparing or pinned; one already executing finishes.
 *
 * RECONCILIATION. `deviceLost` and `workerRestarted` fail every job past the queue (their GPU
 * work is void), drop the table's resident tiles per `ResidencyTable.dropResident`, zero the
 * budget's bytes in the destroyed domains (pools included, reported so their owners rebuild
 * them), and leave queued jobs queued. Callbacks of work started before the loss are ignored.
 * A scheduler whose table lives in a domain the loss does NOT destroy (for example a document
 * domain CPU tile store under a device loss) keeps its jobs, loads and tiles untouched and only
 * has the destroyed domains' bytes zeroed in the budget; the report says `tiles.applies: false`.
 * That is an assumption about where such jobs run, not something this module can verify.
 * `closeDocument` cancels the document's jobs and drops its idle tiles; dirty unacknowledged
 * tiles are kept unless the caller discards them. `audit` cross-checks the budget, the table and
 * the scheduler's own books and returns the problems found.
 *
 * NOT HERE: the real GPU executor, loader and readback; ordering between a job that reads a tile
 * and a job that writes it (only two concurrent writers are refused); wall-clock deadlines;
 * persistence of dirty tiles (needs PH-10).
 */
import {
  type AllocationClass,
  ALLOCATION_CLASSES,
  CLASS_DOMAIN,
  type BudgetDomain,
  type BudgetRefusal,
  type ClassBytes,
  type DropReport,
  type MemoryBudget,
  type Reservation,
} from './memory-budget';
import {
  type AckResult,
  type CloseReport,
  type LossCause,
  type LossReport,
  type ResidencyDiagnostics,
  type ResidencyTable,
  type TileFailure,
  type TileWant,
  assertWants,
} from './residency';

export type Priority = 'preview' | 'commit' | 'export' | 'background';

/** Lower runs first. */
export const PRIORITY_RANK: Readonly<Record<Priority, number>> = Object.freeze({
  preview: 0,
  commit: 1,
  export: 2,
  background: 3,
});

const PRIORITIES = Object.keys(PRIORITY_RANK) as Priority[];

export type JobState = 'queued' | 'preparing' | 'pinned' | 'executing' | 'retiring' | 'done' | 'cancelled' | 'failed';

export type JobFailureCode =
  | 'unsatisfiable'
  | 'stale-revision'
  | 'load-failed'
  | 'execute-failed'
  | 'retire-failed'
  | 'device-lost'
  | 'worker-restarted';

export type JobFailure = Readonly<{ code: JobFailureCode; message: string }>;

export type CancelReason = 'caller' | 'superseded' | 'document-closed';

export type JobSpec = Readonly<{
  documentId: string;
  /** Accounting label of the job's own reservation, for example `doc1@r12`. */
  revision: string;
  priority: Priority;
  /** Previews only: a newer job with the same key cancels an older unstarted one. */
  supersedeKey?: string;
  /** Tiles the job reads and writes. At least one want, or non-empty `extra`. */
  wants: readonly TileWant[];
  /** Scratch and other non-tile bytes by class. */
  extra?: ClassBytes;
}>;

export type JobOutcome = Readonly<{
  id: string;
  state: 'done' | 'cancelled' | 'failed';
  failure: JobFailure | null;
  cancelReason: CancelReason | null;
  /** Written tiles still dirty (no backing owner acknowledged them) when the job finished. */
  unbackedOutputs: readonly string[];
}>;

export interface JobHandle {
  readonly id: string;
  readonly priority: Priority;
  readonly documentId: string;
  readonly revision: string;
  readonly state: JobState;
  readonly failure: JobFailure | null;
  /** True once every resource the job held has been released. */
  readonly settled: boolean;
  /** Resolves, never rejects, when the job has settled. */
  readonly done: Promise<JobOutcome>;
  /** Cancels the job. False when it already reached a terminal state. */
  cancel(): boolean;
}

/** What an executor or retire step is given. */
export interface JobContext {
  readonly id: string;
  readonly spec: JobSpec;
  readonly signal: AbortSignal;
  readonly epoch: number;
  /** The tiles the job writes, with the revision each will hold. */
  readonly outputs: readonly Readonly<{ key: string; revision: number }>[];
  /** The backing owner holds `revision` of the tile: see `ResidencyTable.acknowledgeBacked`. */
  acknowledge(key: string, revision: number): AckResult;
  /** A transfer failed: the tile stays dirty and the failure is recorded. */
  reportFailure(key: string, revision: number, error: unknown): TileFailure | null;
}

export interface WorkPorts {
  /** Pages one tile in. Resolving means its bytes are resident; the scheduler records it. */
  load(request: Readonly<{ key: string; bytes: number; revision: number; epoch: number }>): Promise<void>;
  /** Runs the job on its pinned tiles. Cooperative: it should stop when `signal` aborts. */
  execute(job: JobContext): Promise<void>;
  /** Reads outputs back and hands them to their backing owner; acknowledge through `job`. */
  retire(job: JobContext): Promise<void>;
}

export type SchedulerLimits = Readonly<{
  maxConcurrentSubmissions: number;
  maxPreparedJobs: number;
  maxPendingLoads: number;
  maxReadbacks: number;
  /** Ticks (admissions) a queued job waits to gain one priority rank. */
  agingTicks: number;
  /** Queued (not yet admitted) jobs allowed per priority. */
  queueCaps: Readonly<Record<Priority, number>>;
}>;

/** Chosen defaults for the first slice; nothing here was measured on hardware. */
export const DEFAULT_SCHEDULER_LIMITS: SchedulerLimits = Object.freeze({
  maxConcurrentSubmissions: 2,
  maxPreparedJobs: 2,
  maxPendingLoads: 4,
  maxReadbacks: 2,
  agingTicks: 4,
  queueCaps: Object.freeze({ preview: 4, commit: 16, export: 4, background: 8 }),
});

export type SubmitRefusal =
  | Readonly<{ code: 'queue-full'; priority: Priority; queued: number; cap: number }>
  | Readonly<{ code: 'too-large'; budget: BudgetRefusal }>;

export type SubmitResult = Readonly<{ ok: true; handle: JobHandle }> | Readonly<{ ok: false; refusal: SubmitRefusal }>;

export type SchedulerErrorCode = 'invalid-limits' | 'invalid-spec';

export class SchedulerError extends Error {
  readonly code: SchedulerErrorCode;
  constructor(code: SchedulerErrorCode, message: string) {
    super(message);
    this.name = 'SchedulerError';
    this.code = code;
  }
}

export type SchedulerCounters = Readonly<{
  submitted: number;
  refused: number;
  superseded: number;
  admitted: number;
  started: number;
  done: number;
  cancelled: number;
  failed: number;
  loadsStarted: number;
}>;

export type SchedulerDiagnostics = Readonly<{
  tick: number;
  queued: Readonly<Record<Priority, number>>;
  preparing: number;
  pinned: number;
  executing: number;
  retiring: number;
  /** Cancelled jobs whose executor or retire step has not settled: they still hold resources. */
  draining: number;
  pendingLoads: number;
  queuedLoads: number;
  readbackTickets: number;
  limits: SchedulerLimits;
  /** The queued job the head of the line is waiting on, and why; null when nothing is blocked. */
  blocked: Readonly<{ jobId: string; code: string; detail: string }> | null;
  /** True when blocked and nothing the scheduler owns can unblock it: an outside ack, unpin or cancel is needed. */
  stalled: boolean;
  counters: SchedulerCounters;
  residency: ResidencyDiagnostics;
}>;

export type ResetReport = Readonly<{
  cause: LossCause;
  failedJobs: readonly string[];
  tiles: LossReport;
  budget: DropReport;
}>;

export type CloseDocumentReport = Readonly<{
  cancelledJobs: readonly string[];
  /** Cancelled jobs still draining an executor or retire step. */
  draining: readonly string[];
  tiles: CloseReport;
}>;

export type SchedulerAudit = Readonly<{
  ok: boolean;
  problems: readonly string[];
  /** Budget bytes held by neither a tile, a job, nor a pool (other holders of the same budget). */
  unattributed: ClassBytes;
}>;

type Job = {
  readonly id: string;
  readonly seq: number;
  readonly spec: JobSpec;
  readonly enqueuedAt: number;
  readonly writes: readonly Readonly<{ key: string; revision: number }>[];
  readonly abort: AbortController;
  readonly done: Promise<JobOutcome>;
  readonly resolve: (outcome: JobOutcome) => void;
  state: JobState;
  failure: JobFailure | null;
  cancelReason: CancelReason | null;
  epoch: number;
  extra: Reservation | null;
  readonly waiting: Set<string>;
  holdsSubmission: boolean;
  holdsReadback: boolean;
  inFlightKeys: string[];
  pinsReleased: boolean;
  settled: boolean;
  unbacked: readonly string[];
};

type LoadEntry = {
  readonly key: string;
  readonly bytes: number;
  readonly revision: number;
  readonly epoch: number;
  readonly generation: number;
};

const compareSeq = (a: Job, b: Job): number => a.seq - b.seq;

const run = <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function validateLimits(limits: SchedulerLimits): SchedulerLimits {
  const positive = (name: string, value: unknown): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new SchedulerError('invalid-limits', `${name} must be a positive integer`);
    }
    return value;
  };
  const caps = {} as Record<Priority, number>;
  for (const priority of PRIORITIES) caps[priority] = positive(`queueCaps.${priority}`, limits.queueCaps?.[priority]);
  return Object.freeze({
    maxConcurrentSubmissions: positive('maxConcurrentSubmissions', limits.maxConcurrentSubmissions),
    maxPreparedJobs: positive('maxPreparedJobs', limits.maxPreparedJobs),
    maxPendingLoads: positive('maxPendingLoads', limits.maxPendingLoads),
    maxReadbacks: positive('maxReadbacks', limits.maxReadbacks),
    agingTicks: positive('agingTicks', limits.agingTicks),
    queueCaps: Object.freeze(caps),
  });
}

export class WorkScheduler {
  readonly limits: SchedulerLimits;
  readonly #budget: MemoryBudget;
  readonly #table: ResidencyTable;
  readonly #ports: WorkPorts;
  /** Every job that still holds anything or can still run (settled jobs are removed). */
  readonly #jobs = new Map<string, Job>();
  readonly #waiters = new Map<string, Set<Job>>();
  #loadQueue: LoadEntry[] = [];
  #pendingLoads = 0;
  #submissions = 0;
  #tickets = 0;
  #generation = 0;
  #tick = 0;
  #seq = 0;
  #pumping = false;
  #again = false;
  #blocked: { jobId: string; code: string; detail: string } | null = null;
  #counters = {
    submitted: 0,
    refused: 0,
    superseded: 0,
    admitted: 0,
    started: 0,
    done: 0,
    cancelled: 0,
    failed: 0,
    loadsStarted: 0,
  };

  constructor(
    options: Readonly<{ budget: MemoryBudget; table: ResidencyTable; ports: WorkPorts; limits: SchedulerLimits }>
  ) {
    this.#budget = options.budget;
    this.#table = options.table;
    this.#ports = options.ports;
    this.limits = validateLimits(options.limits);
  }

  /** The most jobs submitted AFTER a job of `priority` that can be admitted before it. */
  maxOvertakes(priority: Priority): number {
    return PRIORITY_RANK[priority] * this.limits.agingTicks;
  }

  // ---- submit and cancel -------------------------------------------------------------------

  /**
   * Enqueues a job, or refuses with a typed value. Allocates nothing either way: no reservation,
   * no pin, no residency change. Throws `SchedulerError` for a malformed spec.
   */
  submit(spec: JobSpec): SubmitResult {
    this.#validateSpec(spec);
    const tooLarge = this.#budget.exceedsRetainedCaps(this.#footprint(spec));
    if (tooLarge) return this.#refuse({ code: 'too-large', budget: tooLarge });

    const replaced = this.#supersedable(spec);
    const inLane = [...this.#jobs.values()].filter(
      (job) => job.state === 'queued' && job.spec.priority === spec.priority
    );
    const cap = this.limits.queueCaps[spec.priority];
    const free = inLane.filter((job) => !replaced.includes(job)).length;
    if (free >= cap) return this.#refuse({ code: 'queue-full', priority: spec.priority, queued: free, cap });

    for (const old of replaced) {
      this.#counters.superseded++;
      this.#cancelJob(old, 'superseded');
    }
    const job = this.#create(spec);
    this.#jobs.set(job.id, job);
    this.#counters.submitted++;
    this.#pump();
    return { ok: true, handle: this.#handle(job) };
  }

  /** Cancels a job from any non-terminal state. False when it is already terminal. */
  cancel(handle: JobHandle): boolean {
    return this.#cancelById(handle.id);
  }

  #cancelById(id: string): boolean {
    const job = this.#jobs.get(id);
    if (!job) return false;
    const changed = this.#cancelJob(job, 'caller');
    this.#pump();
    return changed;
  }

  /** Something outside the scheduler changed (an acknowledgement, an unpin): look again. */
  notify(): void {
    this.#pump();
  }

  // ---- reconciliation ----------------------------------------------------------------------

  deviceLost(): ResetReport {
    return this.#reset('device-loss', ['gpu'], 'device-lost');
  }

  workerRestarted(): ResetReport {
    return this.#reset('worker-restart', ['gpu', 'worker'], 'worker-restarted');
  }

  /**
   * Cancels every job of the document and drops its idle tiles. Dirty unacknowledged tiles are kept
   * (reported) unless `discardDirty`. Reservations of cancelled jobs that are still draining are
   * released when they settle, not here. Holders outside the scheduler release their own
   * reservations with `MemoryBudget.releaseDocument`.
   */
  closeDocument(documentId: string, options: Readonly<{ discardDirty?: boolean }> = {}): CloseDocumentReport {
    const cancelledJobs: string[] = [];
    for (const job of [...this.#jobs.values()].sort(compareSeq)) {
      if (job.spec.documentId !== documentId) continue;
      if (this.#cancelJob(job, 'document-closed')) cancelledJobs.push(job.id);
    }
    const tiles = this.#table.closeDocument(documentId, options);
    const draining = [...this.#jobs.values()]
      .filter((job) => job.spec.documentId === documentId && job.state === 'cancelled')
      .sort(compareSeq)
      .map((job) => job.id);
    this.#pump();
    return { cancelledJobs, draining, tiles };
  }

  // ---- diagnostics and audit ---------------------------------------------------------------

  diagnostics(): SchedulerDiagnostics {
    const queued = { preview: 0, commit: 0, export: 0, background: 0 };
    let preparing = 0;
    let pinned = 0;
    let executing = 0;
    let retiring = 0;
    let draining = 0;
    for (const job of this.#jobs.values()) {
      if (job.state === 'queued') queued[job.spec.priority]++;
      else if (job.state === 'preparing') preparing++;
      else if (job.state === 'pinned') pinned++;
      else if (job.state === 'executing') executing++;
      else if (job.state === 'retiring') retiring++;
      else if (job.state === 'cancelled') draining++;
    }
    const active = preparing + pinned + executing + retiring + draining;
    return Object.freeze({
      tick: this.#tick,
      queued,
      preparing,
      pinned,
      executing,
      retiring,
      draining,
      pendingLoads: this.#pendingLoads,
      queuedLoads: this.#loadQueue.length,
      readbackTickets: this.#tickets,
      limits: this.limits,
      blocked: this.#blocked,
      stalled: this.#blocked !== null && active === 0 && this.#pendingLoads === 0,
      counters: { ...this.#counters },
      residency: this.#table.diagnostics(),
    });
  }

  audit(): SchedulerAudit {
    const problems = [...this.#budget.audit(), ...this.#table.audit()];
    const attributed = {} as Record<AllocationClass, number>;
    for (const name of ALLOCATION_CLASSES) attributed[name] = 0;
    for (const tile of this.#table.tiles()) attributed[this.#table.residentClass] += tile.bytes;
    let submissions = 0;
    let tickets = 0;
    for (const job of this.#jobs.values()) {
      if (job.settled) problems.push(`${job.id} is settled but still tracked`);
      if (job.extra && job.extra.state !== 'released') {
        for (const [name, bytes] of Object.entries(job.extra.held()))
          attributed[name as AllocationClass] += bytes as number;
      }
      if (job.holdsSubmission) submissions++;
      if (job.holdsReadback) tickets++;
      if (job.state === 'queued' && (job.extra || job.inFlightKeys.length > 0))
        problems.push(`${job.id} is queued but holds resources`);
      if ((job.state === 'done' || job.state === 'failed') && !job.settled)
        problems.push(`${job.id} is ${job.state} but not settled`);
    }
    if (submissions !== this.#submissions)
      problems.push(`submission slots: counter ${this.#submissions}, jobs hold ${submissions}`);
    if (tickets !== this.#tickets) problems.push(`readback tickets: counter ${this.#tickets}, jobs hold ${tickets}`);
    if (this.#submissions > this.limits.maxConcurrentSubmissions) problems.push('more submissions than the limit');
    if (this.#tickets > this.limits.maxReadbacks) problems.push('more readbacks than the limit');
    if (this.#pendingLoads > this.limits.maxPendingLoads) problems.push('more pending loads than the limit');
    const snapshot = this.#budget.snapshot();
    const unattributed: Partial<Record<AllocationClass, number>> = {};
    for (const name of ALLOCATION_CLASSES) {
      const rest = snapshot.byClass[name].usedBytes - attributed[name] - snapshot.byClass[name].pooledBytes;
      if (rest < 0)
        problems.push(`${name}: the budget holds ${-rest} bytes fewer than the tiles, jobs and pools it should`);
      if (rest > 0) unattributed[name] = rest;
    }
    return { ok: problems.length === 0, problems, unattributed };
  }

  // ---- internals: validation and creation --------------------------------------------------

  #validateSpec(spec: JobSpec): void {
    const bad = (message: string): never => {
      throw new SchedulerError('invalid-spec', message);
    };
    if (typeof spec.documentId !== 'string' || spec.documentId === '') bad('a job needs a documentId');
    if (typeof spec.revision !== 'string' || spec.revision === '') bad('a job needs a revision label');
    if (!PRIORITIES.includes(spec.priority)) bad(`unknown priority ${String(spec.priority)}`);
    if (spec.supersedeKey !== undefined) {
      if (typeof spec.supersedeKey !== 'string' || spec.supersedeKey === '')
        bad('supersedeKey must be a non-empty string');
      if (spec.priority !== 'preview') bad('only a preview can be superseded');
    }
    try {
      assertWants(spec.wants);
    } catch (error) {
      return bad(messageOf(error));
    }
    const extraBytes = Object.values(spec.extra ?? {}).reduce<number>((total, bytes) => total + (bytes ?? 0), 0);
    if (spec.wants.length === 0 && !(extraBytes > 0)) bad('a job needs at least one tile or some extra bytes');
  }

  #footprint(spec: JobSpec): ClassBytes {
    const bytes: Partial<Record<AllocationClass, number>> = { ...spec.extra };
    const resident = this.#table.residentClass;
    bytes[resident] = (bytes[resident] ?? 0) + spec.wants.reduce((total, want) => total + want.bytes, 0);
    return bytes;
  }

  #supersedable(spec: JobSpec): Job[] {
    if (spec.supersedeKey === undefined) return [];
    return [...this.#jobs.values()].filter(
      (job) =>
        job.spec.documentId === spec.documentId &&
        job.spec.supersedeKey === spec.supersedeKey &&
        (job.state === 'queued' || job.state === 'preparing' || job.state === 'pinned')
    );
  }

  #refuse(refusal: SubmitRefusal): SubmitResult {
    this.#counters.refused++;
    return { ok: false, refusal };
  }

  #create(spec: JobSpec): Job {
    const seq = ++this.#seq;
    let resolve!: (outcome: JobOutcome) => void;
    const done = new Promise<JobOutcome>((r) => {
      resolve = r;
    });
    return {
      id: `job-${seq}`,
      seq,
      spec,
      enqueuedAt: this.#tick,
      writes: spec.wants
        .filter((want) => want.writeRevision !== undefined)
        .map((want) => ({ key: want.key, revision: want.writeRevision! })),
      abort: new AbortController(),
      done,
      resolve,
      state: 'queued',
      failure: null,
      cancelReason: null,
      epoch: 0,
      extra: null,
      waiting: new Set(),
      holdsSubmission: false,
      holdsReadback: false,
      inFlightKeys: [],
      pinsReleased: false,
      settled: false,
      unbacked: [],
    };
  }

  #handle(job: Job): JobHandle {
    return {
      id: job.id,
      priority: job.spec.priority,
      documentId: job.spec.documentId,
      revision: job.spec.revision,
      get state() {
        return job.state;
      },
      get failure() {
        return job.failure;
      },
      get settled() {
        return job.settled;
      },
      done: job.done,
      cancel: () => this.#cancelById(job.id),
    };
  }

  #context(job: Job): JobContext {
    return {
      id: job.id,
      spec: job.spec,
      signal: job.abort.signal,
      epoch: job.epoch,
      outputs: job.writes,
      acknowledge: (key, revision) => this.#table.acknowledgeBacked(key, revision),
      reportFailure: (key, revision, error) => this.#table.reportBackingFailure(key, revision, error),
    };
  }

  // ---- internals: ordering -----------------------------------------------------------------

  #rank(job: Job): number {
    const aged = Math.floor((this.#tick - job.enqueuedAt) / this.limits.agingTicks);
    return Math.max(0, PRIORITY_RANK[job.spec.priority] - aged);
  }

  #compare = (a: Job, b: Job): number => this.#rank(a) - this.#rank(b) || a.seq - b.seq;

  #best(jobs: Iterable<Job>): Job | null {
    let best: Job | null = null;
    for (const job of jobs) if (best === null || this.#compare(job, best) < 0) best = job;
    return best;
  }

  #inState(...states: JobState[]): Job[] {
    return [...this.#jobs.values()].filter((job) => states.includes(job.state));
  }

  // ---- internals: the pump -----------------------------------------------------------------

  #pump(): void {
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#again = false;
        this.#startLoads();
        this.#startExecutions();
        this.#admit();
      } while (this.#again);
    } finally {
      this.#pumping = false;
    }
  }

  /** Admits the best queued jobs while a preparation slot is free; stops at the first one memory blocks. */
  #admit(): void {
    this.#blocked = null;
    for (;;) {
      if (this.#inState('preparing', 'pinned').length >= this.limits.maxPreparedJobs) return;
      const job = this.#best(this.#inState('queued'));
      if (!job) return;
      const outcome = this.#table.ensureResident({
        owner: job.id,
        documentId: job.spec.documentId,
        revision: job.spec.revision,
        wants: job.spec.wants,
        extra: job.spec.extra,
      });
      if (!outcome.ok) {
        if (outcome.code === 'blocked' || outcome.code === 'tile-busy') {
          this.#blocked = { jobId: job.id, code: outcome.code, detail: outcome.detail };
          return;
        }
        this.#fail(job, outcome.code === 'stale-revision' ? 'stale-revision' : 'unsatisfiable', outcome.detail);
        continue;
      }
      job.epoch = outcome.epoch;
      job.extra = outcome.extra;
      this.#tick++;
      this.#counters.admitted++;
      for (const key of outcome.waiting) {
        job.waiting.add(key);
        let waiters = this.#waiters.get(key);
        if (!waiters) {
          waiters = new Set();
          this.#waiters.set(key, waiters);
        }
        waiters.add(job);
      }
      for (const key of outcome.started) {
        const want = job.spec.wants.find((candidate) => candidate.key === key)!;
        this.#loadQueue.push({
          key,
          bytes: want.bytes,
          revision: want.readRevision!,
          epoch: outcome.epoch,
          generation: this.#generation,
        });
      }
      job.state = job.waiting.size === 0 ? 'pinned' : 'preparing';
      this.#again = true;
      this.#startLoads();
    }
  }

  /** The best-ranked job still waiting for this load, or null when nobody wants it any more. */
  #bestWaiter(entry: LoadEntry): Job | null {
    return this.#best(this.#waiters.get(entry.key) ?? []);
  }

  #startLoads(): void {
    while (this.#pendingLoads < this.limits.maxPendingLoads && this.#loadQueue.length > 0) {
      let bestIndex = -1;
      let bestJob: Job | null = null;
      for (let index = 0; index < this.#loadQueue.length; index++) {
        const job = this.#bestWaiter(this.#loadQueue[index]!);
        if (job !== null && (bestJob === null || this.#compare(job, bestJob) < 0)) {
          bestJob = job;
          bestIndex = index;
        }
      }
      if (bestIndex < 0) return;
      const entry = this.#loadQueue.splice(bestIndex, 1)[0]!;
      this.#pendingLoads++;
      this.#counters.loadsStarted++;
      run(() =>
        this.#ports.load({ key: entry.key, bytes: entry.bytes, revision: entry.revision, epoch: entry.epoch })
      ).then(
        () => this.#loaded(entry, null),
        (error: unknown) => this.#loaded(entry, error ?? new Error('the loader rejected'))
      );
    }
  }

  #loaded(entry: LoadEntry, error: unknown): void {
    if (entry.generation !== this.#generation) return;
    this.#pendingLoads--;
    const waiters = [...(this.#waiters.get(entry.key) ?? [])].sort(compareSeq);
    this.#waiters.delete(entry.key);
    if (error === null) {
      this.#table.completeLoad(entry.key, entry.epoch);
      for (const job of waiters) {
        job.waiting.delete(entry.key);
        if (job.waiting.size === 0 && job.state === 'preparing') job.state = 'pinned';
      }
    } else {
      this.#table.failLoad(entry.key, entry.epoch);
      for (const job of waiters) {
        job.waiting.delete(entry.key);
        this.#fail(job, 'load-failed', `${entry.key}: ${messageOf(error)}`);
      }
    }
    this.#pump();
  }

  #startExecutions(): void {
    for (;;) {
      if (this.#submissions >= this.limits.maxConcurrentSubmissions) return;
      const eligible = this.#inState('pinned').filter(
        (job) => job.writes.length === 0 || this.#tickets < this.limits.maxReadbacks
      );
      const job = this.#best(eligible);
      if (!job) return;
      job.state = 'executing';
      job.holdsSubmission = true;
      this.#submissions++;
      if (job.writes.length > 0) {
        job.holdsReadback = true;
        this.#tickets++;
      }
      job.extra?.commit();
      for (const want of job.spec.wants) {
        this.#table.markInFlight(want.key);
        job.inFlightKeys.push(want.key);
      }
      this.#counters.started++;
      const context = this.#context(job);
      run(() => this.#ports.execute(context)).then(
        () => this.#executed(job, null),
        (error: unknown) => this.#executed(job, error ?? new Error('the executor rejected'))
      );
    }
  }

  #executed(job: Job, error: unknown): void {
    if (job.settled || !job.holdsSubmission) return;
    job.holdsSubmission = false;
    this.#submissions--;
    if (job.state === 'cancelled') {
      this.#release(job);
    } else if (error !== null) {
      this.#fail(job, 'execute-failed', messageOf(error));
    } else {
      const unpublished: string[] = [];
      for (const write of job.writes) {
        if (!this.#table.finishWrite(write.key, job.id, job.epoch)) unpublished.push(write.key);
      }
      if (unpublished.length > 0) {
        // Nothing in the scheduler's own flow voids a claim, but a job must never be reported done
        // while an output it was meant to publish is not in the table.
        this.#fail(job, 'execute-failed', `the claim on ${unpublished.join(', ')} was void, so it was not published`);
      } else if (job.writes.length === 0) {
        this.#finish(job);
      } else {
        job.state = 'retiring';
        const context = this.#context(job);
        run(() => this.#ports.retire(context)).then(
          () => this.#retired(job, null),
          (reason: unknown) => this.#retired(job, reason ?? new Error('the retire step rejected'))
        );
      }
    }
    this.#pump();
  }

  #retired(job: Job, error: unknown): void {
    if (job.settled) return;
    if (job.state === 'cancelled') {
      this.#release(job);
    } else if (error !== null) {
      this.#fail(job, 'retire-failed', messageOf(error));
    } else {
      this.#finish(job);
    }
    this.#pump();
  }

  // ---- internals: terminal transitions -----------------------------------------------------

  #finish(job: Job): void {
    job.unbacked = job.writes
      .filter((write) => {
        const info = this.#table.describe(write.key);
        return info !== null && info.state === 'resident-dirty' && info.revision === write.revision;
      })
      .map((write) => write.key);
    job.state = 'done';
    this.#counters.done++;
    this.#dropPins(job);
    this.#release(job);
  }

  #fail(job: Job, code: JobFailureCode, message: string): void {
    if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') return;
    job.state = 'failed';
    job.failure = { code, message };
    this.#counters.failed++;
    job.abort.abort();
    this.#dropPins(job);
    this.#release(job);
  }

  /** Cancels from any non-terminal state; see the header for the executing and retiring cases. */
  #cancelJob(job: Job, reason: CancelReason): boolean {
    const state = job.state;
    if (state === 'done' || state === 'failed' || state === 'cancelled') return false;
    job.state = 'cancelled';
    job.cancelReason = reason;
    this.#counters.cancelled++;
    if (state === 'executing' || state === 'retiring') {
      if (state === 'executing') job.abort.abort();
      this.#dropPins(job);
      return true;
    }
    job.abort.abort();
    this.#dropPins(job);
    this.#release(job);
    return true;
  }

  /** Releases the job's pins, exactly once. */
  #dropPins(job: Job): void {
    if (job.pinsReleased) return;
    job.pinsReleased = true;
    this.#table.unpinOwner(job.id);
  }

  /**
   * Releases everything else the job holds, exactly once: write claims, in-flight marks, the
   * scratch reservation, its submission slot and readback ticket, its place in the load waiters.
   */
  #release(job: Job): void {
    if (job.settled) return;
    job.settled = true;
    this.#dropPins(job);
    for (const key of job.waiting) {
      const waiters = this.#waiters.get(key);
      waiters?.delete(job);
      if (waiters?.size === 0) {
        this.#waiters.delete(key);
        const index = this.#loadQueue.findIndex((entry) => entry.key === key);
        if (index >= 0) {
          const [entry] = this.#loadQueue.splice(index, 1);
          this.#table.abortLoad(entry!.key, entry!.epoch);
        }
      }
    }
    job.waiting.clear();
    this.#table.abortWritesOf(job.id);
    for (const key of job.inFlightKeys) this.#table.clearInFlight(key);
    job.inFlightKeys = [];
    job.extra?.release();
    job.extra = null;
    if (job.holdsSubmission) {
      job.holdsSubmission = false;
      this.#submissions--;
    }
    if (job.holdsReadback) {
      job.holdsReadback = false;
      this.#tickets--;
    }
    this.#jobs.delete(job.id);
    job.resolve({
      id: job.id,
      state: job.state as 'done' | 'cancelled' | 'failed',
      failure: job.failure,
      cancelReason: job.cancelReason,
      unbackedOutputs: job.unbacked,
    });
  }

  #reset(cause: LossCause, domains: readonly BudgetDomain[], code: 'device-lost' | 'worker-restarted'): ResetReport {
    if (!domains.includes(CLASS_DOMAIN[this.#table.residentClass])) {
      // The tiles and the work on them live in a domain this loss leaves alone: nothing to void.
      const tiles = this.#table.dropResident(cause);
      const budget = this.#budget.dropDomains(domains);
      this.#pump();
      return { cause, failedJobs: [], tiles, budget };
    }
    this.#generation++;
    this.#loadQueue = [];
    this.#pendingLoads = 0;
    this.#waiters.clear();
    const failedJobs: string[] = [];
    for (const job of [...this.#jobs.values()].sort(compareSeq)) {
      if (job.state === 'queued') continue;
      if (job.state === 'cancelled') {
        job.abort.abort();
        this.#release(job);
        continue;
      }
      failedJobs.push(job.id);
      this.#fail(job, code, cause === 'device-loss' ? 'the device was lost' : 'the render worker restarted');
    }
    const tiles = this.#table.dropResident(cause);
    const budget = this.#budget.dropDomains(domains);
    this.#pump();
    return { cause, failedJobs, tiles, budget };
  }
}
