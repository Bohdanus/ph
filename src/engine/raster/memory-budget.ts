/**
 * Configured memory budgets and atomic reservations (PH-09, PEWORK-90, slice 1). Pure bookkeeping:
 * no GPU objects, no timers, no clock. Nothing in the application imports it yet.
 *
 * WHAT A BUDGET IS. A `MemoryBudget` is a QUOTA the program grants itself, in bytes, per allocation
 * class and in total. It is configured, not measured. WebGPU exposes no free-memory query, and this
 * module never reads or reports one: there is no field anywhere in it that means "free VRAM".
 * `remainingBytes` always means "cap minus what this ledger has handed out". Adapter limits
 * (`maxBufferSize`, `maxTextureArrayLayers`, ...) bound a SINGLE allocation, are checked by the
 * allocator that makes the allocation (`AtlasDeviceLimits` in the atlas allocator), and do not feed
 * this ledger. A quota the device would refuse is a configuration bug found by the out-of-memory
 * path, not something this ledger can see.
 *
 * HEADROOM. `headroomBytes` is part of the configured total that is never handed out: room the
 * quota deliberately leaves for allocations the ledger cannot see (driver internals, untracked page
 * tables). Usable capacity is `totalBytes - headroomBytes`. It is configured by the profile and not
 * derived from anything the device reports.
 *
 * CLASSES AND DOMAINS. Every allocation belongs to one of nine classes (`ALLOCATION_CLASSES`), and
 * every class belongs to one failure domain (`CLASS_DOMAIN`): what survives which loss.
 *  - 'gpu': lost when the device is lost or the render worker restarts (it owns the device).
 *  - 'worker': lost when the render worker restarts, survives a device loss.
 *  - 'document': survives both. ASSUMPTION, stated rather than proven: the CPU tile store and the
 *    CPU recovery copies live on the document side, outside the render worker. If a later slice puts
 *    either inside the worker, change `CLASS_DOMAIN` (one table) and the reconcile tests will say
 *    what else moves. `display` is assumed GPU and `solver-model` worker-side for the same reason.
 *
 * RESERVATIONS ARE ATOMIC. `reserve` and `reserveAll` take every class of a request, or of a whole
 * list of requests, or nothing. A refusal changes nothing and names the FIRST limit the transaction
 * would exceed: classes are checked in `ALLOCATION_CLASSES` order, then the total. A refusal is a
 * value (`ok: false`), because running out of quota is an expected outcome; a malformed request or
 * configuration throws `BudgetError`, because that is a bug.
 *
 * LIFECYCLE. A `Reservation` is `reserved` (promised, not yet live), `committed` (live) or
 * `released`. Both `reserved` and `committed` bytes count against every cap, so committing changes
 * the diagnostics and never the headroom. `commit` and `release` are idempotent: the first call
 * returns true, later calls return false and change nothing, so a double release can never
 * over-release. `relabel` moves a live reservation to another revision label.
 *
 * POOLS. A reservation made with `pooled: true` is a warm, bounded pool: a legitimate retained
 * allocation. Closing a document never releases it, and the snapshot reports it separately so a
 * retained pool is visible rather than looking like a leak. A pool dies only with its domain
 * (`dropDomains`) or by its owner's own `release`.
 *
 * RECONCILIATION. `releaseDocument` releases every non-pooled reservation tagged with a document.
 * `dropDomains` models device loss and worker restart: it zeroes the bytes held in every class of
 * the given domains, including pools, and leaves each handle live but empty until its holder
 * releases it, so the holder's own exactly-once release still returns true. `audit` recomputes the
 * ledger from the live reservations and compares it with the running counters; an empty answer is
 * the reconciliation proof the tests rely on.
 *
 * NOT HERE: measuring anything on a device; picking the numbers for a real device (profiles are
 * configured, see below); compression; per-allocation size limits; who owns which bytes beyond the
 * `owner`, `revision` and `documentId` labels on a reservation.
 */

