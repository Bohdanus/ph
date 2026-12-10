/**
 * Render-worker message handling (PH-07, PEWORK-86), separated from the Worker global so it can
 * be unit-tested with deterministic interleavings. `render-worker.ts` wires it to `self`.
 *
 * One worker serves one identity (session, document, generation), fixed by `initialize`. It runs
 * operations one at a time from a bounded queue and checks for cancellation between row bands.
 * Rules:
 *  - Nothing but `initialize` is handled before initialization; a second `initialize` with a
 *    different identity is refused (the client starts a new worker for a new generation).
 *  - A message with another identity is answered with `wrong-identity` and otherwise ignored.
 *  - An operation ID is accepted at most once per worker, even after it finishes.
 *  - `accepted` is posted as soon as the worker holds the transferred input, before any work.
 *  - A result is posted only if the operation finished, was not cancelled or released, and
 *    every output sample is finite. The output buffer is transferred; the worker keeps nothing.
 *  - After `dispose` every message is ignored.
 *
 * Composites (PEWORK-88 slice 4) run in their own lane, one at a time, on one `CompositeSession`
 * per grid (the worker already serves a single identity):
 *  - One at a time, so the GPU budget the kernels respect holds for the worker as a whole.
 *  - Revisions must strictly increase across every composite this worker accepts; a
 *    non-increasing one is refused with `revision-order` and never accepted.
 *  - A composite still waiting when a newer one is accepted is superseded: it is answered
 *    `stale`, naming the newer revision, and never runs.
 *  - The GPU run cannot be interrupted, so a cancel or release of a running composite is honoured
 *    when it finishes: its frame is dropped and only `cancelled` (for a cancel) is posted.
 *  - Refusals (nonresident tile, atlas full, over budget) are posted as `refused`, never as frames.
 *  - The device comes from `navigator.gpu` in this scope, a fresh adapter for every device (an
 *    adapter can create only one). Without WebGPU the session renders on the CPU reference, and
 *    the frame says which path produced it.
 *  - A new grid disposes the previous session (destroying its device) before the next render.
 *    `dispose` disposes the session too.
 *  - Frame pixels are transferred. This relies on `CompositeSession.render` keeping no reference
 *    to the pixels of a frame it returns.
 */
import {
  ALGORITHM_VERSIONS,
  type CompositeGrid,
  type CompositeRequest,
  type CompositeSpec,
  type CompositeTile,
  type ExecuteRequest,
  type MessageIdentity,
  parseWorkerRequest,
  sameIdentity,
  WORKER_PROTOCOL_VERSION,
  type WorkerErrorCode,
  type WorkerResponse,
} from '../contracts/worker-protocol';
import { runTileOperation } from '../backends/cpu/tile-ops';
import { probeCapabilities, type ProbeEnvironment } from '../backends/capabilities';
import { BYTES_PER_TEXEL } from '../backends/webgpu/atlas-allocator';
import { type TileContent, type TileStore, tileKey } from '../backends/cpu/composite-reference';
import { type GpuBankFormat, type GpuCompositeRequest, MAX_BANKS } from '../backends/webgpu/composite-gpu';
import {
  CompositeSession,
  type DeviceProvider,
  type RenderOutcome,
  type SessionOptions,
} from '../backends/webgpu/composite-session';

export type PostResponse = (message: WorkerResponse, transfer: Transferable[]) => void;

/** How the worker's composite sessions are built. Everything is optional; tests inject fakes. */
export type CompositeWorkerOptions = {
  /** Defaults to `navigator.gpu` in the worker scope, or no device when it is absent. */
  provider?: DeviceProvider;
  runner?: SessionOptions['runner'];
  /** Bank format. Defaults to rgba32float: float32 holds every document format exactly. */
  format?: GpuBankFormat;
  /** Defaults to what lets `MAX_BANKS` banks share the budget, capped at 256 layers. */
  slicesPerBank?: number;
  budgetBytes?: number;
  maxDeviceRecreations?: number;
  lossGraceMs?: number;
};

