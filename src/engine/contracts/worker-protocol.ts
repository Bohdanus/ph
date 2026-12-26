/**
 * Render-worker message contract (PH-07, PEWORK-86). Types and pure checks only.
 *
 * Every message carries the identity it belongs to. The client drops any response whose
 * session, document, worker generation or operation does not match a request it is still
 * waiting for, so a reply from a replaced worker or a finished operation can never be
 * published.
 *
 * Buffer ownership (see docs/implementation/ph-worker-capability-report.md):
 *  - `execute.input.pixels` is TRANSFERRED to the worker. The client transfers a private copy
 *    and never the caller's buffer, so the caller's array stays the authoritative source and a
 *    detached buffer is never anyone's backup.
 *  - The worker answers `accepted` once it holds the input. Until then the client counts the
 *    operation as unacknowledged and keeps its own copy for a resend after a restart.
 *  - `result.output.pixels` is TRANSFERRED back. The worker keeps no copy; it has nothing to
 *    publish after it sends.
 *  - `composite` tile contents are TRANSFERRED to the worker as private copies, like `execute`.
 *    `frame.pixels` is TRANSFERRED back; the worker keeps no reference to a frame it sent.
 *  - `attach-canvas.canvas` (an OffscreenCanvas) is TRANSFERRED to the worker for good. The page
 *    keeps only the placeholder canvas it came from.
 *
 * Version 2 (PEWORK-88 slice 4) added `composite` and its replies `frame`, `stale` and
 * `refused`, and the `revision-order` error code.
 *
 * Version 3 (PEWORK-88 slice 6) added stable tile identity: a composite tile may carry a
 * `tileId` and `tileVersion`, either with content (an upload the worker keeps in its tile
 * store) or without (a reference to an earlier upload). It added the `unknown-tile` refusal for
 * a reference the worker cannot resolve, and per-frame transfer and GPU reuse counts.
 *
 * Version 4 (PEWORK-88 slice 7) added presenting: `attach-canvas` and its reply
 * `canvas-attached`, a composite's `output` (pixels, a present to the canvas, or both), frames
 * whose `pixels` is null when only presented, with `presented` and canvas counts, and the
 * `present-unavailable` refusal.
 *
 * Version 5 (PEWORK-88, eviction in a real worker) added `initialize.tileStoreBytes`, the tile
 * store's byte budget (optional, within `MIN_TILE_STORE_BYTES` and `MAX_TILE_STORE_BYTES`), and
 * the tile store's occupancy in every frame's stats.
 *
 * Version 6 (PEWORK-1170) added the `operation-limit` error code, and bounded every identifier a
 * message carries to `MAX_ID_LENGTH`.
 */

export const WORKER_PROTOCOL_VERSION = 6;

/** Longest identifier (session, document, request or operation) a worker accepts or echoes. */
export const MAX_ID_LENGTH = 256;

/** The CPU tile operations the prototype worker can run. */
export type TileOperationKind = 'invert-rgb' | 'gain-rgb';

/** Bumped whenever an operation's arithmetic changes, so cached results can be told apart. */
export const ALGORITHM_VERSIONS: Readonly<Record<TileOperationKind, number>> = Object.freeze({
  'invert-rgb': 1,
  'gain-rgb': 1,
});

/** Who a message belongs to. A response matches a request only if all of these match. */
export type MessageIdentity = Readonly<{
  sessionId: string;
  documentId: string;
  /** Increases every time the client starts a new worker; a reply from an older one is stale. */
  generation: number;
}>;

/**
 * One tile of straight-alpha RGBA float32 samples, row-major, 4 floats per pixel.
 * `width * height * 4` must equal `pixels.length`.
 */
export type TilePayload = {
  width: number;
  height: number;
  pixels: Float32Array;
};

export type TileOperation = Readonly<{ kind: 'invert-rgb' }> | Readonly<{ kind: 'gain-rgb'; gain: number }>;

export type InitializeRequest = MessageIdentity & {
  type: 'initialize';
  protocolVersion: number;
  /**
   * Byte budget of the worker's tile store, within `MIN_TILE_STORE_BYTES` and
   * `MAX_TILE_STORE_BYTES`. Absent: the worker's default (256 MiB). The store starts empty.
   */
  tileStoreBytes?: number;
};

export type ExecuteRequest = MessageIdentity & {
  type: 'execute';
  operationId: string;
  algorithmVersion: number;
  operation: TileOperation;
  input: TilePayload;
};

export type CancelRequest = MessageIdentity & { type: 'cancel'; operationId: string };

/** The client no longer needs an operation's result (for example it timed out). */
export type ReleaseRequest = MessageIdentity & { type: 'release'; operationId: string };

export type DisposeRequest = MessageIdentity & { type: 'dispose' };

/** Asks the worker to report what its own environment offers (see backends/capabilities.ts). */
export type ProbeRequest = MessageIdentity & { type: 'probe-capabilities'; requestId: string };

