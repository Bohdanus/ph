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
 * and the caller resubmits from its own canonical store.
 */
import {
  ALGORITHM_VERSIONS,
  type MessageIdentity,
  parseWorkerResponse,
  type TileOperation,
  type TilePayload,
  assertTilePayload,
  WORKER_PROTOCOL_VERSION,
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

export type ExecuteOutcome =
  | { status: 'done'; output: TilePayload }
  | { status: 'cancelled' }
  | { status: 'error'; code: WorkerErrorCode | 'bad-result'; message: string }
  /** The worker was replaced or disposed before answering; resubmit from the canonical store. */
  | { status: 'restarted' }
  /** The worker crashed or failed to start; call `restart()` before trying again. */
  | { status: 'failed'; message: string };

export type ProgressListener = (completedRows: number, totalRows: number) => void;

export type ClientState = 'idle' | 'starting' | 'ready' | 'failed' | 'disposed';

type Pending = {
  operationId: string;
  generation: number;
  algorithmVersion: number;
  width: number;
  height: number;
  accepted: boolean;
  cancelRequested: boolean;
  lastCompletedRows: number;
  onProgress?: ProgressListener;
  resolve: (outcome: ExecuteOutcome) => void;
};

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

  private settle(p: Pending, outcome: ExecuteOutcome): void {
    this.pending.delete(p.operationId);
    p.resolve(outcome);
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
        if (!p.accepted || msg.completedRows < p.lastCompletedRows || msg.totalRows !== p.height) {
          this.dropped.outOfOrder++;
          return;
        }
        p.lastCompletedRows = msg.completedRows;
        if (!p.cancelRequested) p.onProgress?.(msg.completedRows, msg.totalRows);
        return;
      case 'result': {
        if (!p.accepted) {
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
    }
  }
}