export const ALLOCATION_CLASSES = [
  'gpu-atlas',
  'gpu-scratch',
  'gpu-staging',
  'cpu-tile-store',
  'cpu-recovery-copy',
  'transferred-buffer',
  'codec-scratch',
  'display',
  'solver-model',
] as const;

export type AllocationClass = (typeof ALLOCATION_CLASSES)[number];

export type BudgetDomain = 'gpu' | 'worker' | 'document';

/** What loss each class survives. See the header for the assumptions behind this table. */
export const CLASS_DOMAIN: Readonly<Record<AllocationClass, BudgetDomain>> = Object.freeze({
  'gpu-atlas': 'gpu',
  'gpu-scratch': 'gpu',
  'gpu-staging': 'gpu',
  'cpu-tile-store': 'document',
  'cpu-recovery-copy': 'document',
  'transferred-buffer': 'worker',
  'codec-scratch': 'worker',
  display: 'gpu',
  'solver-model': 'worker',
});

/** Bytes per class. A missing class is zero. */
export type ClassBytes = Readonly<Partial<Record<AllocationClass, number>>>;

export type BudgetErrorCode = 'invalid-config' | 'invalid-request' | 'unknown-profile';

/** A malformed configuration or request: a bug in the caller, never an out-of-quota result. */
export class BudgetError extends Error {
  readonly code: BudgetErrorCode;
  constructor(code: BudgetErrorCode, message: string) {
    super(message);
    this.name = 'BudgetError';
    this.code = code;
  }
}

export type BudgetConfig = Readonly<{
  /** The whole quota, headroom included. A positive integer. */
  totalBytes: number;
  /** Part of the total that is never handed out. A non-negative integer below the total. */
  headroomBytes: number;
  /** One cap for EVERY class: a positive integer no larger than the total. They may sum past it. */
  classCaps: Readonly<Record<AllocationClass, number>>;
}>;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isKnownClass = (value: string): value is AllocationClass =>
  (ALLOCATION_CLASSES as readonly string[]).includes(value);

/** Checks a configuration and returns a frozen copy, or throws `BudgetError('invalid-config')`. */
export function validateBudgetConfig(config: BudgetConfig): BudgetConfig {
  const bad = (message: string): never => {
    throw new BudgetError('invalid-config', message);
  };
  if (typeof config !== 'object' || config === null) return bad('the configuration must be an object');
  if (!isCount(config.totalBytes) || config.totalBytes < 1) bad('totalBytes must be a positive integer');
  if (!isCount(config.headroomBytes)) bad('headroomBytes must be a non-negative integer');
  if (config.headroomBytes >= config.totalBytes) bad('headroomBytes must be smaller than totalBytes');
  if (typeof config.classCaps !== 'object' || config.classCaps === null) return bad('classCaps must be an object');
  for (const name of Object.keys(config.classCaps)) {
    if (!isKnownClass(name)) bad(`unknown allocation class ${name}`);
  }
  const caps = {} as Record<AllocationClass, number>;
  for (const name of ALLOCATION_CLASSES) {
    const cap = config.classCaps[name];
    if (!isCount(cap) || cap < 1) bad(`classCaps.${name} must be a positive integer`);
    if (cap > config.totalBytes) bad(`classCaps.${name} must not exceed totalBytes`);
    caps[name] = cap;
  }
  return Object.freeze({
    totalBytes: config.totalBytes,
    headroomBytes: config.headroomBytes,
    classCaps: Object.freeze(caps),
  });
}

export type ReservationState = 'reserved' | 'committed' | 'released';

export type ReservationRequest = Readonly<{
  bytes: ClassBytes;
  /** Who holds it (a job id, a tile key, a pool name). Diagnostics only. */
  owner: string;
  /** The revision label it is accounted under, for example `doc1@r12`. */
  revision: string;
  /** The document it belongs to; `releaseDocument` releases by it. Null: no document. */
  documentId?: string | null;
  /** A warm, bounded pool: survives `releaseDocument` and is reported separately. */
  pooled?: boolean;
}>;