/** Composite documents are cut into square tiles from the top-left; the last row and column may be partial. */
export type CompositeGrid = Readonly<{ width: number; height: number; tileSize: number }>;

/**
 * A tile's content: premultiplied linear RGBA float32 at the tile's real size, `'empty'` (known
 * transparent) or `'nonresident'` (has content that is not loaded; never read as transparent).
 */
export type CompositeTileContent = Float32Array | 'empty' | 'nonresident';

/** A stable tile identity: a non-empty string of at most `MAX_TILE_ID_LENGTH`, or a non-negative safe integer. */
export type TileId = string | number;

/** A tile sent with its content and no identity. The worker keeps nothing of it after the render. */
export type AnonymousTile = { tx: number; ty: number; content: CompositeTileContent };

/**
 * A tile sent with its content AND its identity. The worker renders it and keeps the array in
 * its tile store under `tileId`, replacing any other version of that id. `tileId@tileVersion`
 * names immutable content: different content must come with a different version.
 */
export type UploadTile = { tx: number; ty: number; content: Float32Array; tileId: TileId; tileVersion: number };

/**
 * A tile sent by identity only. The worker renders the array it stored for exactly this id and
 * version; if it has none (never sent, evicted, cleared, or another version), the composite is
 * refused `unknown-tile` and nothing is rendered.
 */
export type ReferenceTile = { tx: number; ty: number; tileId: TileId; tileVersion: number };

export type CompositeTile = AnonymousTile | UploadTile | ReferenceTile;

/**
 * What to composite. A tile absent from a list is nonresident: an operation that needs it is
 * refused, naming the tile. Within one request each tile id has one version, and its content is
 * given at most once; other uses of it are references.
 */
export type CompositeSpec =
  | { mode: 'normal'; layers: { opacity: number; tiles: CompositeTile[] }[] }
  | { mode: 'translate'; dx: number; dy: number; tiles: CompositeTile[] };

/**
 * What a composite produces: its pixels (transferred back), a present to the worker's canvas
 * (no readback), or both. At least one.
 */
export type CompositeOutput = { pixels: boolean; present: boolean };

/**
 * Renders one document revision (PEWORK-88 slice 4). Revisions sent to one worker must strictly
 * increase; a non-increasing one is refused with `revision-order`.
 */
export type CompositeRequest = MessageIdentity & {
  type: 'composite';
  operationId: string;
  revision: number;
  grid: CompositeGrid;
  spec: CompositeSpec;
  output: CompositeOutput;
};

/** Gives the worker the canvas it presents to (slice 7). One per worker. */
export type AttachCanvasRequest = MessageIdentity & {
  type: 'attach-canvas';
  requestId: string;
  canvas: OffscreenCanvas;
};

export type WorkerRequest =
  | InitializeRequest
  | ExecuteRequest
  | CompositeRequest
  | CancelRequest
  | ReleaseRequest
  | DisposeRequest
  | ProbeRequest
  | AttachCanvasRequest;

export type WorkerErrorCode =
  | 'protocol-mismatch'
  | 'not-initialized'
  | 'wrong-identity'
  | 'invalid-request'
  | 'queue-full'
  | 'duplicate-operation'
  | 'operation-limit'
  | 'unsupported-operation'
  | 'algorithm-mismatch'
  | 'non-finite-output'
  /** A composite whose revision is not greater than the last one this worker accepted. */
  | 'revision-order'
  | 'internal';

export type ReadyResponse = MessageIdentity & { type: 'ready'; protocolVersion: number };

export type AcceptedResponse = MessageIdentity & { type: 'accepted'; operationId: string };

export type ProgressResponse = MessageIdentity & {
  type: 'progress';
  operationId: string;
  /** Rows finished so far, out of `totalRows`. */
  completedRows: number;
  totalRows: number;
};

export type ResultResponse = MessageIdentity & {
  type: 'result';
  operationId: string;
  algorithmVersion: number;
  output: TilePayload;
};

export type CancelledResponse = MessageIdentity & { type: 'cancelled'; operationId: string };

export type ErrorResponse = MessageIdentity & {
  type: 'error';
  /** Null when the error is not about one operation (for example a bad initialize). */
  operationId: string | null;
  code: WorkerErrorCode;
  message: string;
};

export type DisposedResponse = MessageIdentity & { type: 'disposed' };

/**
 * A composited document revision. Sent for a composite that was not cancelled, or one that had
 * already been presented when its cancel arrived (a present cannot be taken back).
 */
export type FrameResponse = MessageIdentity & {
  type: 'frame';
  operationId: string;
  revision: number;
  path: 'gpu' | 'cpu';
  /** The GPU device generation that produced the frame; 0 for CPU frames. */
  deviceGeneration: number;
  width: number;
  height: number;
  /**
   * Premultiplied linear RGBA float32, row-major, `width * height * 4` samples, when the
   * composite asked for pixels; null when it asked only to present.
   */
  pixels: Float32Array | null;
  /** True when the frame was presented to the worker's canvas. */
  presented: boolean;
  stats: CompositeFrameStats;
};