export type RenderWorkerCoreOptions = {
  /** Most operations waiting or running at once; further executes get `queue-full`. */
  maxQueued?: number;
  bandRows?: number;
  /** Lets queued messages (such as cancel) arrive between bands. Defaults to a macrotask. */
  yieldToEvents?: () => Promise<void>;
  /** Overrides the probe environment, for tests. */
  probeEnvironment?: () => ProbeEnvironment;
  composite?: CompositeWorkerOptions;
};

const defaultYield = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

const DEFAULT_BUDGET_BYTES = 64 * 1024 * 1024;
/** WebGPU's default `maxTextureArrayLayers`. */
const DEFAULT_MAX_ARRAY_LAYERS = 256;

/** Asks this scope's WebGPU for a device, from a fresh adapter each time. Null without WebGPU. */
export const navigatorDeviceProvider: DeviceProvider = async () => {
  const gpu = (globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter();
  return adapter ? adapter.requestDevice() : null;
};

/** Slices per bank such that `MAX_BANKS` banks of this grid's tiles share the budget. */
export function defaultSlicesPerBank(grid: CompositeGrid, format: GpuBankFormat, budgetBytes: number): number {
  const sliceBytes = grid.tileSize * grid.tileSize * BYTES_PER_TEXEL[format];
  return Math.max(1, Math.min(DEFAULT_MAX_ARRAY_LAYERS, Math.floor(budgetBytes / MAX_BANKS / sliceBytes)));
}

/** A tile list as a store. A tile the list does not name is nonresident. */
function storeOf(tiles: readonly CompositeTile[]): TileStore {
  const byKey = new Map<string, TileContent>();
  for (const t of tiles) byKey.set(tileKey(t.tx, t.ty), t.content);
  return (tx, ty) => byKey.get(tileKey(tx, ty)) ?? 'nonresident';
}

function toGpuRequest(spec: CompositeSpec): GpuCompositeRequest {
  if (spec.mode === 'translate') return { mode: 'translate', source: storeOf(spec.tiles), dx: spec.dx, dy: spec.dy };
  return { mode: 'normal', layers: spec.layers.map((l) => ({ store: storeOf(l.tiles), opacity: l.opacity })) };
}

function sameGrid(a: CompositeGrid, b: CompositeGrid): boolean {
  return a.width === b.width && a.height === b.height && a.tileSize === b.tileSize;
}

/** Pixels whose buffer can be transferred without taking anything else along. */
function ownedBuffer(pixels: Float32Array): Float32Array {
  return pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength ? pixels : new Float32Array(pixels);
}

export function createRenderWorkerCore(post: PostResponse, options: RenderWorkerCoreOptions = {}) {
  const maxQueued = options.maxQueued ?? 8;
  const yieldToEvents = options.yieldToEvents ?? defaultYield;
  const compositeOptions = options.composite ?? {};
  let identity: MessageIdentity | null = null;
  let disposed = false;
  const queue: ExecuteRequest[] = [];
  const seenOperations = new Set<string>();
  /** Operations whose result must not be posted: cancelled (`true` = reply) or released. */
  const stopped = new Map<string, { reply: boolean }>();
  let running: ExecuteRequest | null = null;
  let pumping = false;

  const compositeQueue: CompositeRequest[] = [];
  let compositeRunning: CompositeRequest | null = null;
  let compositePumping = false;
  /** The last composite revision accepted; the next must be greater. */
  let lastRevision = Number.NEGATIVE_INFINITY;
  let session: { grid: CompositeGrid; session: CompositeSession } | null = null;

  function error(id: MessageIdentity, operationId: string | null, code: WorkerErrorCode, message: string) {
    post({ ...id, type: 'error', operationId, code, message }, []);
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (!disposed && queue.length > 0) {
        const req = queue.shift() as ExecuteRequest;
        running = req;
        const outcome = await runTileOperation(req.operation, req.input, {
          bandRows: options.bandRows,
          checkpoint: async (completedRows, totalRows) => {
            if (disposed || stopped.has(req.operationId)) return false;
            post({ ...identityOf(req), type: 'progress', operationId: req.operationId, completedRows, totalRows }, []);
            await yieldToEvents();
            return !disposed && !stopped.has(req.operationId);
          },
        });
        running = null;
        if (disposed) return;
        const stop = stopped.get(req.operationId);
        if (stop) {
          stopped.delete(req.operationId);
          if (stop.reply) post({ ...identityOf(req), type: 'cancelled', operationId: req.operationId }, []);
          continue;
        }
        if (outcome.status === 'cancelled') continue; // unreachable without a stop entry; kept for safety
        if (outcome.status === 'non-finite') {
          error(identityOf(req), req.operationId, 'non-finite-output', `non-finite sample at index ${outcome.index}`);
          continue;
        }
        post(
          {
            ...identityOf(req),
            type: 'result',
            operationId: req.operationId,
            algorithmVersion: req.algorithmVersion,
            output: outcome.output,
          },
          [outcome.output.pixels.buffer]
        );
      }
    } finally {
      pumping = false;
    }
  }

  /** The session for `grid`, replacing (and disposing) one built for another grid. */
  function sessionFor(grid: CompositeGrid): CompositeSession {
    if (session && sameGrid(session.grid, grid)) return session.session;
    session?.session.dispose();
    const format = compositeOptions.format ?? 'rgba32float';
    const budgetBytes = compositeOptions.budgetBytes ?? DEFAULT_BUDGET_BYTES;
    const created = new CompositeSession(
      compositeOptions.provider ?? navigatorDeviceProvider,
      grid,
      {
        format,
        budgetBytes,
        slicesPerBank: compositeOptions.slicesPerBank ?? defaultSlicesPerBank(grid, format, budgetBytes),
        maxDeviceRecreations: compositeOptions.maxDeviceRecreations,
        lossGraceMs: compositeOptions.lossGraceMs,
        runner: compositeOptions.runner,
      },
      () => {} // frames are taken from render()'s outcome, which also carries refusals
    );
    session = { grid, session: created };
    return created;
  }

  function postOutcome(req: CompositeRequest, outcome: RenderOutcome): void {
    const id = identityOf(req);
    const { operationId, revision } = req;
    switch (outcome.status) {
      case 'published': {
        const { frame } = outcome;
        const pixels = ownedBuffer(frame.pixels);
        post(
          {
            ...id,
            type: 'frame',
            operationId,
            revision,
            path: frame.path,
            deviceGeneration: frame.generation,
            width: req.grid.width,
            height: req.grid.height,
            pixels,
          },
          [pixels.buffer]
        );
        return;
      }
      case 'stale':
        // Unreachable while composites run one at a time; kept so a session-level stale is never lost.
        post({ ...id, type: 'stale', operationId, revision, newerRevision: outcome.latestPublished }, []);
        return;
      case 'refused':
        post(
          {
            ...id,
            type: 'refused',
            operationId,
            revision,
            reason: outcome.reason,
            tile: outcome.reason === 'nonresident' ? outcome.tile : null,
          },
          []
        );
        return;
    }
  }

  async function pumpComposites(): Promise<void> {
    if (compositePumping) return;
    compositePumping = true;
    try {
      while (!disposed && compositeQueue.length > 0) {
        const req = compositeQueue.shift() as CompositeRequest;
        compositeRunning = req;
        let outcome: RenderOutcome | { status: 'failed'; message: string };
        try {
          outcome = await sessionFor(req.grid).render(req.revision, toGpuRequest(req.spec));
        } catch (e) {
          outcome = { status: 'failed', message: e instanceof Error ? e.message : String(e) };
        }
        compositeRunning = null;
        if (disposed) return;
        const stop = stopped.get(req.operationId);
        if (stop) {
          // Cancel wins: whatever the render produced is dropped.
          stopped.delete(req.operationId);
          if (stop.reply) post({ ...identityOf(req), type: 'cancelled', operationId: req.operationId }, []);
          continue;
        }
        if (outcome.status === 'failed') {
          error(identityOf(req), req.operationId, 'internal', outcome.message);
          continue;
        }
        postOutcome(req, outcome);
      }
    } finally {
      compositePumping = false;
    }
  }

  function identityOf(m: MessageIdentity): MessageIdentity {
    return { sessionId: m.sessionId, documentId: m.documentId, generation: m.generation };
  }

  /** Operations waiting or running, not counting composites still waiting (a new one supersedes them). */
  function inFlight(): number {
    return queue.length + (running ? 1 : 0) + (compositeRunning ? 1 : 0);
  }

  function acceptComposite(id: MessageIdentity, req: CompositeRequest): void {
    if (seenOperations.has(req.operationId)) {
      error(id, req.operationId, 'duplicate-operation', 'operation ID already used');
      return;
    }
    if (req.revision <= lastRevision) {
      error(id, req.operationId, 'revision-order', `revision must be greater than ${lastRevision}`);
      return;
    }
    if (inFlight() >= maxQueued) {
      error(id, req.operationId, 'queue-full', `at most ${maxQueued} operations at once`);
      return;
    }
    for (const older of compositeQueue.splice(0)) {
      post(
        { ...id, type: 'stale', operationId: older.operationId, revision: older.revision, newerRevision: req.revision },
        []
      );
    }
    seenOperations.add(req.operationId);
    lastRevision = req.revision;
    post({ ...id, type: 'accepted', operationId: req.operationId }, []);
    compositeQueue.push(req);
    void pumpComposites();
  }

  async function handle(raw: unknown): Promise<void> {
    if (disposed) return;
    let req;
    try {
      req = parseWorkerRequest(raw);
    } catch (e) {
      // Without a valid identity the client could not match a reply, so answer only once one exists.
      if (identity) error(identity, null, 'invalid-request', e instanceof Error ? e.message : String(e));
      return;
    }
    const id = identityOf(req);

    if (req.type === 'initialize') {
      if (req.protocolVersion !== WORKER_PROTOCOL_VERSION) {
        error(id, null, 'protocol-mismatch', `worker speaks protocol ${WORKER_PROTOCOL_VERSION}`);
        return;
      }
      if (identity && !sameIdentity(identity, id)) {
        error(id, null, 'wrong-identity', 'worker is already initialized for another identity');
        return;
      }
      identity = id;
      post({ ...id, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION }, []);
      return;
    }
    if (!identity) {
      const opId = req.type === 'execute' || req.type === 'composite' ? req.operationId : null;
      error(id, opId, 'not-initialized', 'initialize first');
      return;
    }
    if (!sameIdentity(identity, id)) {
      const opId = 'operationId' in req ? req.operationId : null;
      error(id, opId, 'wrong-identity', 'message identity does not match this worker');
      return;
    }

    switch (req.type) {
      case 'execute': {
        if (seenOperations.has(req.operationId)) {
          error(id, req.operationId, 'duplicate-operation', 'operation ID already used');
          return;
        }
        if (req.algorithmVersion !== ALGORITHM_VERSIONS[req.operation.kind]) {
          error(
            id,
            req.operationId,
            'algorithm-mismatch',
            `worker runs version ${ALGORITHM_VERSIONS[req.operation.kind]}`
          );
          return;
        }
        if (inFlight() + compositeQueue.length >= maxQueued) {
          error(id, req.operationId, 'queue-full', `at most ${maxQueued} operations at once`);
          return;
        }
        seenOperations.add(req.operationId);
        post({ ...id, type: 'accepted', operationId: req.operationId }, []);
        queue.push(req);
        void pump();
        return;
      }
      case 'composite':
        acceptComposite(id, req);
        return;
      case 'cancel':
      case 'release': {
        const reply = req.type === 'cancel';
        const index = queue.findIndex((q) => q.operationId === req.operationId);
        const compositeIndex = compositeQueue.findIndex((q) => q.operationId === req.operationId);
        if (index >= 0 || compositeIndex >= 0) {
          if (index >= 0) queue.splice(index, 1);
          else compositeQueue.splice(compositeIndex, 1);
          if (reply) post({ ...id, type: 'cancelled', operationId: req.operationId }, []);
        } else if (running?.operationId === req.operationId || compositeRunning?.operationId === req.operationId) {
          stopped.set(req.operationId, { reply });
        }
        // Unknown or already finished: nothing to stop. The client drops any late reply.
        return;
      }
      case 'probe-capabilities': {
        const report = await probeCapabilities(options.probeEnvironment?.());
        if (!disposed) post({ ...id, type: 'capabilities', requestId: req.requestId, report }, []);
        return;
      }
      case 'dispose': {
        disposed = true;
        queue.length = 0;
        compositeQueue.length = 0;
        session?.session.dispose();
        session = null;
        post({ ...id, type: 'disposed' }, []);
        return;
      }
    }
  }

  return { handle };
}
