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
 *
 * Tile identity (PEWORK-88 slice 6) lets the GPU compositor keep tiles resident across renders:
 *  - A tile sent with a `tileId` and content is kept in the worker's tile store (tile-store.ts)
 *    under `tileId@tileVersion`, replacing any other version. A later reference to exactly that
 *    id and version resolves to the SAME array, so the compositor's identity residency hits.
 *  - Uploads are stored as soon as the composite is read, whatever happens to it next (refused,
 *    superseded, cancelled), so what the client recorded as sent is what the worker holds,
 *    until eviction. A composite's own references are resolved, and marked used, before its
 *    uploads are stored, so its uploads never evict what it reads.
 *  - A reference the store cannot resolve exactly (never sent, evicted, cleared, or another
 *    version) refuses the whole composite `unknown-tile`, naming each such id. Nothing is
 *    rendered from it. The refusal replaces `accepted` and consumes no revision, so the client
 *    can resend the same revision with content.
 *  - A grid change clears the tile store (edge-tile sizes depend on the grid, and the device is
 *    replaced anyway). The revision order survives it. `dispose` clears the store.
 *  - Each frame reports how many tile entries carried content and how many were references, the
 *    GPU compositor's upload, reuse and eviction counts for its run, and the tile store's budget
 *    and occupancy when it was posted.
 *  - The store's byte budget is `initialize.tileStoreBytes` when given (protocol version 5), else
 *    `CompositeWorkerOptions.tileStoreBytes`, else 256 MiB. Each `initialize` that names a budget
 *    starts an empty store with it; references to what the old store held then refuse
 *    `unknown-tile` and are resent.
 *
 * Presenting (PEWORK-88 slice 7). `attach-canvas` hands the worker an OffscreenCanvas
 * (canvas-presenter.ts). A composite whose `output.present` is set draws its frame there:
 *  - GPU frames are presented by the compositor on the device that rendered them, with no
 *    readback (`output.pixels` false skips the readback entirely). CPU frames are encoded with
 *    the same display policy and put on a 2D context. A canvas keeps the context type of its
 *    first present; a frame from the other path is refused `present-unavailable`.
 *  - The present point is after the composite has finished and right before the present is
 *    submitted, with no await between the decision and the submit. A frame may be presented
 *    there only if the worker is not disposed, the composite was not cancelled or released, and
 *    its revision is not older than the newest one presented. So a cancel read before the
 *    present point wins: nothing reaches the canvas and `cancelled` is posted. A cancel read
 *    after it cannot take the present back: the frame is posted, saying `presented`.
 *  - Superseded composites never run, so they never present; presents reach the canvas in
 *    revision order.
 *  - After a device loss the session retries on a new device and asks for the canvas again; the
 *    presenter configures the context for the new device. A grid change resizes the canvas and
 *    configures it again.
 *  - A composite that asks to present when no canvas is attached gets `invalid-request`.
 */
import {
  ALGORITHM_VERSIONS,
  type CompositeFrameStats,
  type CompositeGrid,
  type CompositeRequest,
  type CompositeTile,
  type ExecuteRequest,
  type MessageIdentity,
  parseWorkerRequest,
  sameIdentity,
  MAX_ID_LENGTH,
  WORKER_PROTOCOL_VERSION,
  type TileId,
  type UnknownTile,
  type UploadTile,
  type WorkerErrorCode,
  type WorkerResponse,
} from '../contracts/worker-protocol';
import { runTileOperation } from '../backends/cpu/tile-ops';
import { probeCapabilities, type ProbeEnvironment } from '../backends/capabilities';
import { BYTES_PER_TEXEL } from '../backends/webgpu/atlas-allocator';
import { type TileContent, type TileStore, tileExtent, tileKey } from '../backends/cpu/composite-reference';
import { type PresentTarget, runGpuCompositeCached } from '../backends/webgpu/composite-cache';
import { type GpuBankFormat, type GpuCompositeRequest, MAX_BANKS } from '../backends/webgpu/composite-gpu';
import {
  CompositeSession,
  type DeviceProvider,
  type RenderOutcome,
  type SessionOptions,
} from '../backends/webgpu/composite-session';
import { WorkerTileStore } from './tile-store';
import { CanvasPresenter } from './canvas-presenter';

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
  /**
   * Byte budget of the worker's tile store. Defaults to 256 MiB. A budget in `initialize`
   * (protocol version 5) replaces it.
   */
  tileStoreBytes?: number;
  /** Canvas format for WebGPU presents. Defaults to `navigator.gpu.getPreferredCanvasFormat()`. */
  canvasFormat?: GPUTextureFormat;
};