/** What producing one frame moved, for measurement. */
export type CompositeFrameStats = {
  /** Tile entries in the request that carried content (with or without an id). */
  tilesWithContent: number;
  /** Tile entries in the request that were references, resolved from the worker's tile store. */
  tilesReferenced: number;
  /**
   * The GPU compositor's counts for the run that produced the frame: tiles uploaded to the
   * atlas, tiles already resident, tiles evicted. Null on the CPU path, or when the runner does
   * not report them.
   */
  gpu: { uploaded: number; reused: number; evicted: number } | null;
  /**
   * The worker's canvas after this frame: its context type, frames handed to it in total, and
   * WebGPU configurations in total. Null when no canvas is attached.
   */
  canvas: { context: 'webgpu' | '2d' | null; presents: number; configurations: number } | null;
  /**
   * The worker's tile store when the frame was posted: its byte budget, the bytes and entries it
   * held, and its evictions since the store was created (at worker start or by `initialize`).
   */
  tileStore: { budgetBytes: number; bytes: number; entries: number; evictions: number };
};

/** A composite that will never be published because a newer revision superseded it. */
export type StaleResponse = MessageIdentity & {
  type: 'stale';
  operationId: string;
  revision: number;
  newerRevision: number;
};

/**
 * `present-unavailable`: the frame came from the path the canvas cannot take, because a canvas
 * keeps the context type of its first present (a CPU frame for a WebGPU canvas, or the reverse).
 */
export type CompositeRefusalReason =
  'nonresident' | 'atlas-full' | 'over-budget' | 'unknown-tile' | 'present-unavailable';

/** A reference the worker could not resolve: one entry per tile id. */
export type UnknownTile = { tx: number; ty: number; tileId: TileId; tileVersion: number };

/**
 * A composite the worker could not run as asked. Never a frame.
 *
 * `unknown-tile` is sent INSTEAD of `accepted`: the composite was not accepted and consumed no
 * revision, so the same revision can be sent again with content for the named tiles. The other
 * reasons follow `accepted`.
 */
export type RefusedResponse = MessageIdentity & {
  type: 'refused';
  operationId: string;
  revision: number;
  reason: CompositeRefusalReason;
  /** The tile that is not resident; null for the other reasons. */
  tile: { tx: number; ty: number } | null;
  /** The references that could not be resolved; empty unless the reason is `unknown-tile`. */
  unknownTiles: UnknownTile[];
};

/**
 * The worker's capability report. Kept as an opaque structured-clone value at this layer;
 * `parseCapabilityReport` in backends/capabilities.ts validates its shape.
 */
export type CapabilitiesResponse = MessageIdentity & { type: 'capabilities'; requestId: string; report: unknown };

/** The worker holds the canvas from `attach-canvas`. */
export type CanvasAttachedResponse = MessageIdentity & { type: 'canvas-attached'; requestId: string };

export type WorkerResponse =
  | ReadyResponse
  | AcceptedResponse
  | ProgressResponse
  | ResultResponse
  | CancelledResponse
  | ErrorResponse
  | DisposedResponse
  | CapabilitiesResponse
  | FrameResponse
  | StaleResponse
  | RefusedResponse
  | CanvasAttachedResponse;

export class WorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerProtocolError';
  }
}

/** Largest tile side the prototype accepts; keeps one message well under typical limits. */
export const MAX_TILE_SIDE = 4096;

/** Largest composite document side: WebGPU's default `maxTextureDimension2D`. */
export const MAX_COMPOSITE_SIDE = 8192;
/** Largest composite document area: 16 Mpx, a 256 MiB float32 frame. */
export const MAX_COMPOSITE_PIXELS = 16_777_216;
/** Largest composite tile side: one rgba32float slice is then 16 MiB, a quarter of the default GPU budget. */
export const MAX_COMPOSITE_TILE_SIDE = 1024;
/** Most tiles in one layer of a composite grid. */
export const MAX_COMPOSITE_TILES = 65_536;
/** Most layers in one normal composite. */
export const MAX_COMPOSITE_LAYERS = 64;
/** Longest string tile id. */
export const MAX_TILE_ID_LENGTH = 128;
/** Smallest tile store budget `initialize` accepts: 1 MiB, four 256-texel rgba32float tiles. */
export const MIN_TILE_STORE_BYTES = 1024 * 1024;
/** Largest tile store budget `initialize` accepts: 2 GiB. */
export const MAX_TILE_STORE_BYTES = 2 * 1024 * 1024 * 1024;