/** The holder's handle. Idempotent: only the first `commit` and the first `release` return true. */
export interface Reservation {
  readonly id: number;
  readonly owner: string;
  readonly documentId: string | null;
  readonly pooled: boolean;
  readonly revision: string;
  readonly state: ReservationState;
  /** Bytes still held, per class (zero classes omitted). Less than requested after a `dropDomains`. */
  held(): ClassBytes;
  heldTotal(): number;
  commit(): boolean;
  release(): boolean;
  /** Moves a live reservation to another revision label. False once released. */
  relabel(revision: string): boolean;
}

/** The first limit a transaction would exceed. `requestedBytes > availableBytes` always holds. */
export type BudgetRefusal = Readonly<{
  code: 'class-cap' | 'total-cap';
  limit: AllocationClass | 'total';
  /** What the whole transaction asks of that limit. */
  requestedBytes: number;
  /** What is left under that limit (never negative). */
  availableBytes: number;
  capBytes: number;
  usedBytes: number;
}>;

export type ReserveResult =
  Readonly<{ ok: true; reservation: Reservation }> | Readonly<{ ok: false; refusal: BudgetRefusal }>;

export type ReserveAllResult =
  Readonly<{ ok: true; reservations: readonly Reservation[] }> | Readonly<{ ok: false; refusal: BudgetRefusal }>;

export type ClassUsage = Readonly<{
  capBytes: number;
  reservedBytes: number;
  committedBytes: number;
  /** Of `usedBytes`, the part held by pooled reservations. */
  pooledBytes: number;
  usedBytes: number;
  /** Cap minus used. A configured quota left over, never a measure of free device memory. */
  remainingBytes: number;
}>;

export type RevisionUsage = Readonly<{
  revision: string;
  reservations: number;
  totalBytes: number;
  byClass: ClassBytes;
}>;

export type PoolUsage = Readonly<{
  owner: string;
  revision: string;
  documentId: string | null;
  bytes: ClassBytes;
}>;

export type BudgetCounters = Readonly<{
  created: number;
  committed: number;
  released: number;
  refused: number;
  /** `commit` calls that changed nothing (already committed, or released). */
  redundantCommits: number;
  /** `release` calls that changed nothing: a double release. Zero in a correct holder. */
  redundantReleases: number;
}>;

export type BudgetSnapshot = Readonly<{
  /** Always 'configured': these are quotas the program set, not device measurements. */
  kind: 'configured';
  totalBytes: number;
  headroomBytes: number;
  /** total - headroom: the most that can ever be handed out. */
  capacityBytes: number;
  usedBytes: number;
  reservedBytes: number;
  committedBytes: number;
  pooledBytes: number;
  remainingBytes: number;
  byClass: Readonly<Record<AllocationClass, ClassUsage>>;
  /** By revision label, sorted by label. Empty once everything is released. */
  byRevision: readonly RevisionUsage[];
  pools: readonly PoolUsage[];
  liveReservations: number;
  counters: BudgetCounters;
}>;

export type DropReport = Readonly<{
  /** Bytes zeroed, per class. */
  droppedBytes: ClassBytes;
  /** Live reservations that lost something. */
  affectedReservations: number;
  /** Pools that lost bytes: their owners must rebuild them. */
  droppedPools: readonly PoolUsage[];
}>;

export type ReleaseReport = Readonly<{ released: number; bytes: ClassBytes }>;

type Entry = {
  readonly id: number;
  readonly owner: string;
  readonly documentId: string | null;
  readonly pooled: boolean;
  revision: string;
  state: ReservationState;
  readonly parts: Map<AllocationClass, number>;
};

type ParsedRequest = Readonly<{
  bytes: Readonly<Record<AllocationClass, number>>;
  owner: string;
  revision: string;
  documentId: string | null;
  pooled: boolean;
}>;

const zeroBytes = (): Record<AllocationClass, number> => {
  const out = {} as Record<AllocationClass, number>;
  for (const name of ALLOCATION_CLASSES) out[name] = 0;
  return out;
};

