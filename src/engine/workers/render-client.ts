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
 * A request that cannot be sent leaves nothing behind (PEWORK-1483 for `execute`): a malformed
 * one throws `WorkerProtocolError` before anything is copied or recorded, since the worker's
 * answer to it names no operation and would leave it pending for good; and if `postMessage`
 * itself throws, the pending entry and its queued bytes are released and the error is rethrown.
 *
 * Composites (PEWORK-88 slice 4) end as exactly one of: a frame, `stale` (a newer revision
 * superseded it), `refused` (never a frame), `cancelled`, an error, `restarted` or `failed`. A
 * frame is used only if it answers the requested revision at the requested size with finite
 * samples. Cancel wins: once a cancellation is sent, the composite ends as `cancelled` even if its
 * frame was already on its way.
 *
 * Tile identity (PEWORK-88 slice 6). A caller tile may carry a `tileId` and `tileVersion`; it
 * still always carries its content, and `tileId@tileVersion` must name immutable content (new
 * content, new version). The client decides what goes on the wire:
 *  - It remembers, per tile id, the latest version it posted with content to the current worker.
 *    The worker keeps exactly that version (a later upload replaces an earlier one), so a tile
 *    whose version matches is sent as a reference, and any other version is sent with content.
 *    The record is cleared when the worker is replaced and when the grid changes, because the
 *    worker clears its tile store then. It is a record of what was posted, not of what is
 *    resident: the worker may have evicted a tile since.
 *  - An eviction surfaces as an `unknown-tile` refusal, sent instead of `accepted`. The client
 *    forgets the named tiles and resends the composite ONCE, with content for them, under a new
 *    operation ID and the SAME revision: the refused composite was never accepted, so the
 *    worker did not consume its revision. If the caller has sent a newer revision since, the
 *    resend would break revision order, so the composite ends as `stale` instead. A second
 *    `unknown-tile` ends it as `refused`. `cancel()` with the caller's operation ID reaches the
 *    resend.
 *  - To resend, the client keeps references to the caller's tile arrays (never copies) until the
 *    composite ends.
 *  - Validation (slice 8): the client checks every sample it posts, and only those. Content it
 *    sends as a reference is checked for shape (a Float32Array of the tile's size) but its samples
 *    are not scanned: they do not cross the boundary, and the worker renders the upload it
 *    validated. So the copy-on-write rule is the caller's to keep: if it changes the content of a
 *    `tileId@tileVersion` after uploading it, references go on rendering the old upload, and the
 *    change is not detected. It never was in effect: before this, the client scanned the new
 *    content, and the worker still rendered the old. If such content has to be uploaded later (a
 *    resend after `unknown-tile` forgets what the worker held), it is scanned then, before
 *    anything is posted; a resend that fails the scan ends as `error` `invalid-request`.
 *
 * Presenting (PEWORK-88 slice 7). `attachCanvas()` transfers an OffscreenCanvas (from
 * `transferControlToOffscreen()`) to the current worker; the page keeps the placeholder canvas.
 * A composite whose `output.present` is set is drawn to it by the worker, with no readback;
 * `output.pixels: false` also skips sending pixels back. Rules:
 *  - A present composite needs a canvas attached to the current worker, or `composite()` throws
 *    before sending. A restart loses the canvas (it lives in the old worker): attach a new one.
 *  - Cancel wins until the worker's present point. If the worker had already presented the
 *    frame when the cancel arrived, the canvas shows it, so the composite ends as a frame with
 *    `presented: true` and `afterCancel: true`, and its pixels withheld (null): cancel still
 *    wins for pixels. Otherwise it ends `cancelled` and nothing reached the canvas.
 *  - A frame's `presented` must match what was asked, and its pixels must be present exactly
 *    when asked for; anything else is `bad-result`.
 *
 * Bounds (PEWORK-1413). The client refuses a request before it copies, transfers or records
 * anything, as an `error` outcome:
 *  - `over-budget`: its tile content alone exceeds `maxQueuedBytes`;
 *  - `queue-full`: `maxPending` operations are pending, or its content plus theirs would exceed
 *    `maxQueuedBytes`. It can be sent again once some have ended.
 * A resend is held to the byte budget too.
 *
 * Renewal. A worker that answered `operation-limit` accepts nothing more, so the client refuses
 * later requests itself with that code; operations already pending still end normally. The owner
 * renews, never the client: `renew()` replaces the worker only while nothing is pending and no
 * canvas is held. With a canvas, the owner calls `restart()` and attaches a new one.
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
  parseOperation,
  parseWorkerRequest,
  parseWorkerResponse,
  type TileId,
  type TileOperation,
  type TilePayload,
  type AnonymousTile,
  type CompositeFrameStats,
  type CompositeOutput,
  type UnknownTile,
  type UploadTile,
  WorkerProtocolError,
  assertPremultipliedSamples,
  assertTilePayload,
  requireId,
  requireTileStoreBytes,
  sameIdentity,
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
  | { status: 'error'; code: WorkerErrorCode | 'bad-result' | 'over-budget'; message: string }
  /** The worker was replaced or disposed before answering; resubmit from the canonical store. */
  | { status: 'restarted' }
  /** The operation could not complete because of a worker or transport failure. Restart a failed client before retrying. */
  | { status: 'failed'; message: string };

export type ExecuteOutcome = { status: 'done'; output: TilePayload } | CommonOutcome;

export type CompositeFrame = {
  revision: number;
  path: 'gpu' | 'cpu';
  /** The GPU device generation that produced it; 0 for CPU frames. */
  deviceGeneration: number;
  width: number;
  height: number;
  /** Null when only a present was asked for, or when `afterCancel`. */
  pixels: Float32Array | null;
  /** True when the worker presented the frame to its canvas. */
  presented: boolean;
  /** True when `cancel()` was called after the worker had presented the frame (see the file comment). */
  afterCancel: boolean;
  /** What the worker reported moving for this frame. */
  stats: CompositeFrameStats;
  /** True when the frame answers the client's resend after an `unknown-tile` refusal. */
  resent: boolean;
};

export type CompositeOutcome =
  | { status: 'frame'; frame: CompositeFrame }
  /** Never published: `newerRevision` superseded it. */
  | { status: 'stale'; revision: number; newerRevision: number }
  | {
      status: 'refused';
      reason: CompositeRefusalReason;
      tile: { tx: number; ty: number } | null;
      /** Non-empty only for `unknown-tile` (after the one resend also failed). */
      unknownTiles: UnknownTile[];
    }
  | CommonOutcome;

/** A caller tile: always with content. With a `tileId`, the client may send it as a reference. */
export type CompositeInputTile = AnonymousTile | UploadTile;

export type CompositeInputSpec =
  | { mode: 'normal'; layers: { opacity: number; tiles: CompositeInputTile[] }[] }
  | { mode: 'translate'; dx: number; dy: number; tiles: CompositeInputTile[] };

export type CompositeInput = {
  revision: number;
  grid: CompositeGrid;
  spec: CompositeInputSpec;
  /** Defaults to pixels only: `{ pixels: true, present: false }`. */
  output?: CompositeOutput;
};

/** Most tile ids the client remembers as sent; forgetting one only costs a resend of its content. */
export const MAX_TRACKED_TILE_IDS = 262_144;

/** Operations pending at once unless the options say otherwise. */
export const DEFAULT_MAX_PENDING_OPERATIONS = 64;
/** Tile content bytes pending at once unless the options say otherwise. */
export const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024 * 1024;

type Refusal = Extract<CommonOutcome, { status: 'error' }>;

const EXHAUSTED: Refusal = {
  status: 'error',
  code: 'operation-limit',
  message: 'worker generation operation limit reached; renew the client',
};

export type ProgressListener = (completedRows: number, totalRows: number) => void;

export type ClientState = 'idle' | 'starting' | 'ready' | 'failed' | 'disposed';

type PendingBase = {
  operationId: string;
  generation: number;
  width: number;
  height: number;
  accepted: boolean;
  cancelRequested: boolean;
  /** Tile content bytes this operation was posted with. */
  bytes: number;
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
  /** The operation ID the caller was given; differs from `operationId` after a resend. */
  callerOperationId: string;
  grid: CompositeGrid;
  /**
   * The validated request with every tile id's content on its first use and references after,
   * holding the caller's arrays. Kept for a resend.
   */
  full: CompositeSpec;
  /** Ids whose content in `full` was not scanned, because it was to go as a reference. */
  unscanned: Set<TileId>;
  output: CompositeOutput;
  resent: boolean;
  resolve: (outcome: CompositeOutcome) => void;
};

type Pending = ExecutePending | CompositePending;

export type RenderClientOptions = {
  sessionId: string;
  documentId: string;
  createWorker?: () => WorkerLike;
  /** Milliseconds to wait for `ready` before the start counts as failed. */
  startTimeoutMs?: number;
  /** Most tile ids remembered as sent, least recently used forgotten first. Defaults to `MAX_TRACKED_TILE_IDS`. */
  maxTrackedTileIds?: number;
  /**
   * Byte budget of each worker's tile store, sent with `initialize`; from `MIN_TILE_STORE_BYTES`
   * to `MAX_TILE_STORE_BYTES`. Defaults to the worker's (256 MiB). The constructor throws
   * `WorkerProtocolError` for a value out of range.
   */
  tileStoreBytes?: number;
  /** Most operations pending at once. Defaults to `DEFAULT_MAX_PENDING_OPERATIONS`. */
  maxPending?: number;
  /** Most tile content bytes pending at once, however many operations. Defaults to `DEFAULT_MAX_QUEUED_BYTES`. */
  maxQueuedBytes?: number;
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
  private readonly maxTrackedTileIds: number;
  private readonly tileStoreBytes: number | undefined;
  private readonly maxPending: number;
  private readonly maxQueuedBytes: number;
  /** True once the current worker answered `operation-limit`. */
  private exhausted = false;
  private worker: WorkerLike | null = null;
  private generation = 0;
  private state: ClientState = 'idle';
  private readonly pending = new Map<string, Pending>();
  private readonly probes = new Map<string, (report: CapabilityReport | null) => void>();
  private readonly attaches = new Map<string, (attached: boolean) => void>();
  /** True once a canvas was posted to the current worker. */
  private canvasPosted = false;
  private nextId = 1;
  private dropped = { invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0 };
  /**
   * Per tile id, the latest version posted with content to the current worker, least recently
   * sent (as content or reference) first.
   */
  private readonly sentTiles = new Map<TileId, number>();
  private sentGrid: CompositeGrid | null = null;
  /** The highest composite revision posted to the current worker. */
  private lastSentRevision = Number.NEGATIVE_INFINITY;
  private tileTraffic = { uploads: 0, references: 0, resends: 0 };
  private startWaiter: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(options: RenderClientOptions) {
    // Refused here: a worker that rejects `initialize` has no identity to answer as, so the start would only time out.
    this.sessionId = requireId(options.sessionId, 'sessionId');
    this.documentId = requireId(options.documentId, 'documentId');
    this.createWorker = options.createWorker ?? defaultCreateWorker;
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000;
    this.maxTrackedTileIds = options.maxTrackedTileIds ?? MAX_TRACKED_TILE_IDS;
    this.tileStoreBytes =
      options.tileStoreBytes === undefined ? undefined : requireTileStoreBytes(options.tileStoreBytes);
    this.maxPending = requireBound(options.maxPending ?? DEFAULT_MAX_PENDING_OPERATIONS, 'maxPending');
    this.maxQueuedBytes = requireBound(options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES, 'maxQueuedBytes');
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

  /** Identified tiles posted with content, posted as references, and resends after `unknown-tile`. */
  tileStats() {
    return { ...this.tileTraffic, trackedIds: this.sentTiles.size };
  }

  /** True once the current worker reached its operation limit: it accepts nothing more. */
  isExhausted(): boolean {
    return this.exhausted;
  }

  /**
   * Replaces an exhausted worker if that loses nothing: no operation pending and no canvas held.
   * Otherwise resolves false and does nothing.
   */
  renew(): Promise<boolean> {
    if (!this.exhausted || this.pending.size > 0 || this.canvasPosted) return Promise.resolve(false);
    return this.restart();
  }

  /**
   * Why a request carrying `bytes` of tile content may not be posted now, or null. `resending`
   * is a pending operation whose earlier post the worker refused, so it is not counted again.
   */
  private refusal(bytes: number, resending?: Pending): Refusal | null {
    if (bytes > this.maxQueuedBytes) {
      const message = `request carries ${bytes} bytes of tile content; at most ${this.maxQueuedBytes} may be queued`;
      return { status: 'error', code: 'over-budget', message };
    }
    if (!resending && this.pending.size >= this.maxPending) {
      return { status: 'error', code: 'queue-full', message: `at most ${this.maxPending} operations may be pending` };
    }
    let queued = bytes;
    for (const p of this.pending.values()) if (p !== resending) queued += p.bytes;
    if (queued > this.maxQueuedBytes) {
      return { status: 'error', code: 'queue-full', message: `at most ${this.maxQueuedBytes} bytes may be queued` };
    }
    return null;
  }

  /** The content bytes `postComposite` would copy and transfer for `p` now. */
  private wireBytes(p: CompositePending): number {
    const gridChanged = !this.sentGrid || !sameGrid(this.sentGrid, p.grid);
    let bytes = 0;
    for (const t of contentTiles(p.full)) {
      if ('tileId' in t && !gridChanged && this.sentTiles.get(t.tileId) === t.tileVersion) continue;
      bytes += t.content.length * Float32Array.BYTES_PER_ELEMENT;
    }
    return bytes;
  }

  private identity(): MessageIdentity {
    return { sessionId: this.sessionId, documentId: this.documentId, generation: this.generation };
  }

  /** Starts a worker for a new generation. Resolves true once it answers `ready`. */
  start(): Promise<boolean> {
    if (this.state === 'disposed') return Promise.resolve(false);
    this.teardown('restarted');
    this.generation += 1;
    // A new worker holds no tiles and has accepted no revision.
    this.sentTiles.clear();
    this.sentGrid = null;
    this.lastSentRevision = Number.NEGATIVE_INFINITY;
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
      const budget = this.tileStoreBytes === undefined ? {} : { tileStoreBytes: this.tileStoreBytes };
      worker.postMessage(
        { ...this.identity(), type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION, ...budget },
        []
      );
    });
  }

  /** Replaces the worker. Pending operations end as `restarted`; none of their replies are used. */
  restart(): Promise<boolean> {
    return this.start();
  }

  /**
   * Runs one operation on a copy of `tile` in the worker. Throws `WorkerProtocolError` for a
   * malformed tile or operation, before anything is sent. Only the fields the protocol knows are
   * sent.
   */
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
    if (this.exhausted) return { operationId, done: Promise.resolve({ ...EXHAUSTED }) };
    assertTilePayload(tile);
    // The caller's object is not used again: what was validated is what is sent.
    const parsed = parseOperation(operation);
    const refused = this.refusal(tile.pixels.byteLength);
    if (refused) return { operationId, done: Promise.resolve(refused) };
    const copy = new Float32Array(tile.pixels);
    const algorithmVersion = ALGORITHM_VERSIONS[parsed.kind];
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
        bytes: copy.byteLength,
        onProgress,
        resolve,
      });
    });
    try {
      this.worker.postMessage(
        {
          ...this.identity(),
          type: 'execute',
          operationId,
          algorithmVersion,
          operation: parsed,
          input: { width: tile.width, height: tile.height, pixels: copy },
        },
        [copy.buffer]
      );
    } catch (e) {
      // Nothing could ever settle this entry. The queued bytes are summed from pending entries, so they go with it.
      this.pending.delete(operationId);
      throw e;
    }
    return { operationId, done };
  }

  /**
   * Composites one document revision in the worker. Revisions must strictly increase per worker.
   * Tile content the worker may not hold is copied and the copies are transferred; the caller's
   * arrays stay attached. Throws `WorkerProtocolError` for a malformed request, before anything
   * is sent. Content sent as a reference is checked for shape, not samples (see the file comment).
   */
  composite(input: CompositeInput): { operationId: string; done: Promise<CompositeOutcome> } {
    const operationId = `op-${this.generation}-${this.nextId++}`;
    if (this.state !== 'ready' || !this.worker) {
      return { operationId, done: Promise.resolve({ status: 'failed', message: `client is ${this.state}` }) };
    }
    if (this.exhausted) return { operationId, done: Promise.resolve({ ...EXHAUSTED }) };
    // Validates the caller's request, so a malformed one throws here and sends nothing. Samples
    // are scanned only for content that will be posted (see the file comment).
    const unscanned = new Set<TileId>();
    const parsed = parseWorkerRequest(
      {
        ...this.identity(),
        type: 'composite',
        operationId,
        revision: input.revision,
        grid: input.grid,
        spec: firstUseContent(input.spec, input.grid),
        output: input.output ?? { pixels: true, present: false },
      },
      {
        // Called only once the grid has been validated. Mirrors the choice `postComposite` makes.
        notSent: (tileId, tileVersion) => {
          const reference =
            this.sentGrid !== null && sameGrid(this.sentGrid, input.grid) && this.sentTiles.get(tileId) === tileVersion;
          if (reference) unscanned.add(tileId);
          return reference;
        },
      }
    ) as CompositeRequest;
    if (parsed.output.present && !this.canvasPosted) {
      throw new WorkerProtocolError('present asked for, but no canvas is attached to this worker');
    }
    let resolve!: (outcome: CompositeOutcome) => void;
    const done = new Promise<CompositeOutcome>((r) => {
      resolve = r;
    });
    const p: CompositePending = {
      kind: 'composite',
      operationId,
      callerOperationId: operationId,
      generation: this.generation,
      revision: parsed.revision,
      grid: parsed.grid,
      full: parsed.spec,
      unscanned,
      output: parsed.output,
      resent: false,
      width: parsed.grid.width,
      height: parsed.grid.height,
      accepted: false,
      cancelRequested: false,
      bytes: 0,
      resolve,
    };
    p.bytes = this.wireBytes(p);
    const refused = this.refusal(p.bytes);
    if (refused) return { operationId, done: Promise.resolve(refused) };
    this.pending.set(operationId, p);
    try {
      const sendFailure = this.postComposite(p);
      if (sendFailure) throw sendFailure.error;
    } catch (e) {
      this.pending.delete(operationId);
      throw e;
    }
    return { operationId, done };
  }

  /**
   * Posts a pending composite, choosing per identified tile between a reference and its content.
   * Throws, before posting or recording anything, if content it must now upload was not scanned
   * and breaks the colour policy.
   */
  private postComposite(p: CompositePending): { error: unknown } | undefined {
    const gridChanged = !this.sentGrid || !sameGrid(this.sentGrid, p.grid);
    if (p.unscanned.size > 0) {
      for (const t of contentTiles(p.full)) {
        if (!('tileId' in t) || !p.unscanned.has(t.tileId)) continue;
        if (gridChanged || this.sentTiles.get(t.tileId) !== t.tileVersion) {
          assertPremultipliedSamples(t.content, `tile id ${t.tileId}`);
          p.unscanned.delete(t.tileId);
        }
      }
    }
    const transfer: ArrayBuffer[] = [];
    const uploaded = new Map<TileId, number>();
    const referenced = new Map<TileId, number>();
    let uploads = 0;
    let references = 0;
    const wire = (tiles: readonly CompositeTile[]): CompositeTile[] =>
      tiles.map((t): CompositeTile => {
        if (!('content' in t)) return t;
        if (typeof t.content === 'string') return { tx: t.tx, ty: t.ty, content: t.content };
        if ('tileId' in t) {
          const { tx, ty, tileId, tileVersion } = t;
          if (!gridChanged && this.sentTiles.get(tileId) === tileVersion) {
            // Keep the most recent use, without changing confirmed state before sending.
            referenced.delete(tileId);
            referenced.set(tileId, tileVersion);
            references++;
            return { tx, ty, tileId, tileVersion };
          }
          uploaded.set(tileId, tileVersion);
          uploads++;
          const copy = new Float32Array(t.content);
          transfer.push(copy.buffer);
          return { tx, ty, content: copy, tileId, tileVersion };
        }
        const copy = new Float32Array(t.content);
        transfer.push(copy.buffer);
        return { tx: t.tx, ty: t.ty, content: copy };
      });
    const spec: CompositeSpec =
      p.full.mode === 'translate'
        ? { ...p.full, tiles: wire(p.full.tiles) }
        : { mode: 'normal', layers: p.full.layers.map((l) => ({ opacity: l.opacity, tiles: wire(l.tiles) })) };
    const worker = this.worker;
    if (!worker) return { error: new Error('render worker is unavailable') };
    try {
      worker.postMessage(
        {
          ...this.identity(),
          type: 'composite',
          operationId: p.operationId,
          revision: p.revision,
          grid: p.grid,
          spec,
          output: p.output,
        },
        transfer
      );
    } catch (error) {
      return { error };
    }

    // Only successful sends establish what the worker can see. A grid change clears its old tile store.
    if (gridChanged) {
      this.sentTiles.clear();
      this.sentGrid = p.grid;
    }
    for (const [tileId, tileVersion] of referenced) {
      this.sentTiles.delete(tileId);
      this.sentTiles.set(tileId, tileVersion);
    }
    for (const [tileId, tileVersion] of uploaded) {
      this.sentTiles.delete(tileId);
      this.sentTiles.set(tileId, tileVersion);
      if (this.sentTiles.size > this.maxTrackedTileIds) {
        this.sentTiles.delete(this.sentTiles.keys().next().value as TileId);
      }
    }
    this.tileTraffic.uploads += uploads;
    this.tileTraffic.references += references;
    this.lastSentRevision = Math.max(this.lastSentRevision, p.revision);
  }

  /** Answers an `unknown-tile` refusal: one resend with content for the named tiles, else an ending. */
  private resendComposite(p: CompositePending, msg: RefusedResponse): void {
    if (p.cancelRequested) {
      this.settle(p, { status: 'cancelled' });
      return;
    }
    if (p.resent) {
      this.settle(p, { status: 'refused', reason: msg.reason, tile: msg.tile, unknownTiles: msg.unknownTiles });
      return;
    }
    if (this.lastSentRevision > p.revision) {
      // A newer revision was posted after this one; resending this one would break revision order.
      this.settle(p, { status: 'stale', revision: p.revision, newerRevision: this.lastSentRevision });
      return;
    }
    for (const u of msg.unknownTiles) {
      if (this.sentTiles.get(u.tileId) === u.tileVersion) this.sentTiles.delete(u.tileId);
    }
    const bytes = this.wireBytes(p);
    const refused = this.refusal(bytes, p);
    if (refused) {
      this.settle(p, refused);
      return;
    }
    p.bytes = bytes;
    this.pending.delete(p.operationId);
    p.operationId = `op-${this.generation}-${this.nextId++}`;
    p.resent = true;
    this.pending.set(p.operationId, p);
    try {
      const sendFailure = this.postComposite(p);
      if (sendFailure) {
        // This refusal already ended the old worker request. Only this resend is affected.
        const { error } = sendFailure;
        this.settle(p, {
          status: 'failed',
          message: error instanceof Error ? error.message : 'could not send composite retry',
        });
        return;
      }
      // Count only resends accepted by postMessage.
      this.tileTraffic.resends++;
    } catch (e) {
      // Content first scanned now (it went as a reference before) breaks the colour policy.
      this.settle(p, { status: 'error', code: 'invalid-request', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Asks the worker to stop. The operation ends as `cancelled` even if a result was already on
   * its way: once cancelled, its output is never published.
   */
  cancel(operationId: string): void {
    const p =
      this.pending.get(operationId) ??
      [...this.pending.values()].find((q) => q.kind === 'composite' && q.callerOperationId === operationId);
    if (!p || !this.worker) return;
    this.worker.postMessage({ ...this.identity(), type: 'cancel', operationId: p.operationId }, []);
    // Worker replies arrive asynchronously. A thrown send leaves the cancellation state unchanged.
    p.cancelRequested = true;
  }

  /**
   * Transfers `canvas` to the current worker for presents. Resolves true once the worker holds
   * it, false if the client is not ready (the canvas stays with the caller) or the worker refused
   * it. Throws if a canvas was already posted to this worker.
   */
  attachCanvas(canvas: OffscreenCanvas): Promise<boolean> {
    if (this.state !== 'ready' || !this.worker) return Promise.resolve(false);
    if (this.canvasPosted) throw new WorkerProtocolError('a canvas is already attached to this worker');
    const requestId = `canvas-${this.generation}-${this.nextId++}`;
    this.canvasPosted = true;
    return new Promise((resolve) => {
      this.attaches.set(requestId, resolve);
      this.worker?.postMessage({ ...this.identity(), type: 'attach-canvas', requestId, canvas }, [canvas]);
    });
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
    for (const resolve of this.attaches.values()) resolve(false);
    this.attaches.clear();
    // The canvas lived in the worker that just ended.
    this.canvasPosted = false;
    this.exhausted = false;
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
    if (!sameIdentity(msg, current)) {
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
      case 'canvas-attached': {
        const resolve = this.attaches.get(msg.requestId);
        if (!resolve) {
          this.dropped.unknownOperation++;
          return;
        }
        this.attaches.delete(msg.requestId);
        resolve(true);
        return;
      }
      case 'disposed':
        return;
      case 'error': {
        if (msg.operationId === null) {
          if (this.state === 'starting') this.fail(generation, `${msg.code}: ${msg.message}`);
          return;
        }
        const attach = this.attaches.get(msg.operationId);
        if (attach) {
          // The worker refused the canvas; it is gone either way (transferred).
          this.attaches.delete(msg.operationId);
          attach(false);
          return;
        }
        break;
      }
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
        if (msg.code === 'operation-limit') this.exhausted = true;
        this.settle(p, { status: 'error', code: msg.code, message: msg.message });
        return;
      case 'refused':
        // `unknown-tile` replaces `accepted`; the other refusals follow it.
        if (msg.reason === 'unknown-tile') {
          if (p.kind !== 'composite' || p.accepted || msg.revision !== p.revision) {
            this.dropped.outOfOrder++;
            return;
          }
          this.resendComposite(p, msg);
          return;
        }
        if (p.kind !== 'composite' || !p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        this.receiveComposite(p, msg);
        return;
      case 'frame':
      case 'stale':
        if (p.kind !== 'composite' || !p.accepted) {
          this.dropped.outOfOrder++;
          return;
        }
        this.receiveComposite(p, msg);
        return;
    }
  }

  private receiveComposite(p: CompositePending, msg: FrameResponse | StaleResponse | RefusedResponse): void {
    // A presented frame is on the canvas whatever the caller asked since; anything else, cancel wins.
    const presentedFrame = msg.type === 'frame' && msg.presented;
    if (p.cancelRequested && !presentedFrame) {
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
        this.settle(p, { status: 'refused', reason: msg.reason, tile: msg.tile, unknownTiles: msg.unknownTiles });
        return;
      case 'frame': {
        if (msg.width !== p.width || msg.height !== p.height) {
          this.settle(p, { status: 'error', code: 'bad-result', message: 'frame does not match the requested grid' });
          return;
        }
        if ((msg.pixels !== null) !== p.output.pixels || msg.presented !== p.output.present) {
          this.settle(p, { status: 'error', code: 'bad-result', message: 'frame does not match the requested output' });
          return;
        }
        const { pixels } = msg;
        if (pixels) {
          for (let i = 0; i < pixels.length; i++) {
            if (!Number.isFinite(pixels[i])) {
              this.settle(p, { status: 'error', code: 'bad-result', message: 'frame has a non-finite sample' });
              return;
            }
          }
        }
        const { revision, path, deviceGeneration, width, height, stats, presented } = msg;
        const afterCancel = p.cancelRequested;
        this.settle(p, {
          status: 'frame',
          frame: {
            revision,
            path,
            deviceGeneration,
            width,
            height,
            pixels: afterCancel ? null : pixels,
            presented,
            afterCancel,
            stats,
            resent: p.resent,
          },
        });
        return;
      }
    }
  }
}

/** A positive safe integer: anything else would silently switch the bound off or refuse everything. */
function requireBound(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkerProtocolError(`${name} must be a positive safe integer`);
  }
  return value;
}

function sameGrid(a: CompositeGrid, b: CompositeGrid): boolean {
  return a.width === b.width && a.height === b.height && a.tileSize === b.tileSize;
}

/** The tiles of a validated spec that carry a Float32Array. */
function contentTiles(spec: CompositeSpec): (AnonymousTile | UploadTile)[] {
  const lists = spec.mode === 'translate' ? [spec.tiles] : spec.layers.map((l) => l.tiles);
  return lists.flat().filter((t): t is AnonymousTile | UploadTile => 'content' in t && typeof t.content !== 'string');
}

/**
 * The caller's spec in wire form, before deciding what the worker already holds: the first use
 * of each tile id carries its content, later uses in the request are references. Every use of
 * one id must give the same version and the same array, at a tile of the same size. Content-less
 * caller tiles are refused: the client must be able to resend any tile.
 */
function firstUseContent(spec: CompositeInputSpec, grid: CompositeGrid): unknown {
  const firstUse = new Map<TileId, { version: number; content: unknown; samples: number }>();
  const convert = (tiles: unknown): unknown => {
    if (!Array.isArray(tiles)) return tiles;
    return tiles.map((t: unknown) => {
      if (typeof t !== 'object' || t === null) return t;
      const tile = t as Partial<UploadTile> & { content?: unknown };
      if (tile.tileId === undefined && tile.tileVersion === undefined) return t;
      if (tile.content === undefined) {
        throw new WorkerProtocolError('composite input tiles carry their content; the client chooses references');
      }
      const { tx, ty, tileId, tileVersion, content } = tile;
      const samples =
        typeof tx === 'number' && typeof ty === 'number'
          ? Math.min(grid.tileSize, grid.width - tx * grid.tileSize) *
            Math.min(grid.tileSize, grid.height - ty * grid.tileSize) *
            4
          : Number.NaN;
      const first = firstUse.get(tileId as TileId);
      if (!first) {
        firstUse.set(tileId as TileId, { version: tileVersion as number, content, samples });
        return t;
      }
      // A different version is reported by the parser, which sees both on the wire.
      if (first.version === tileVersion && (first.content !== content || first.samples !== samples)) {
        throw new WorkerProtocolError(`tile id ${String(tileId)} is given different content in one request`);
      }
      return { tx, ty, tileId, tileVersion };
    });
  };
  if (typeof spec !== 'object' || spec === null) return spec;
  if (spec.mode === 'translate') return { ...spec, tiles: convert(spec.tiles) };
  if (spec.mode === 'normal' && Array.isArray(spec.layers)) {
    return {
      ...spec,
      layers: spec.layers.map((l: unknown) =>
        typeof l === 'object' && l !== null ? { ...l, tiles: convert((l as { tiles?: unknown }).tiles) } : l
      ),
    };
  }
  return spec;
}