/** Checks a tile store budget for `initialize`. Returns it, or throws `WorkerProtocolError`. */
export function requireTileStoreBytes(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_TILE_STORE_BYTES ||
    value > MAX_TILE_STORE_BYTES
  ) {
    throw new WorkerProtocolError(
      `tileStoreBytes must be an integer from ${MIN_TILE_STORE_BYTES} to ${MAX_TILE_STORE_BYTES}`
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new WorkerProtocolError(`${field} must be a non-empty string`);
  }
  return value;
}

/** An identifier that replies repeat, so its size is bounded where it enters. */
export function requireId(value: unknown, field: string): string {
  const id = requireString(value, field);
  if (id.length > MAX_ID_LENGTH) throw new WorkerProtocolError(`${field} exceeds ${MAX_ID_LENGTH} characters`);
  return id;
}

function requireIdentity(m: Record<string, unknown>): MessageIdentity {
  const sessionId = requireId(m.sessionId, 'sessionId');
  const documentId = requireId(m.documentId, 'documentId');
  const generation = m.generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw new WorkerProtocolError('generation must be a positive safe integer');
  }
  return { sessionId, documentId, generation };
}

/**
 * Realm-independent Float32Array check: an array cloned by another realm's structuredClone (a
 * test environment, an iframe) fails `instanceof` while being a genuine Float32Array.
 */
function isFloat32Array(value: unknown): value is Float32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Float32Array]';
}

/**
 * The same samples as a Float32Array of THIS realm, without copying. Code downstream (the CPU
 * references, the GPU planner) tells tile content from markers with `instanceof`, which a
 * foreign-realm array would fail.
 */
function localFloat32(view: Float32Array): Float32Array {
  if (view instanceof Float32Array) return view;
  const foreign = view as { buffer: ArrayBufferLike; byteOffset: number; length: number };
  return new Float32Array(foreign.buffer, foreign.byteOffset, foreign.length);
}

function requireNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkerProtocolError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function requireIntegerIn(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new WorkerProtocolError(`${field} must be an integer in ${min}..${max}`);
  }
  return value;
}

/** Validates a composite grid against the composite limits. */
function parseCompositeGrid(value: unknown): CompositeGrid {
  if (!isRecord(value)) throw new WorkerProtocolError('grid must be an object');
  const width = requireIntegerIn(value.width, 'grid width', 1, MAX_COMPOSITE_SIDE);
  const height = requireIntegerIn(value.height, 'grid height', 1, MAX_COMPOSITE_SIDE);
  const tileSize = requireIntegerIn(value.tileSize, 'grid tileSize', 1, MAX_COMPOSITE_TILE_SIDE);
  if (width * height > MAX_COMPOSITE_PIXELS) {
    throw new WorkerProtocolError(`grid area must be at most ${MAX_COMPOSITE_PIXELS} pixels`);
  }
  if (Math.ceil(width / tileSize) * Math.ceil(height / tileSize) > MAX_COMPOSITE_TILES) {
    throw new WorkerProtocolError(`grid must have at most ${MAX_COMPOSITE_TILES} tiles`);
  }
  return { width, height, tileSize };
}

/**
 * Checks the colour policy (contracts/color.ts, PH-04) on premultiplied samples: RGB finite
 * (it may be negative or exceed alpha), alpha finite in [0, 1].
 */
export function assertPremultipliedSamples(pixels: Float32Array, what: string): void {
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (!Number.isFinite(pixels[i]) || !Number.isFinite(pixels[i + 1]) || !Number.isFinite(pixels[i + 2])) {
      throw new WorkerProtocolError(`${what}: non-finite RGB at sample ${i / 4}`);
    }
    if (!(a >= 0 && a <= 1)) throw new WorkerProtocolError(`${what}: alpha outside [0, 1] at sample ${i / 4}`);
  }
}

/** Validates a tile id: a non-empty bounded string, or a non-negative safe integer. */
function requireTileId(value: unknown, field: string): TileId {
  if (typeof value === 'string' && value.length >= 1 && value.length <= MAX_TILE_ID_LENGTH) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new WorkerProtocolError(
    `${field} tileId must be a string of 1..${MAX_TILE_ID_LENGTH} characters or a non-negative safe integer`
  );
}

/** Per request: each tile id's version, and whether its content was already given. */
type IdUse = Map<TileId, { version: number; content: boolean }>;

/** How the sender checks a request before posting it. See `parseWorkerRequest`. */
export type ParseRequestOptions = {
  /**
   * True for identified tile content the sender will NOT post, because it sends a reference to
   * an earlier upload instead. Such content is still checked for shape (a Float32Array of the
   * tile's size), but its samples are not scanned: they do not cross the boundary, and the
   * worker renders the upload it validated. The worker never passes this option.
   */
  notSent?: (tileId: TileId, tileVersion: number) => boolean;
};