const compact = (bytes: Readonly<Record<AllocationClass, number>>): ClassBytes => {
  const out: Partial<Record<AllocationClass, number>> = {};
  for (const name of ALLOCATION_CLASSES) if (bytes[name] > 0) out[name] = bytes[name];
  return Object.freeze(out);
};

const sum = (bytes: Readonly<Record<AllocationClass, number>>): number => {
  let total = 0;
  for (const name of ALLOCATION_CLASSES) total += bytes[name];
  return total;
};

function parseRequest(request: ReservationRequest): ParsedRequest {
  const bad = (message: string): never => {
    throw new BudgetError('invalid-request', message);
  };
  if (typeof request !== 'object' || request === null) return bad('the request must be an object');
  if (typeof request.owner !== 'string' || request.owner === '') bad('a request needs an owner');
  if (typeof request.revision !== 'string' || request.revision === '') bad('a request needs a revision label');
  if (request.documentId != null && (typeof request.documentId !== 'string' || request.documentId === '')) {
    bad('documentId must be a non-empty string or null');
  }
  if (typeof request.bytes !== 'object' || request.bytes === null) return bad('bytes must be an object');
  const bytes = zeroBytes();
  for (const name of Object.keys(request.bytes)) {
    if (!isKnownClass(name)) bad(`unknown allocation class ${name}`);
  }
  for (const name of ALLOCATION_CLASSES) {
    const value = request.bytes[name] ?? 0;
    if (!isCount(value)) bad(`bytes.${name} must be a non-negative integer`);
    bytes[name] = value;
  }
  const total = sum(bytes);
  if (!Number.isSafeInteger(total)) bad('the request overflows a safe integer');
  if (total < 1) bad('a request must ask for at least one byte');
  return {
    bytes,
    owner: request.owner,
    revision: request.revision,
    documentId: request.documentId ?? null,
    pooled: request.pooled === true,
  };
}

/** The ledger. One instance is one configured quota. */
export class MemoryBudget {
  readonly config: BudgetConfig;
  readonly #entries = new Map<number, Entry>();
  readonly #used = zeroBytes();
  #usedTotal = 0;
  #nextId = 1;
  #counters = { created: 0, committed: 0, released: 0, refused: 0, redundantCommits: 0, redundantReleases: 0 };

  constructor(config: BudgetConfig) {
    this.config = validateBudgetConfig(config);
  }

  get capacityBytes(): number {
    return this.config.totalBytes - this.config.headroomBytes;
  }

  /** Reserves one request atomically: every class, or nothing. */
  reserve(request: ReservationRequest): ReserveResult {
    const result = this.reserveAll([request]);
    return result.ok ? { ok: true, reservation: result.reservations[0]! } : result;
  }

