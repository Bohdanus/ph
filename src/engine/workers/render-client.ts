/**
 * Main-thread client for the render worker (PH-07, PEWORK-86). Holds only IDs and descriptors;
 * no GPU objects or browser handles cross into application state.
 *
 * Identity rules: every worker the client starts gets a new generation. A response is used only
 * if its session, document and generation match the current worker AND it answers an operation
 * the client is still waiting for, in the expected order (accepted, then progress, then one
 * final reply). Anything else is dropped and counted in `stats()`, never published.
 *
 * Ownership: `execute` copies the caller's pixels and transfers the copy. The caller's array is
 * never detached and stays the authoritative source. The client does not keep tiles for a
 * resend: after a restart or worker failure, pending operations end as `restarted` or `failed`
 * and the caller resubmits from its own canonical store. `composite` does the same with every
 * tile it sends.
 *
 * Composites (PEWORK-88 slice 4) end as exactly one of: a frame, `stale` (a newer revision
 * superseded it), `refused` (never a frame), `cancelled`, an error, `restarted` or `failed`. A
 * frame is used only if it answers the requested revision at the requested size with finite
 * samples. Cancel wins: once `cancel()` is called, the composite ends as `cancelled` even if its
 * frame was already on its way.
 */
import {
  ALGORITHM_VERSIONS,
  type CompositeGrid,
  type CompositeRefusalReason,
  type CompositeRequest,
  type CompositeSpec,
  type CompositeTile,
  type FrameResponse,
  type MessageIdentity,
  parseWorkerRequest,
  parseWorkerResponse,
  type TileOperation,
  type TilePayload,
  assertTilePayload,
  WORKER_PROTOCOL_VERSION,
  type RefusedResponse,
  type StaleResponse,
  type WorkerErrorCode,
  type WorkerRequest,
  type WorkerResponse,
} from '../contracts/worker-protocol';
import { type CapabilityReport, parseCapabilityReport } from '../backends/capabilities';