function parseCompositeTiles(
  value: unknown,
  grid: CompositeGrid,
  field: string,
  ids: IdUse,
  options: ParseRequestOptions
): CompositeTile[] {
  if (!Array.isArray(value)) throw new WorkerProtocolError(`${field} must be an array`);
  const tilesX = Math.ceil(grid.width / grid.tileSize);
  const tilesY = Math.ceil(grid.height / grid.tileSize);
  const seen = new Set<number>();
  return value.map((entry: unknown): CompositeTile => {
    if (!isRecord(entry)) throw new WorkerProtocolError(`${field} entries must be objects`);
    const tx = requireIntegerIn(entry.tx, `${field} tx`, 0, tilesX - 1);
    const ty = requireIntegerIn(entry.ty, `${field} ty`, 0, tilesY - 1);
    const key = ty * tilesX + tx;
    if (seen.has(key)) throw new WorkerProtocolError(`${field} lists tile ${tx},${ty} twice`);
    seen.add(key);
    const at = `${field} tile ${tx},${ty}`;
    const content = entry.content;
    const identified = entry.tileId !== undefined || entry.tileVersion !== undefined;
    let identity: { tileId: TileId; tileVersion: number } | null = null;
    if (identified) {
      const tileId = requireTileId(entry.tileId, at);
      const tileVersion = requireNonNegative(entry.tileVersion, `${at} tileVersion`);
      const use = ids.get(tileId);
      if (use && use.version !== tileVersion) {
        throw new WorkerProtocolError(`${at}: tile id ${tileId} has two versions in one request`);
      }
      if (content !== undefined && use?.content) {
        throw new WorkerProtocolError(`${at}: content for tile id ${tileId} is given twice`);
      }
      ids.set(tileId, { version: tileVersion, content: (use?.content ?? false) || content !== undefined });
      identity = { tileId, tileVersion };
      // A reference: the worker resolves it from its tile store.
      if (content === undefined) return { tx, ty, ...identity };
    }
    if (content === 'empty' || content === 'nonresident') {
      if (identity) throw new WorkerProtocolError(`${at}: a '${content}' tile cannot carry a tile id`);
      return { tx, ty, content };
    }
    if (!isFloat32Array(content)) {
      throw new WorkerProtocolError(`${at} content must be a Float32Array, 'empty' or 'nonresident'`);
    }
    // The real size: the last row and column of tiles may be partial.
    const w = Math.min(grid.tileSize, grid.width - tx * grid.tileSize);
    const h = Math.min(grid.tileSize, grid.height - ty * grid.tileSize);
    // A detached buffer reads as length 0, so a transferred-away tile fails here too.
    if (content.length !== w * h * 4) {
      throw new WorkerProtocolError(`${at} must hold ${w} x ${h} x 4 samples`);
    }
    if (!identity || !options.notSent?.(identity.tileId, identity.tileVersion)) {
      assertPremultipliedSamples(content, at);
    }
    return identity
      ? { tx, ty, content: localFloat32(content), ...identity }
      : { tx, ty, content: localFloat32(content) };
  });
}

function requireOffset(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new WorkerProtocolError(`${field} must be a safe integer`);
  }
  return value;
}

function parseCompositeSpec(value: unknown, grid: CompositeGrid, options: ParseRequestOptions): CompositeSpec {
  if (!isRecord(value)) throw new WorkerProtocolError('spec must be an object');
  const ids: IdUse = new Map();
  if (value.mode === 'translate') {
    return {
      mode: 'translate',
      dx: requireOffset(value.dx, 'dx'),
      dy: requireOffset(value.dy, 'dy'),
      tiles: parseCompositeTiles(value.tiles, grid, 'source', ids, options),
    };
  }
  if (value.mode === 'normal') {
    const layers = value.layers;
    if (!Array.isArray(layers) || layers.length < 1 || layers.length > MAX_COMPOSITE_LAYERS) {
      throw new WorkerProtocolError(`layers must be an array of 1..${MAX_COMPOSITE_LAYERS} layers`);
    }
    return {
      mode: 'normal',
      layers: layers.map((layer: unknown, n) => {
        if (!isRecord(layer)) throw new WorkerProtocolError(`layer ${n} must be an object`);
        const opacity = layer.opacity;
        if (typeof opacity !== 'number' || !(opacity >= 0 && opacity <= 1)) {
          throw new WorkerProtocolError(`layer ${n} opacity must be a number in [0, 1]`);
        }
        return { opacity, tiles: parseCompositeTiles(layer.tiles, grid, `layer ${n}`, ids, options) };
      }),
    };
  }
  throw new WorkerProtocolError(`unknown composite mode: ${String(value.mode)}`);
}