  /** Reserves a list of requests as ONE atomic transaction: all of them, or nothing. */
  reserveAll(requests: readonly ReservationRequest[]): ReserveAllResult {
    const parsed = requests.map(parseRequest);
    const refusal = this.#violation(this.#aggregate(parsed), undefined, false);
    if (refusal) {
      this.#counters.refused++;
      return { ok: false, refusal };
    }
    return { ok: true, reservations: parsed.map((request) => this.#admit(request)) };
  }

  /**
   * Would this transaction be admitted if `assumeFreed` more bytes were free? Changes nothing and
   * counts nothing. Used to plan evictions with exactly the arithmetic `reserveAll` applies.
   */
  check(requests: readonly ReservationRequest[], assumeFreed?: ClassBytes): BudgetRefusal | null {
    return this.#violation(this.#aggregate(requests.map(parseRequest)), assumeFreed, false);
  }

  /**
   * Would `bytes` fit if the ledger were EMPTY? A refusal here is permanent: no amount of
   * waiting, eviction or release can make it fit, so callers refuse the work up front.
   */
  exceedsCaps(bytes: ClassBytes): BudgetRefusal | null {
    const need = zeroBytes();
    for (const name of ALLOCATION_CLASSES) {
      const value = bytes[name] ?? 0;
      if (!isCount(value)) throw new BudgetError('invalid-request', `bytes.${name} must be a non-negative integer`);
      need[name] = value;
    }
    return this.#violation(need, undefined, true);
  }

  /**
   * Would `bytes` fit if every RELEASABLE reservation drained and only the retained pools stayed? A refusal here is
   * permanent for as long as those pools live: waiting for jobs to finish cannot help, only a pool's own release or
   * `dropDomains` (device loss, worker restart) can. `exceedsCaps` ignores pools, so a job refused here but not there
   * would sit at the head of the line forever (PEWORK-90). Callers refuse it with a typed value and may submit again
   * once the pool is gone.
   */
  exceedsRetainedCaps(bytes: ClassBytes): BudgetRefusal | null {
    const need = zeroBytes();
    for (const name of ALLOCATION_CLASSES) {
      const value = bytes[name] ?? 0;
      if (!isCount(value)) throw new BudgetError('invalid-request', `bytes.${name} must be a non-negative integer`);
      need[name] = value;
    }
    const retained = zeroBytes();
    for (const entry of this.#entries.values()) {
      if (!entry.pooled) continue;
      for (const [name, held] of entry.parts) retained[name] += held;
    }
    return this.#violation(need, undefined, true, retained);
  }

  snapshot(): BudgetSnapshot {
    const reserved = zeroBytes();
    const committed = zeroBytes();
    const pooled = zeroBytes();
    const revisions = new Map<string, { reservations: number; byClass: Record<AllocationClass, number> }>();
    const pools: PoolUsage[] = [];
    for (const entry of this.#entries.values()) {
      const target = entry.state === 'committed' ? committed : reserved;
      let revision = revisions.get(entry.revision);
      if (!revision) {
        revision = { reservations: 0, byClass: zeroBytes() };
        revisions.set(entry.revision, revision);
      }
      revision.reservations++;
      const held = zeroBytes();
      for (const [name, bytes] of entry.parts) {
        target[name] += bytes;
        if (entry.pooled) pooled[name] += bytes;
        revision.byClass[name] += bytes;
        held[name] = bytes;
      }
      if (entry.pooled) {
        pools.push({
          owner: entry.owner,
          revision: entry.revision,
          documentId: entry.documentId,
          bytes: compact(held),
        });
      }
    }
    const byClass = {} as Record<AllocationClass, ClassUsage>;
    let usedBytes = 0;
    let reservedBytes = 0;
    let committedBytes = 0;
    let pooledBytes = 0;
    for (const name of ALLOCATION_CLASSES) {
      const used = reserved[name] + committed[name];
      byClass[name] = Object.freeze({
        capBytes: this.config.classCaps[name],
        reservedBytes: reserved[name],
        committedBytes: committed[name],
        pooledBytes: pooled[name],
        usedBytes: used,
        remainingBytes: this.config.classCaps[name] - used,
      });
      usedBytes += used;
      reservedBytes += reserved[name];
      committedBytes += committed[name];
      pooledBytes += pooled[name];
    }
    const byRevision = [...revisions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([revision, value]) =>
        Object.freeze({
          revision,
          reservations: value.reservations,
          totalBytes: sum(value.byClass),
          byClass: compact(value.byClass),
        })
      );
    return Object.freeze({
      kind: 'configured' as const,
      totalBytes: this.config.totalBytes,
      headroomBytes: this.config.headroomBytes,
      capacityBytes: this.capacityBytes,
      usedBytes,
      reservedBytes,
      committedBytes,
      pooledBytes,
      remainingBytes: this.capacityBytes - usedBytes,
      byClass: Object.freeze(byClass),
      byRevision: Object.freeze(byRevision),
      pools: Object.freeze(pools),
      liveReservations: this.#entries.size,
      counters: Object.freeze({ ...this.#counters }),
    });
  }

  /** Releases every NON-POOLED live reservation tagged with `documentId`. Pools stay. */
  releaseDocument(documentId: string): ReleaseReport {
    const bytes = zeroBytes();
    let released = 0;
    for (const entry of [...this.#entries.values()]) {
      if (entry.documentId !== documentId || entry.pooled) continue;
      for (const [name, held] of entry.parts) bytes[name] += held;
      this.#release(entry);
      released++;
    }
    return { released, bytes: compact(bytes) };
  }

  /**
   * Device loss or worker restart: zeroes every byte held in a class of `domains`, pools included.
   * Handles stay live and empty until their holders release them, so each holder's own release
   * still returns true exactly once.
   */
  dropDomains(domains: readonly BudgetDomain[]): DropReport {
    const dropped = zeroBytes();
    const droppedPools: PoolUsage[] = [];
    let affected = 0;
    for (const entry of this.#entries.values()) {
      let touched = false;
      const lost = zeroBytes();
      for (const [name, held] of entry.parts) {
        if (held === 0 || !domains.includes(CLASS_DOMAIN[name])) continue;
        entry.parts.set(name, 0);
        this.#used[name] -= held;
        this.#usedTotal -= held;
        dropped[name] += held;
        lost[name] = held;
        touched = true;
      }
      if (!touched) continue;
      affected++;
      if (entry.pooled) {
        droppedPools.push({
          owner: entry.owner,
          revision: entry.revision,
          documentId: entry.documentId,
          bytes: compact(lost),
        });
      }
    }
    return { droppedBytes: compact(dropped), affectedReservations: affected, droppedPools };
  }

  /**
   * Recomputes the ledger from the live reservations and compares it with the running counters
   * and the caps. Returns the problems found; an empty list means the books balance.
   */
  audit(): string[] {
    const problems: string[] = [];
    const scan = zeroBytes();
    for (const entry of this.#entries.values()) {
      if (entry.state === 'released') problems.push(`released reservation ${entry.id} is still in the ledger`);
      for (const [name, held] of entry.parts) {
        if (held < 0) problems.push(`reservation ${entry.id} holds negative bytes in ${name}`);
        scan[name] += held;
      }
    }
    let scanTotal = 0;
    for (const name of ALLOCATION_CLASSES) {
      scanTotal += scan[name];
      if (scan[name] !== this.#used[name]) {
        problems.push(`${name}: reservations hold ${scan[name]} but the counter says ${this.#used[name]}`);
      }
      if (this.#used[name] > this.config.classCaps[name]) problems.push(`${name} is over its cap`);
    }
    if (scanTotal !== this.#usedTotal) {
      problems.push(`reservations hold ${scanTotal} in total but the counter says ${this.#usedTotal}`);
    }
    if (this.#usedTotal > this.capacityBytes) problems.push('the total is over capacity');
    const live = this.#counters.created - this.#counters.released;
    if (live !== this.#entries.size) problems.push(`created - released is ${live} but ${this.#entries.size} are live`);
    return problems;
  }

  #aggregate(parsed: readonly ParsedRequest[]): Record<AllocationClass, number> {
    const need = zeroBytes();
    for (const request of parsed) for (const name of ALLOCATION_CLASSES) need[name] += request.bytes[name];
    return need;
  }

  /** The first limit `need` exceeds: classes in canonical order, then the total. */
  #violation(
    need: Readonly<Record<AllocationClass, number>>,
    assumeFreed: ClassBytes | undefined,
    ignoreUsed: boolean,
    retainedOnly?: Readonly<Record<AllocationClass, number>>
  ): BudgetRefusal | null {
    let freedTotal = 0;
    for (const name of ALLOCATION_CLASSES) {
      const asked = need[name];
      const freed = ignoreUsed ? 0 : (assumeFreed?.[name] ?? 0);
      freedTotal += freed;
      const used = ignoreUsed ? (retainedOnly?.[name] ?? 0) : this.#used[name];
      const cap = this.config.classCaps[name];
      const available = Math.max(0, cap - used + freed);
      if (asked > available) {
        return {
          code: 'class-cap',
          limit: name,
          requestedBytes: asked,
          availableBytes: available,
          capBytes: cap,
          usedBytes: used,
        };
      }
    }
    const asked = sum(need);
    const used = ignoreUsed ? (retainedOnly ? sum(retainedOnly) : 0) : this.#usedTotal;
    const available = Math.max(0, this.capacityBytes - used + freedTotal);
    if (asked > available) {
      return {
        code: 'total-cap',
        limit: 'total',
        requestedBytes: asked,
        availableBytes: available,
        capBytes: this.capacityBytes,
        usedBytes: used,
      };
    }
    return null;
  }

  #admit(request: ParsedRequest): Reservation {
    const entry: Entry = {
      id: this.#nextId++,
      owner: request.owner,
      documentId: request.documentId,
      pooled: request.pooled,
      revision: request.revision,
      state: 'reserved',
      parts: new Map(),
    };
    for (const name of ALLOCATION_CLASSES) {
      const bytes = request.bytes[name];
      if (bytes === 0) continue;
      entry.parts.set(name, bytes);
      this.#used[name] += bytes;
      this.#usedTotal += bytes;
    }
    this.#entries.set(entry.id, entry);
    this.#counters.created++;
    return this.#handle(entry);
  }

  #release(entry: Entry): boolean {
    if (entry.state === 'released') {
      this.#counters.redundantReleases++;
      return false;
    }
    for (const [name, held] of entry.parts) {
      this.#used[name] -= held;
      this.#usedTotal -= held;
    }
    entry.parts.clear();
    entry.state = 'released';
    this.#entries.delete(entry.id);
    this.#counters.released++;
    return true;
  }

  #commit(entry: Entry): boolean {
    if (entry.state !== 'reserved') {
      this.#counters.redundantCommits++;
      return false;
    }
    entry.state = 'committed';
    this.#counters.committed++;
    return true;
  }

  #handle(entry: Entry): Reservation {
    return {
      id: entry.id,
      owner: entry.owner,
      documentId: entry.documentId,
      pooled: entry.pooled,
      get revision() {
        return entry.revision;
      },
      get state() {
        return entry.state;
      },
      held: () => {
        const held = zeroBytes();
        for (const [name, bytes] of entry.parts) held[name] = bytes;
        return compact(held);
      },
      heldTotal: () => {
        let total = 0;
        for (const bytes of entry.parts.values()) total += bytes;
        return total;
      },
      commit: () => this.#commit(entry),
      release: () => this.#release(entry),
      relabel: (revision: string) => {
        if (entry.state === 'released') return false;
        if (typeof revision !== 'string' || revision === '') {
          throw new BudgetError('invalid-request', 'a revision label must be a non-empty string');
        }
        entry.revision = revision;
        return true;
      },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Profiles: named, CONFIGURED budgets.
//
// Every number below is something this program chose to allow itself. None of it was measured on a
// device, and no profile claims a device has this much memory free. Each cap carries its
// provenance: 'atlas-budget' means it is the figure PEWORK-251's budget table encodes (restated
// here, pinned equal to that module by a test, rather than imported, so the CPU raster layer takes
// no dependency on a GPU backend); 'chosen' means a round default picked for this slice with no
// source figure behind it, to be replaced when a measured need exists.
// ---------------------------------------------------------------------------------------------

const MIB = 1024 * 1024;

/**
 * Figures restated from `src/engine/backends/webgpu/atlas-budget.ts` (PEWORK-251): the mobile gate
 * of 160 MiB tracked GPU allocations; the atlas at the 192-tile cap of 256 x 256 RGBA16F tiles
 * (512 KiB each); the 32-layer active write scratch array; the eight-slot download ring; the 64 KiB
 * untracked page-table allowance; and the scratch pool, which that module DERIVES as whatever the
 * gate leaves. `atlas-budget.test.ts` is the source of truth; a test here compares each value.
 */
export const ATLAS_BUDGET_FIGURES = Object.freeze({
  mobileGateBytes: 160 * MIB,
  atlasBytes: 192 * 256 * 256 * 8,
  activeWriteScratchBytes: 256 * 256 * 32 * 8,
  downloadRingBytes: 8 * 256 * 256 * 8,
  pageTableAllowanceBytes: 64 * 1024,
  scratchPoolBytes: 160 * MIB - 192 * 256 * 256 * 8 - 256 * 256 * 32 * 8 - 8 * 256 * 256 * 8 - 64 * 1024,
});

export type BudgetProfileName = 'mobile-conservative' | 'desktop-default';

export type CapProvenance = 'atlas-budget' | 'chosen';

export type BudgetProfile = Readonly<{
  name: BudgetProfileName;
  description: string;
  /** Where the numbers come from, in one honest sentence. */
  provenance: string;
  config: BudgetConfig;
  capProvenance: Readonly<Record<AllocationClass, CapProvenance>>;
}>;

const MOBILE_CONSERVATIVE: BudgetProfile = {
  name: 'mobile-conservative',
  description:
    'A tablet-class quota: the three GPU classes sum to the 160 MiB mobile gate less its page-table allowance.',
  provenance:
    'GPU classes are the atlas-budget table (PEWORK-251). Every other cap, the total and the headroom are chosen defaults, not measurements.',
  config: validateBudgetConfig({
    totalBytes: 320 * MIB,
    headroomBytes: 16 * MIB,
    classCaps: {
      'gpu-atlas': ATLAS_BUDGET_FIGURES.atlasBytes,
      'gpu-scratch': ATLAS_BUDGET_FIGURES.activeWriteScratchBytes + ATLAS_BUDGET_FIGURES.scratchPoolBytes,
      'gpu-staging': ATLAS_BUDGET_FIGURES.downloadRingBytes,
      'cpu-tile-store': 128 * MIB,
      'cpu-recovery-copy': 32 * MIB,
      'transferred-buffer': 16 * MIB,
      'codec-scratch': 8 * MIB,
      display: 16 * MIB,
      'solver-model': 16 * MIB,
    },
  }),
  capProvenance: {
    'gpu-atlas': 'atlas-budget',
    'gpu-scratch': 'atlas-budget',
    'gpu-staging': 'atlas-budget',
    'cpu-tile-store': 'chosen',
    'cpu-recovery-copy': 'chosen',
    'transferred-buffer': 'chosen',
    'codec-scratch': 'chosen',
    display: 'chosen',
    'solver-model': 'chosen',
  },
};

const DESKTOP_DEFAULT: BudgetProfile = {
  name: 'desktop-default',
  description: 'A desktop quota. No source states a desktop gate, so every number is a round default.',
  provenance:
    'Chosen defaults only: neither the card nor the repository states a desktop figure, and nothing was measured.',
  config: validateBudgetConfig({
    totalBytes: 2048 * MIB,
    headroomBytes: 128 * MIB,
    classCaps: {
      'gpu-atlas': 512 * MIB,
      'gpu-scratch': 128 * MIB,
      'gpu-staging': 16 * MIB,
      'cpu-tile-store': 1024 * MIB,
      'cpu-recovery-copy': 128 * MIB,
      'transferred-buffer': 64 * MIB,
      'codec-scratch': 32 * MIB,
      display: 64 * MIB,
      'solver-model': 64 * MIB,
    },
  }),
  capProvenance: {
    'gpu-atlas': 'chosen',
    'gpu-scratch': 'chosen',
    'gpu-staging': 'chosen',
    'cpu-tile-store': 'chosen',
    'cpu-recovery-copy': 'chosen',
    'transferred-buffer': 'chosen',
    'codec-scratch': 'chosen',
    display: 'chosen',
    'solver-model': 'chosen',
  },
};

export const BUDGET_PROFILES: Readonly<Record<BudgetProfileName, BudgetProfile>> = Object.freeze({
  'mobile-conservative': Object.freeze(MOBILE_CONSERVATIVE),
  'desktop-default': Object.freeze(DESKTOP_DEFAULT),
});

export function getBudgetProfile(name: string): BudgetProfile {
  if (!Object.hasOwn(BUDGET_PROFILES, name))
    throw new BudgetError('unknown-profile', `no budget profile named ${name}`);
  return BUDGET_PROFILES[name as BudgetProfileName];
}

/** A fresh ledger for a named profile. */
export const createBudget = (name: BudgetProfileName): MemoryBudget => new MemoryBudget(getBudgetProfile(name).config);