/** The part of `Worker` the client uses, so tests can supply a scripted fake. */
export type WorkerLike = {
  postMessage(message: WorkerRequest, transfer: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  terminate(): void;
};

/** Endings shared by every operation kind. */
type CommonOutcome =
  | { status: 'cancelled' }
  | { status: 'error'; code: WorkerErrorCode | 'bad-result'; message: string }
  /** The worker was replaced or disposed before answering; resubmit from the canonical store. */
  | { status: 'restarted' }
  /** The worker crashed or failed to start; call `restart()` before trying again. */
  | { status: 'failed'; message: string };

export type ExecuteOutcome = { status: 'done'; output: TilePayload } | CommonOutcome;

export type CompositeFrame = {
  revision: number;
  path: 'gpu' | 'cpu';
  /** The GPU device generation that produced it; 0 for CPU frames. */
  deviceGeneration: number;
  width: number;
  height: number;
  pixels: Float32Array;
};

export type CompositeOutcome =
  | { status: 'frame'; frame: CompositeFrame }
  /** Never published: `newerRevision` superseded it. */
  | { status: 'stale'; revision: number; newerRevision: number }
  | { status: 'refused'; reason: CompositeRefusalReason; tile: { tx: number; ty: number } | null }
  | CommonOutcome;

export type CompositeInput = { revision: number; grid: CompositeGrid; spec: CompositeSpec };

export type ProgressListener = (completedRows: number, totalRows: number) => void;

export type ClientState = 'idle' | 'starting' | 'ready' | 'failed' | 'disposed';

type PendingBase = {
  operationId: string;
  generation: number;
  width: number;
  height: number;
  accepted: boolean;
  cancelRequested: boolean;
};

type ExecutePending = PendingBase & {
  kind: 'execute';
  algorithmVersion: number;
  lastCompletedRows: number;
  onProgress?: ProgressListener;
  resolve: (outcome: ExecuteOutcome) => void;
};

type CompositePending = PendingBase & {
  kind: 'composite';
  revision: number;
  resolve: (outcome: CompositeOutcome) => void;
};

type Pending = ExecutePending | CompositePending;

export type RenderClientOptions = {
  sessionId: string;
  documentId: string;
  createWorker?: () => WorkerLike;
  /** Milliseconds to wait for `ready` before the start counts as failed. */
  startTimeoutMs?: number;
};

export function defaultCreateWorker(): WorkerLike {
  return new Worker(new URL('./render-worker.ts', import.meta.url), {
    type: 'module',
    name: 'ph-render-worker',
  }) as unknown as WorkerLike;
}

export class RenderClient {
  readonly sessionId: string;
  readonly documentId: string;
  private readonly createWorker: () => WorkerLike;
  private readonly startTimeoutMs: number;
  private worker: WorkerLike | null = null;
  private generation = 0;
  private state: ClientState = 'idle';
  private readonly pending = new Map<string, Pending>();
  private readonly probes = new Map<string, (report: CapabilityReport | null) => void>();
  private nextId = 1;
  private dropped = { invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0 };
  private startWaiter: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(options: RenderClientOptions) {
    this.sessionId = options.sessionId;
    this.documentId = options.documentId;
    this.createWorker = options.createWorker ?? defaultCreateWorker;
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000;
  }

  getState(): ClientState {
    return this.state;
  }

  getGeneration(): number {
    return this.generation;
  }

  /** Counts of responses the client refused to use. */
  stats() {
    return { ...this.dropped, pending: this.pending.size };
  }

  private identity(): MessageIdentity {
    return { sessionId: this.sessionId, documentId: this.documentId, generation: this.generation };
  }

  /** Starts a worker for a new generation. Resolves true once it answers `ready`. */
  start(): Promise<boolean> {
    if (this.state === 'disposed') return Promise.resolve(false);
    this.teardown('restarted');
    this.generation += 1;
    this.state = 'starting';
    let worker: WorkerLike;
    try {
      worker = this.createWorker();
    } catch {
      this.state = 'failed';
      return Promise.resolve(false);
    }
    this.worker = worker;
    const generation = this.generation;
    worker.onmessage = (event) => this.receive(generation, event.data);
    worker.onerror = () => this.fail(generation, 'worker error');
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(
        () => this.fail(generation, 'worker did not answer initialize in time'),
        this.startTimeoutMs
      );
      this.startWaiter = { resolve, timer };
      worker.postMessage({ ...this.identity(), type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION }, []);
    });
  }

  /** Replaces the worker. Pending operations end as `restarted`; none of their replies are used. */
  restart(): Promise<boolean> {
    return this.start();
  }

  execute(
    operation: TileOperation,
    tile: TilePayload,
    onProgress?: ProgressListener
  ): {
    operationId: string;
    done: Promise<ExecuteOutcome>;
  } {
    const operationId = `op-${this.generation}-${this.nextId++}`;
    if (this.state !== 'ready' || !this.worker) {
      return { operationId, done: Promise.resolve({ status: 'failed', message: `client is ${this.state}` }) };
    }
    assertTilePayload(tile);
    const copy = new Float32Array(tile.pixels);
    const algorithmVersion = ALGORITHM_VERSIONS[operation.kind];
    const done = new Promise<ExecuteOutcome>((resolve) => {
      this.pending.set(operationId, {
        kind: 'execute',
        operationId,
        generation: this.generation,
        algorithmVersion,
        width: tile.width,
        height: tile.height,
        accepted: false,
        cancelRequested: false,
        lastCompletedRows: 0,
        onProgress,
        resolve,
      });
    });
    this.worker.postMessage(
      {
        ...this.identity(),
        type: 'execute',
        operationId,
        algorithmVersion,
        operation,
        input: { width: tile.width, height: tile.height, pixels: copy },
      },
      [copy.buffer]
    );
    return { operationId, done };
  }

  /**
   * Composites one document revision in the worker. Revisions must strictly increase per worker.
   * Every tile array is copied and the copies are transferred; the caller's arrays stay attached.
   * Throws `WorkerProtocolError` for a malformed request, before anything is sent.
   */
  composite(input: CompositeInput): { operationId: string; done: Promise<CompositeOutcome> } {
    const operationId = `op-${this.generation}-${this.nextId++}`;
    if (this.state !== 'ready' || !this.worker) {
      return { operationId, done: Promise.resolve({ status: 'failed', message: `client is ${this.state}` }) };
    }
    // Validates the caller's request in place, so a malformed one throws here and sends nothing.
    const parsed = parseWorkerRequest({
      ...this.identity(),
      type: 'composite',
      operationId,
      revision: input.revision,
      grid: input.grid,
      spec: input.spec,
    }) as CompositeRequest;
    const transfer: ArrayBuffer[] = [];
    const copyTiles = (tiles: readonly CompositeTile[]): CompositeTile[] =>
      tiles.map(({ tx, ty, content }) => {
        if (typeof content === 'string') return { tx, ty, content };
        const copy = new Float32Array(content);
        transfer.push(copy.buffer);
        return { tx, ty, content: copy };
      });
    const spec: CompositeSpec =
      parsed.spec.mode === 'translate'
        ? { ...parsed.spec, tiles: copyTiles(parsed.spec.tiles) }
        : {
            mode: 'normal',
            layers: parsed.spec.layers.map((l) => ({ opacity: l.opacity, tiles: copyTiles(l.tiles) })),
          };
    const request: CompositeRequest = { ...parsed, spec };
    const done = new Promise<CompositeOutcome>((resolve) => {
      this.pending.set(operationId, {
        kind: 'composite',
        operationId,
        generation: this.generation,
        revision: request.revision,
        width: request.grid.width,
        height: request.grid.height,
        accepted: false,
        cancelRequested: false,
        resolve,
      });
    });
    this.worker.postMessage(request, transfer);
    return { operationId, done };
  }

  /**
   * Asks the worker to stop. The operation ends as `cancelled` even if a result was already on
   * its way: once cancelled, its output is never published.
   */
  cancel(operationId: string): void {
    const p = this.pending.get(operationId);
    if (!p || !this.worker) return;
    p.cancelRequested = true;
    this.worker.postMessage({ ...this.identity(), type: 'cancel', operationId }, []);
  }

  /** Asks the worker in its own environment what it supports. Null if it cannot answer. */
  probeCapabilities(): Promise<CapabilityReport | null> {
    if (this.state !== 'ready' || !this.worker) return Promise.resolve(null);
    const requestId = `probe-${this.generation}-${this.nextId++}`;
    return new Promise((resolve) => {
      this.probes.set(requestId, resolve);
      this.worker?.postMessage({ ...this.identity(), type: 'probe-capabilities', requestId }, []);
    });
  }

  dispose(): void {
    if (this.state === 'disposed') return;
    this.worker?.postMessage({ ...this.identity(), type: 'dispose' }, []);
    this.teardown('restarted');
    this.state = 'disposed';
  }

  private settle(p: ExecutePending, outcome: ExecuteOutcome): void;
  private settle(p: CompositePending, outcome: CompositeOutcome): void;
  private settle(p: Pending, outcome: CommonOutcome): void;
  private settle(p: Pending, outcome: ExecuteOutcome | CompositeOutcome): void {
    this.pending.delete(p.operationId);
    (p.resolve as (o: ExecuteOutcome | CompositeOutcome) => void)(outcome);
  }

  /** Ends the current worker and everything waiting on it. */
  private teardown(reason: 'restarted' | 'failed', message = ''): void {
    if (this.startWaiter) {
      clearTimeout(this.startWaiter.timer);
      this.startWaiter.resolve(false);
      this.startWaiter = null;
    }
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    for (const p of [...this.pending.values()]) {
      this.settle(p, reason === 'failed' ? { status: 'failed', message } : { status: 'restarted' });
    }
    for (const resolve of this.probes.values()) resolve(null);
    this.probes.clear();
  }

  private fail(generation: number, message: string): void {
    if (generation !== this.generation || this.state === 'disposed') return;
    this.teardown('failed', message);
    this.state = 'failed';
  }

  private receive(generation: number, data: unknown): void {
    // A message from a worker this client already replaced, even before parsing.
    if (generation !== this.generation) {
      this.dropped.staleIdentity++;
      return;
    }
    let msg: WorkerResponse;
    try {
      msg = parseWorkerResponse(data);
    } catch {
      this.dropped.invalid++;
      return;
    }
    const current = this.identity();
    if (
      msg.sessionId !== current.sessionId ||
      msg.documentId !== current.documentId ||
      msg.generation !== current.generation
    ) {
      this.dropped.staleIdentity++;
      return;
    }

    switch (msg.type) {
      case 'ready': {
        if (this.state !== 'starting' || !this.startWaiter) {
          this.dropped.outOfOrder++;
          return;
        }
        if (msg.protocolVersion !== WORKER_PROTOCOL_VERSION) {
          // A worker built from other code: fail now rather than wait for the start timeout.
          this.fail(generation, `worker speaks protocol ${msg.protocolVersion}`);
          return;
        }
        clearTimeout(this.startWaiter.timer);
        const { resolve } = this.startWaiter;
        this.startWaiter = null;
        this.state = 'ready';
        resolve(true);
        return;
      }
      case 'capabilities': {
        const resolve = this.probes.get(msg.requestId);
        if (!resolve) {
          this.dropped.unknownOperation++;
          return;
        }
        this.probes.delete(msg.requestId);
        try {
          resolve(parseCapabilityReport(msg.report));
        } catch {
          this.dropped.invalid++;
          resolve(null);
        }
        return;
      }
      case 'disposed':
        return;
      case 'error':
        if (msg.operationId === null) {
          if (this.state === 'starting') this.fail(generation, `${msg.code}: ${msg.message}`);
          return;
        }
        break;
      default:
        break;
    }

    const operationId = 'operationId' in msg ? msg.operationId : null;
    const p = operationId === null ? undefined : this.pending.get(operationId);
    if (!p || p.generation !== msg.generation) {
      this.dropped.unknownOperation++;
      return;
    }
    switch (msg.type) {
      case 'accepted':
        if (p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        p.accepted = true;
        return;
      case 'progress':
        if (
          p.kind !== 'execute' ||
          !p.accepted ||
          msg.completedRows < p.lastCompletedRows ||
          msg.totalRows !== p.height
        ) {
          this.dropped.outOfOrder++;
          return;
        }
        p.lastCompletedRows = msg.completedRows;
        if (!p.cancelRequested) p.onProgress?.(msg.completedRows, msg.totalRows);
        return;
      case 'result': {
        if (p.kind !== 'execute' || !p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        if (p.cancelRequested) {
          this.settle(p, { status: 'cancelled' });
          return;
        }
        if (
          msg.algorithmVersion !== p.algorithmVersion ||
          msg.output.width !== p.width ||
          msg.output.height !== p.height
        ) {
          this.settle(p, { status: 'error', code: 'bad-result', message: 'result does not match the request' });
          return;
        }
        for (const v of msg.output.pixels) {
          if (!Number.isFinite(v)) {
            this.settle(p, { status: 'error', code: 'bad-result', message: 'result has a non-finite sample' });
            return;
          }
        }
        this.settle(p, { status: 'done', output: msg.output });
        return;
      }
      case 'cancelled':
        if (!p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        this.settle(p, { status: 'cancelled' });
        return;
      case 'error':
        this.settle(p, { status: 'error', code: msg.code, message: msg.message });
        return;
      case 'frame':
      case 'stale':
      case 'refused':
        if (p.kind !== 'composite' || !p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        this.receiveComposite(p, msg);
        return;
    }
  }

  private receiveComposite(p: CompositePending, msg: FrameResponse | StaleResponse | RefusedResponse): void {
    if (p.cancelRequested) {
      this.settle(p, { status: 'cancelled' });
      return;
    }
    if (msg.revision !== p.revision) {
      this.settle(p, { status: 'error', code: 'bad-result', message: 'reply names another revision' });
      return;
    }
    switch (msg.type) {
      case 'stale':
        this.settle(p, { status: 'stale', revision: msg.revision, newerRevision: msg.newerRevision });
        return;
      case 'refused':
        this.settle(p, { status: 'refused', reason: msg.reason, tile: msg.tile });
        return;
      case 'frame': {
        if (msg.width !== p.width || msg.height !== p.height) {
          this.settle(p, { status: 'error', code: 'bad-result', message: 'frame does not match the requested grid' });
          return;
        }
        const { pixels } = msg;
        for (let i = 0; i < pixels.length; i++) {
          if (!Number.isFinite(pixels[i])) {
            this.settle(p, { status: 'error', code: 'bad-result', message: 'frame has a non-finite sample' });
            return;
          }
        }
        const { revision, path, deviceGeneration, width, height } = msg;
        this.settle(p, { status: 'frame', frame: { revision, path, deviceGeneration, width, height, pixels } });
        return;
      }
    }
  }
}