/** Throws unless `value` is a well-formed tile. Does not copy; the payload is used in place. */
export function assertTilePayload(value: unknown): asserts value is TilePayload {
  if (!isRecord(value)) throw new WorkerProtocolError('tile must be an object');
  const { width, height, pixels } = value;
  for (const [name, n] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_TILE_SIDE) {
      throw new WorkerProtocolError(`tile ${name} must be an integer in 1..${MAX_TILE_SIDE}`);
    }
  }
  if (!isFloat32Array(pixels)) throw new WorkerProtocolError('tile pixels must be a Float32Array');
  // A detached buffer reads as length 0, so a transferred-away tile fails here too.
  if (pixels.length !== (width as number) * (height as number) * 4) {
    throw new WorkerProtocolError('tile pixels length must be width x height x 4');
  }
}

/**
 * The rule for an operation the worker can run: a new frozen object holding only the known
 * fields, or `WorkerProtocolError`. A sender applies it before posting (PEWORK-1483).
 */
export function parseOperation(value: unknown): TileOperation {
  if (!isRecord(value)) throw new WorkerProtocolError('operation must be an object');
  if (value.kind === 'invert-rgb') return Object.freeze({ kind: 'invert-rgb' });
  if (value.kind === 'gain-rgb') {
    const gain = value.gain;
    if (typeof gain !== 'number' || !Number.isFinite(gain)) {
      throw new WorkerProtocolError('gain must be a finite number');
    }
    return Object.freeze({ kind: 'gain-rgb', gain });
  }
  throw new WorkerProtocolError(`unknown operation kind: ${String(value.kind)}`);
}

/**
 * Validates a request as the worker receives it and returns a new object holding only the
 * known fields. The tile pixels are the received (already transferred) array, not a copy.
 *
 * Every sample that is posted is checked, on both sides. A sender checking a request before
 * posting it may name, with `options.notSent`, identified content it will replace by a
 * reference; that content's shape is checked but not its samples (PEWORK-88 slice 8).
 */
export function parseWorkerRequest(value: unknown, options: ParseRequestOptions = {}): WorkerRequest {
  if (!isRecord(value)) throw new WorkerProtocolError('request must be an object');
  const identity = requireIdentity(value);
  switch (value.type) {
    case 'initialize': {
      const protocolVersion = value.protocolVersion;
      if (typeof protocolVersion !== 'number') throw new WorkerProtocolError('protocolVersion must be a number');
      if (value.tileStoreBytes === undefined) return { ...identity, type: 'initialize', protocolVersion };
      return {
        ...identity,
        type: 'initialize',
        protocolVersion,
        tileStoreBytes: requireTileStoreBytes(value.tileStoreBytes),
      };
    }
    case 'execute': {
      const operationId = requireString(value.operationId, 'operationId');
      const algorithmVersion = value.algorithmVersion;
      if (typeof algorithmVersion !== 'number' || !Number.isSafeInteger(algorithmVersion)) {
        throw new WorkerProtocolError('algorithmVersion must be a safe integer');
      }
      const operation = parseOperation(value.operation);
      assertTilePayload(value.input);
      const { width, height, pixels } = value.input;
      return {
        ...identity,
        type: 'execute',
        operationId,
        algorithmVersion,
        operation,
        input: { width, height, pixels },
      };
    }
    case 'composite': {
      const operationId = requireString(value.operationId, 'operationId');
      const revision = requireNonNegative(value.revision, 'revision');
      const grid = parseCompositeGrid(value.grid);
      return {
        ...identity,
        type: 'composite',
        operationId,
        revision,
        grid,
        spec: parseCompositeSpec(value.spec, grid, options),
        output: parseCompositeOutput(value.output),
      };
    }
    case 'attach-canvas': {
      if (!isOffscreenCanvas(value.canvas)) throw new WorkerProtocolError('canvas must be an OffscreenCanvas');
      return {
        ...identity,
        type: 'attach-canvas',
        requestId: requireId(value.requestId, 'requestId'),
        canvas: value.canvas,
      };
    }
    case 'cancel':
    case 'release':
      return { ...identity, type: value.type, operationId: requireString(value.operationId, 'operationId') };
    case 'dispose':
      return { ...identity, type: 'dispose' };
    case 'probe-capabilities':
      return { ...identity, type: 'probe-capabilities', requestId: requireId(value.requestId, 'requestId') };
    default:
      throw new WorkerProtocolError(`unknown request type: ${String(value.type)}`);
  }
}

const ERROR_CODES: readonly WorkerErrorCode[] = [
  'protocol-mismatch',
  'not-initialized',
  'wrong-identity',
  'invalid-request',
  'queue-full',
  'duplicate-operation',
  'operation-limit',
  'unsupported-operation',
  'algorithm-mismatch',
  'non-finite-output',
  'revision-order',
  'internal',
];

const REFUSAL_REASONS: readonly CompositeRefusalReason[] = [
  'nonresident',
  'atlas-full',
  'over-budget',
  'unknown-tile',
  'present-unavailable',
];

/** Realm-safe: an OffscreenCanvas from any realm (and only that) reports this tag. */
function isOffscreenCanvas(value: unknown): value is OffscreenCanvas {
  return Object.prototype.toString.call(value) === '[object OffscreenCanvas]';
}