export type RenderWorkerCoreOptions = {
  /** Most operations waiting or running at once; further executes get `queue-full`. */
  maxQueued?: number;
  /** Accepted IDs retained until this worker generation is disposed. */
  maxAcceptedOperations?: number;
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

/** A ceiling, allocated as used: banks as tiles need them, the output and readback per size. */
const DEFAULT_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_TILE_STORE_BYTES = 256 * 1024 * 1024;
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

/** A composite ready to run: its tiles resolved to arrays, and what its request carried. */
type CompositeJob = {
  req: CompositeRequest;
  gpuRequest: GpuCompositeRequest;
  counts: Pick<CompositeFrameStats, 'tilesWithContent' | 'tilesReferenced'>;
};

/** The GPU compositor's counts, when the runner's result carries them (the cached runner's does). */
function gpuCounts(result: unknown): CompositeFrameStats['gpu'] {
  const r = result as { status?: unknown; uploaded?: unknown; reused?: unknown; evicted?: unknown };
  if (r.status !== 'done' || typeof r.uploaded !== 'number' || typeof r.reused !== 'number') return null;
  return { uploaded: r.uploaded, reused: r.reused, evicted: typeof r.evicted === 'number' ? r.evicted : 0 };
}

/** Accepted IDs a worker generation retains unless its options say otherwise. */
const DEFAULT_MAX_ACCEPTED_OPERATIONS = 65_536;
/** Longest error message posted; some quote the request. */
const MAX_ERROR_MESSAGE_LENGTH = 512;

function sameGrid(a: CompositeGrid, b: CompositeGrid): boolean {
  return a.width === b.width && a.height === b.height && a.tileSize === b.tileSize;
}

/** Pixels whose buffer can be transferred without taking anything else along. */
function ownedBuffer(pixels: Float32Array): Float32Array {
  return pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength ? pixels : new Float32Array(pixels);
}

export function createRenderWorkerCore(post: PostResponse, options: RenderWorkerCoreOptions = {}) {
  const maxQueued = options.maxQueued ?? 8;
  const maxAcceptedOperations = options.maxAcceptedOperations ?? DEFAULT_MAX_ACCEPTED_OPERATIONS;
  if (!Number.isSafeInteger(maxAcceptedOperations) || maxAcceptedOperations < 1) {
    throw new Error('maxAcceptedOperations must be a positive safe integer');
  }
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

  const compositeQueue: CompositeJob[] = [];
  let compositeRunning: CompositeJob | null = null;
  let compositePumping = false;
  /** The last composite revision accepted; the next must be greater. */
  let lastRevision = Number.NEGATIVE_INFINITY;
  let session: { grid: CompositeGrid; session: CompositeSession } | null = null;
  let tileStore = new WorkerTileStore(compositeOptions.tileStoreBytes ?? DEFAULT_TILE_STORE_BYTES);
  /** The grid of the last composite read; the tile store belongs to it. */
  let storeGrid: CompositeGrid | null = null;
  /** The GPU compositor's counts for the latest run of the current render. */
  let lastGpuCounts: CompositeFrameStats['gpu'] = null;
  let presenter: CanvasPresenter | null = null;
  /** The newest revision presented; an older one never reaches the canvas after it. */
  let lastPresented = Number.NEGATIVE_INFINITY;
  const baseRunner = compositeOptions.runner ?? runGpuCompositeCached;
  const countingRunner: NonNullable<SessionOptions['runner']> = async (device, grid, request, runOptions) => {
    const result = await baseRunner(device, grid, request, runOptions);
    lastGpuCounts = gpuCounts(result);
    return result;
  };

  function error(id: MessageIdentity, operationId: string | null, code: WorkerErrorCode, message: string) {
    // Every refusal passes here. The parser bounds the identity; the operation ID is bounded here.
    const echoed = operationId !== null && operationId.length > MAX_ID_LENGTH ? null : operationId;
    post({ ...id, type: 'error', operationId: echoed, code, message: message.slice(0, MAX_ERROR_MESSAGE_LENGTH) }, []);
  }

  function canAcceptOperation(id: MessageIdentity, operationId: string): boolean {
    // Length first: an oversized ID is neither hashed nor sent back. This client's IDs are short.
    if (operationId.length > MAX_ID_LENGTH) {
      error(id, null, 'invalid-request', `operation ID exceeds ${MAX_ID_LENGTH} characters`);
      return false;
    }
    if (seenOperations.has(operationId)) {
      error(id, operationId, 'duplicate-operation', 'operation ID already used');
      return false;
    }
    if (seenOperations.size >= maxAcceptedOperations) {
      // The owner may restart the worker after settling live work and reacquiring inputs.
      error(id, operationId, 'operation-limit', 'worker generation operation limit reached');
      return false;
    }
    return true;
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
        runner: countingRunner,
      },
      () => {} // frames are taken from render()'s outcome, which also carries refusals
    );
    session = { grid, session: created };
    return created;
  }

  function postOutcome(job: CompositeJob, outcome: RenderOutcome, presented: boolean): void {
    const { req } = job;
    const id = identityOf(req);
    const { operationId, revision } = req;
    switch (outcome.status) {
      case 'published': {
        const { frame } = outcome;
        const pixels = req.output.pixels ? ownedBuffer(frame.pixels) : null;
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
            presented,
            stats: {
              ...job.counts,
              gpu: frame.path === 'gpu' ? lastGpuCounts : null,
              canvas: presenter?.stats ?? null,
              tileStore: { budgetBytes: tileStore.budgetBytes, ...tileStore.stats },
            },
          },
          pixels ? [pixels.buffer] : []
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
            unknownTiles: [],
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
        const job = compositeQueue.shift() as CompositeJob;
        const { req } = job;
        compositeRunning = job;
        lastGpuCounts = null;
        let unavailable = false;
        const present = req.output.present ? presentTargetFor(req, () => (unavailable = true)) : undefined;
        let outcome: RenderOutcome | { status: 'failed'; message: string };
        try {
          outcome = await sessionFor(req.grid).render(req.revision, job.gpuRequest, {
            readback: req.output.pixels,
            present,
          });
        } catch (e) {
          outcome = { status: 'failed', message: e instanceof Error ? e.message : String(e) };
        }
        let presented = outcome.status === 'published' && outcome.frame.presented;
        if (outcome.status === 'published' && outcome.frame.path === 'cpu' && req.output.present) {
          // A CPU frame's present point: synchronous from the decision to the put.
          if (presenter && mayPresent(req)) {
            if (presenter.present2d(outcome.frame.pixels, req.grid.width, req.grid.height)) {
              presented = true;
              lastPresented = req.revision;
            } else {
              unavailable = true;
            }
          }
        }
        compositeRunning = null;
        if (disposed) return;
        const stop = stopped.get(req.operationId);
        if (stop) {
          stopped.delete(req.operationId);
          if (!presented) {
            // Cancel wins: whatever the render produced is dropped, and nothing reached the canvas.
            if (stop.reply) post({ ...identityOf(req), type: 'cancelled', operationId: req.operationId }, []);
            continue;
          }
          // The cancel came after the present point: the canvas shows the frame, so say so.
          if (!stop.reply) continue;
        }
        if (outcome.status === 'failed') {
          error(identityOf(req), req.operationId, 'internal', outcome.message);
          continue;
        }
        if (outcome.status === 'published' && req.output.present && !presented) {
          if (req.revision < lastPresented) {
            // Guard only: composites run one at a time in revision order, so this does not happen.
            post(
              {
                ...identityOf(req),
                type: 'stale',
                operationId: req.operationId,
                revision: req.revision,
                newerRevision: lastPresented,
              },
              []
            );
          } else if (unavailable) {
            post(
              {
                ...identityOf(req),
                type: 'refused',
                operationId: req.operationId,
                revision: req.revision,
                reason: 'present-unavailable',
                tile: null,
                unknownTiles: [],
              },
              []
            );
          } else {
            error(identityOf(req), req.operationId, 'internal', 'the frame was rendered but not presented');
          }
          continue;
        }
        postOutcome(job, outcome, presented);
      }
    } finally {
      compositePumping = false;
    }
  }

  /** Whether `req` may still reach the canvas. Checked at the present point. */
  function mayPresent(req: CompositeRequest): boolean {
    return !disposed && !stopped.has(req.operationId) && req.revision >= lastPresented;
  }

  /** The compositor's present target for one composite (see `PresentTarget`). */
  function presentTargetFor(req: CompositeRequest, onUnavailable: () => void): PresentTarget | undefined {
    const canvas = presenter;
    if (!canvas) return undefined;
    return {
      format: canvas.format,
      acquire(device, width, height) {
        if (!mayPresent(req)) return null;
        const texture = canvas.gpuTexture(device, width, height);
        if (!texture) {
          onUnavailable();
          return null;
        }
        lastPresented = req.revision;
        return texture;
      },
    };
  }

  function identityOf(m: MessageIdentity): MessageIdentity {
    return { sessionId: m.sessionId, documentId: m.documentId, generation: m.generation };
  }

  /** Operations waiting or running, not counting composites still waiting (a new one supersedes them). */
  function inFlight(): number {
    return queue.length + (running ? 1 : 0) + (compositeRunning ? 1 : 0);
  }

  /**
   * Resolves a composite's tiles to arrays and stores its uploads (see the file comment for the
   * order). Runs for every composite read, before any check that could refuse it.
   */
  function resolveComposite(req: CompositeRequest): {
    job: CompositeJob;
    unknown: UnknownTile[];
    misfit: string | null;
  } {
    if (storeGrid && !sameGrid(storeGrid, req.grid)) tileStore.clear();
    storeGrid = req.grid;
    const lists = req.spec.mode === 'translate' ? [req.spec.tiles] : req.spec.layers.map((l) => l.tiles);
    const uploads = new Map<TileId, UploadTile>();
    for (const tiles of lists) {
      for (const t of tiles) if ('content' in t && 'tileId' in t) uploads.set(t.tileId, t);
    }
    const unknown = new Map<TileId, UnknownTile>();
    let misfit: string | null = null;
    let tilesWithContent = 0;
    let tilesReferenced = 0;
    const stores = lists.map((tiles: readonly CompositeTile[]): TileStore => {
      const byKey = new Map<string, TileContent>();
      for (const t of tiles) {
        if ('content' in t) {
          tilesWithContent++;
          byKey.set(tileKey(t.tx, t.ty), t.content);
          continue;
        }
        tilesReferenced++;
        // The parser guarantees one version per id in a request.
        const array = uploads.get(t.tileId)?.content ?? tileStore.get(t.tileId, t.tileVersion);
        if (!array) {
          if (!unknown.has(t.tileId)) unknown.set(t.tileId, { ...t });
          continue;
        }
        const { w, h } = tileExtent(req.grid, t.tx, t.ty);
        if (array.length !== w * h * 4) misfit ??= `tile id ${t.tileId} does not fit tile ${t.tx},${t.ty}`;
        byKey.set(tileKey(t.tx, t.ty), array);
      }
      // A tile the list does not name is nonresident.
      return (tx, ty) => byKey.get(tileKey(tx, ty)) ?? 'nonresident';
    });
    for (const u of uploads.values()) tileStore.put(u.tileId, u.tileVersion, u.content);
    const spec = req.spec;
    const gpuRequest: GpuCompositeRequest =
      spec.mode === 'translate'
        ? { mode: 'translate', source: stores[0], dx: spec.dx, dy: spec.dy }
        : { mode: 'normal', layers: spec.layers.map((l, i) => ({ store: stores[i], opacity: l.opacity })) };
    return {
      job: { req, gpuRequest, counts: { tilesWithContent, tilesReferenced } },
      unknown: [...unknown.values()],
      misfit,
    };
  }

  function acceptComposite(id: MessageIdentity, req: CompositeRequest): void {
    // Read before the ID is judged: the client counts an upload as held as soon as it posts it.
    const { job, unknown, misfit } = resolveComposite(req);
    if (!canAcceptOperation(id, req.operationId)) return;
    if (req.revision <= lastRevision) {
      error(id, req.operationId, 'revision-order', `revision must be greater than ${lastRevision}`);
      return;
    }
    if (misfit) {
      error(id, req.operationId, 'invalid-request', misfit);
      return;
    }
    if (req.output.present && !presenter) {
      error(id, req.operationId, 'invalid-request', 'present asked for, but no canvas is attached');
      return;
    }
    if (unknown.length > 0) {
      // Instead of `accepted`: nothing is rendered, and the revision stays available.
      post(
        {
          ...id,
          type: 'refused',
          operationId: req.operationId,
          revision: req.revision,
          reason: 'unknown-tile',
          tile: null,
          unknownTiles: unknown,
        },
        []
      );
      return;
    }
    if (inFlight() >= maxQueued) {
      error(id, req.operationId, 'queue-full', `at most ${maxQueued} operations at once`);
      return;
    }
    for (const older of compositeQueue.splice(0)) {
      post(
        {
          ...id,
          type: 'stale',
          operationId: older.req.operationId,
          revision: older.req.revision,
          newerRevision: req.revision,
        },
        []
      );
    }
    seenOperations.add(req.operationId);
    lastRevision = req.revision;
    post({ ...id, type: 'accepted', operationId: req.operationId }, []);
    compositeQueue.push(job);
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
      if (req.tileStoreBytes !== undefined) tileStore = new WorkerTileStore(req.tileStoreBytes);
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
        if (!canAcceptOperation(id, req.operationId)) return;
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
        const compositeIndex = compositeQueue.findIndex((q) => q.req.operationId === req.operationId);
        if (index >= 0 || compositeIndex >= 0) {
          if (index >= 0) queue.splice(index, 1);
          else compositeQueue.splice(compositeIndex, 1);
          if (reply) post({ ...id, type: 'cancelled', operationId: req.operationId }, []);
        } else if (running?.operationId === req.operationId || compositeRunning?.req.operationId === req.operationId) {
          stopped.set(req.operationId, { reply });
        }
        // Unknown or already finished: nothing to stop. The client drops any late reply.
        return;
      }
      case 'attach-canvas': {
        if (presenter) {
          error(id, req.requestId, 'invalid-request', 'a canvas is already attached');
          return;
        }
        const gpu = (globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu;
        presenter = new CanvasPresenter(
          req.canvas,
          compositeOptions.canvasFormat ?? gpu?.getPreferredCanvasFormat() ?? 'rgba8unorm'
        );
        post({ ...id, type: 'canvas-attached', requestId: req.requestId }, []);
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
        tileStore.clear();
        presenter?.dispose();
        presenter = null;
        post({ ...id, type: 'disposed' }, []);
        return;
      }
    }
  }

  /** For tests and diagnostics: what the tile store holds now. */
  const tileStoreStats = () => tileStore.stats;

  return { handle, tileStoreStats };
}