function parseCompositeOutput(value: unknown): CompositeOutput {
  if (!isRecord(value)) throw new WorkerProtocolError('output must be an object');
  const { pixels, present } = value;
  if (typeof pixels !== 'boolean' || typeof present !== 'boolean') {
    throw new WorkerProtocolError('output pixels and present must be booleans');
  }
  if (!pixels && !present) throw new WorkerProtocolError('output must ask for pixels, a present, or both');
  return { pixels, present };
}

function parseCanvasStats(value: unknown): CompositeFrameStats['canvas'] {
  if (value === null) return null;
  if (!isRecord(value)) throw new WorkerProtocolError('frame canvas stats must be an object or null');
  const context = value.context;
  if (context !== 'webgpu' && context !== '2d' && context !== null) {
    throw new WorkerProtocolError(`unknown canvas context: ${String(context)}`);
  }
  return {
    context,
    presents: requireNonNegative(value.presents, 'canvas presents'),
    configurations: requireNonNegative(value.configurations, 'canvas configurations'),
  };
}

function parseFrameStats(value: unknown, path: 'gpu' | 'cpu'): CompositeFrameStats {
  if (!isRecord(value)) throw new WorkerProtocolError('frame stats must be an object');
  let gpu: CompositeFrameStats['gpu'] = null;
  if (value.gpu !== null) {
    if (path === 'cpu') throw new WorkerProtocolError('a CPU frame has no GPU counts');
    if (!isRecord(value.gpu)) throw new WorkerProtocolError('frame GPU counts must be an object or null');
    gpu = {
      uploaded: requireNonNegative(value.gpu.uploaded, 'gpu uploaded'),
      reused: requireNonNegative(value.gpu.reused, 'gpu reused'),
      evicted: requireNonNegative(value.gpu.evicted, 'gpu evicted'),
    };
  }
  return {
    tilesWithContent: requireNonNegative(value.tilesWithContent, 'tilesWithContent'),
    tilesReferenced: requireNonNegative(value.tilesReferenced, 'tilesReferenced'),
    gpu,
    canvas: parseCanvasStats(value.canvas),
    tileStore: parseTileStoreStats(value.tileStore),
  };
}

function parseTileStoreStats(value: unknown): CompositeFrameStats['tileStore'] {
  if (!isRecord(value)) throw new WorkerProtocolError('frame tile store stats must be an object');
  return {
    budgetBytes: requireNonNegative(value.budgetBytes, 'tile store budgetBytes'),
    bytes: requireNonNegative(value.bytes, 'tile store bytes'),
    entries: requireNonNegative(value.entries, 'tile store entries'),
    evictions: requireNonNegative(value.evictions, 'tile store evictions'),
  };
}

/** Validates a response as the client receives it. Same rules as `parseWorkerRequest`. */
export function parseWorkerResponse(value: unknown): WorkerResponse {
  if (!isRecord(value)) throw new WorkerProtocolError('response must be an object');
  const identity = requireIdentity(value);
  switch (value.type) {
    case 'ready': {
      if (typeof value.protocolVersion !== 'number') {
        throw new WorkerProtocolError('protocolVersion must be a number');
      }
      return { ...identity, type: 'ready', protocolVersion: value.protocolVersion };
    }
    case 'accepted':
    case 'cancelled':
      return { ...identity, type: value.type, operationId: requireString(value.operationId, 'operationId') };
    case 'progress': {
      const completedRows = requireNonNegative(value.completedRows, 'completedRows');
      const totalRows = requireNonNegative(value.totalRows, 'totalRows');
      if (completedRows > totalRows) throw new WorkerProtocolError('completedRows must not exceed totalRows');
      return {
        ...identity,
        type: 'progress',
        operationId: requireString(value.operationId, 'operationId'),
        completedRows,
        totalRows,
      };
    }
    case 'result': {
      const algorithmVersion = value.algorithmVersion;
      if (typeof algorithmVersion !== 'number' || !Number.isSafeInteger(algorithmVersion)) {
        throw new WorkerProtocolError('algorithmVersion must be a safe integer');
      }
      assertTilePayload(value.output);
      const { width, height, pixels } = value.output;
      return {
        ...identity,
        type: 'result',
        operationId: requireString(value.operationId, 'operationId'),
        algorithmVersion,
        output: { width, height, pixels },
      };
    }
    case 'error': {
      const code = value.code;
      if (!ERROR_CODES.includes(code as WorkerErrorCode)) {
        throw new WorkerProtocolError(`unknown error code: ${String(code)}`);
      }
      const operationId = value.operationId === null ? null : requireString(value.operationId, 'operationId');
      if (typeof value.message !== 'string') throw new WorkerProtocolError('message must be a string');
      return { ...identity, type: 'error', operationId, code: code as WorkerErrorCode, message: value.message };
    }
    case 'disposed':
      return { ...identity, type: 'disposed' };
    case 'frame': {
      const operationId = requireString(value.operationId, 'operationId');
      const revision = requireNonNegative(value.revision, 'revision');
      const path = value.path;
      if (path !== 'gpu' && path !== 'cpu') throw new WorkerProtocolError(`unknown frame path: ${String(path)}`);
      const deviceGeneration = requireNonNegative(value.deviceGeneration, 'deviceGeneration');
      if ((path === 'cpu') !== (deviceGeneration === 0)) {
        throw new WorkerProtocolError('deviceGeneration must be 0 exactly for CPU frames');
      }
      const width = requireIntegerIn(value.width, 'frame width', 1, MAX_COMPOSITE_SIDE);
      const height = requireIntegerIn(value.height, 'frame height', 1, MAX_COMPOSITE_SIDE);
      if (width * height > MAX_COMPOSITE_PIXELS) {
        throw new WorkerProtocolError(`frame area must be at most ${MAX_COMPOSITE_PIXELS} pixels`);
      }
      const pixels = value.pixels;
      if (pixels !== null) {
        if (!isFloat32Array(pixels)) throw new WorkerProtocolError('frame pixels must be a Float32Array or null');
        if (pixels.length !== width * height * 4) {
          throw new WorkerProtocolError('frame pixels length must be width x height x 4');
        }
      }
      const presented = value.presented;
      if (typeof presented !== 'boolean') throw new WorkerProtocolError('frame presented must be a boolean');
      if (pixels === null && !presented)
        throw new WorkerProtocolError('a frame carries pixels, was presented, or both');
      const stats = parseFrameStats(value.stats, path);
      if (presented && stats.canvas === null) throw new WorkerProtocolError('a presented frame reports its canvas');
      return {
        ...identity,
        type: 'frame',
        operationId,
        revision,
        path,
        deviceGeneration,
        width,
        height,
        pixels: pixels === null ? null : localFloat32(pixels),
        presented,
        stats,
      };
    }
    case 'stale': {
      const revision = requireNonNegative(value.revision, 'revision');
      const newerRevision = requireNonNegative(value.newerRevision, 'newerRevision');
      if (newerRevision <= revision) throw new WorkerProtocolError('newerRevision must exceed revision');
      return {
        ...identity,
        type: 'stale',
        operationId: requireString(value.operationId, 'operationId'),
        revision,
        newerRevision,
      };
    }
    case 'refused': {
      const reason = value.reason;
      if (!REFUSAL_REASONS.includes(reason as CompositeRefusalReason)) {
        throw new WorkerProtocolError(`unknown refusal reason: ${String(reason)}`);
      }
      let tile: { tx: number; ty: number } | null = null;
      if (reason === 'nonresident') {
        if (!isRecord(value.tile)) throw new WorkerProtocolError('a nonresident refusal must name its tile');
        tile = {
          tx: requireNonNegative(value.tile.tx, 'tile tx'),
          ty: requireNonNegative(value.tile.ty, 'tile ty'),
        };
      } else if (value.tile !== null) {
        throw new WorkerProtocolError(`a ${String(reason)} refusal names no tile`);
      }
      const unknown = value.unknownTiles;
      if (!Array.isArray(unknown)) throw new WorkerProtocolError('unknownTiles must be an array');
      if ((reason === 'unknown-tile') !== unknown.length > 0) {
        throw new WorkerProtocolError('unknownTiles must be non-empty exactly for an unknown-tile refusal');
      }
      const unknownTiles = unknown.map((u: unknown): UnknownTile => {
        if (!isRecord(u)) throw new WorkerProtocolError('unknownTiles entries must be objects');
        return {
          tx: requireNonNegative(u.tx, 'unknown tile tx'),
          ty: requireNonNegative(u.ty, 'unknown tile ty'),
          tileId: requireTileId(u.tileId, 'unknown tile'),
          tileVersion: requireNonNegative(u.tileVersion, 'unknown tile tileVersion'),
        };
      });
      return {
        ...identity,
        type: 'refused',
        operationId: requireString(value.operationId, 'operationId'),
        revision: requireNonNegative(value.revision, 'revision'),
        reason: reason as CompositeRefusalReason,
        tile,
        unknownTiles,
      };
    }
    case 'capabilities':
      return {
        ...identity,
        type: 'capabilities',
        requestId: requireId(value.requestId, 'requestId'),
        report: value.report,
      };
    case 'canvas-attached':
      return { ...identity, type: 'canvas-attached', requestId: requireId(value.requestId, 'requestId') };
    default:
      throw new WorkerProtocolError(`unknown response type: ${String(value.type)}`);
  }
}

/** True when two identities name the same session, document and worker generation. */
export function sameIdentity(a: MessageIdentity, b: MessageIdentity): boolean {
  return a.sessionId === b.sessionId && a.documentId === b.documentId && a.generation === b.generation;
}
