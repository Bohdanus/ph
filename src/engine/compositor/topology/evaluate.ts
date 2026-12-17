/**
 * PEWORK-114 (PH-30-S01): the CPU reference evaluator for isolated groups and masks.
 *
 * WHY. Before a GPU or tiled compositor implements groups, the semantics need one small, exact, deterministic
 * reference that tests and later back ends can be compared with. This is it: premultiplied RGBA `Float32Array`
 * surfaces in [0, 1], `source-over` only, integer offsets only. It is not wired into the app.
 *
 * CONTRACT (frozen in docs/adr/0006-layer-topology-and-isolated-groups.md).
 *  - Input is one snapshot minted by `pinTopologySnapshot`, which validates the document (keeping its deep frozen
 *    copy), checks that every leaf's content and every mask is present at exactly the revision and size the node pins
 *    (hidden nodes too: a snapshot is a complete, consistent revision set), and COPIES the referenced pixels into
 *    storage only this module can reach. Nothing the caller holds after pinning can change what is evaluated, and a
 *    snapshot not minted here is refused (`unpinned-snapshot`).
 *  - Every refusal (document, pinning, capability, budget) is decided before the first output pixel is written; a
 *    refused evaluation allocates no surface and returns no pixels. Nothing throws and no input is mutated.
 *  - An isolated group composes its visible children, back to front, onto a cleared scratch surface. The result is
 *    then, per pixel: multiplied by mask coverage, then by `opacity * fill` (one factor), then `source-over` blended
 *    into the parent. A leaf follows the same order with its content raster as the "result".
 *  - Scratch: one frame-sized surface per nesting level of contributing groups, reused across siblings. The
 *    requirement is computed up front and refused when it exceeds `scratchBudgetBytes`. The output surface is not
 *    scratch and is not counted.
 */
import { accept, refusal, refuse, validateTopology, type ValidatedTopology } from './validate.ts';
import type {
  TopologyContentRef,
  TopologyDocument,
  TopologyLeafNode,
  TopologyMaskRef,
  TopologyNode,
  TopologyNodeId,
  TopologyOffset,
  TopologyRefusal,
  TopologyResult,
} from './types.ts';

/** Bytes per pixel of every surface: four `Float32` channels. */
export const SURFACE_BYTES_PER_PIXEL = 16;

/** The largest frame this reference evaluator accepts (pixels). Larger frames are refused, not allocated. */
export const MAX_FRAME_PIXELS = 1 << 22;

/** Materialized leaf content: premultiplied RGBA in [0, 1], row-major, `width * height * 4` values. */
export type ContentRaster = Readonly<{ revision: number; width: number; height: number; pixels: Float32Array }>;

/** A soft mask: coverage in [0, 1], row-major, `width * height` values. */
export type MaskRaster = Readonly<{ revision: number; width: number; height: number; coverage: Float32Array }>;

/** The document-space rectangle that is evaluated. */
export type EvaluationFrame = Readonly<{ x: number; y: number; width: number; height: number }>;

/** An opaque pinned snapshot. Its rasters are private copies, reachable only by `evaluateTopology`. */
export type TopologySnapshot = Readonly<{
  /** The validated, deep frozen document. */
  document: TopologyDocument;
  frame: EvaluationFrame;
}>;

export type PinInput = Readonly<{
  document: unknown;
  frame: EvaluationFrame;
  contents: Readonly<Record<string, ContentRaster>>;
  masks: Readonly<Record<string, MaskRaster>>;
}>;

type PinnedState = Readonly<{
  topology: ValidatedTopology;
  contents: Readonly<Record<string, ContentRaster>>;
  masks: Readonly<Record<string, MaskRaster>>;
}>;

/** Snapshots this module minted, with their private copies. */
const pinned = new WeakMap<TopologySnapshot, PinnedState>();

export type EvaluateOptions = Readonly<{ scratchBudgetBytes: number }>;

export type TopologyEvaluation = Readonly<{
  frame: EvaluationFrame;
  /** Premultiplied RGBA, `frame.width * frame.height * 4` values, owned by the caller. */
  pixels: Float32Array;
  scratch: Readonly<{ surfacesAllocated: number; peakBytes: number; budgetBytes: number }>;
}>;

const isDimension = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/**
 * True when the array is a plain (not shared, not subclassed) `Float32Array`: a shared buffer could change while it is
 * copied, and a subclass could override `length` or `buffer`.
 */
const isOwnFloat32 = (value: unknown): value is Float32Array =>
  value instanceof Float32Array &&
  Object.getPrototypeOf(value) === Float32Array.prototype &&
  value.buffer instanceof ArrayBuffer;

/**
 * Reads one own data property exactly once. An accessor is not invoked (it could answer differently on each read), so
 * it reads as absent. READ-ONCE RULE: every caller-supplied object in pinning is read through this or through a single
 * destructuring into locals, and all checks and the copy use those locals, so a getter or Proxy cannot pass a check
 * with one value and be used with another.
 */
function ownDataValue(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/** Checks the values of a private copy (checking the copy, not the caller's array, leaves no gap between the two). */
function checkContentValues(pixels: Float32Array): string | null {
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    // `!(x >= 0 && x <= bound)` also catches NaN.
    if (!(alpha >= 0 && alpha <= 1)) return `alpha at value ${index + 3} is outside [0, 1]`;
    for (let channel = 0; channel < 3; channel += 1) {
      const value = pixels[index + channel];
      if (!(value >= 0 && value <= alpha)) return `channel at value ${index + channel} is not premultiplied`;
    }
  }
  return null;
}

function checkMaskValues(coverage: Float32Array): string | null {
  for (let index = 0; index < coverage.length; index += 1) {
    const value = coverage[index];
    if (!(value >= 0 && value <= 1)) return `coverage at ${index} is outside [0, 1]`;
  }
  return null;
}

/** Pins one leaf's content: a private frozen copy, or the refusal. Reads the caller's record once (see `ownDataValue`). */
function pinContent(
  nodeId: string,
  ref: TopologyContentRef,
  table: PinInput['contents']
): ContentRaster | TopologyRefusal {
  const { contentId } = ref;
  const raster = ownDataValue(table, contentId);
  if (typeof raster !== 'object' || raster === null) {
    return refusal('missing-content', nodeId, `content '${contentId}' is not in the snapshot`);
  }
  const { revision, width, height, pixels } = raster as ContentRaster;
  if (revision !== ref.revision) {
    return refusal('stale-content', nodeId, `content '${contentId}' is at ${revision}, node pins ${ref.revision}`);
  }
  if (!isDimension(width) || !isDimension(height)) {
    return refusal('malformed-content', nodeId, 'content size must be positive integers');
  }
  if (width !== ref.width || height !== ref.height) {
    return refusal(
      'content-size-mismatch',
      nodeId,
      `content '${contentId}' is ${width}x${height}, node pins ${ref.width}x${ref.height}`
    );
  }
  if (!isOwnFloat32(pixels)) {
    return refusal('malformed-content', nodeId, 'content pixels must be a plain non-shared Float32Array');
  }
  const copy = new Float32Array(pixels);
  // Checked on the copy, so the count that is checked is the count that is drawn.
  if (copy.length !== width * height * 4) {
    return refusal('malformed-content', nodeId, `content '${contentId}' has the wrong pixel count`);
  }
  const problem = checkContentValues(copy);
  if (problem) return refusal('malformed-content', nodeId, problem);
  return Object.freeze({ revision, width, height, pixels: copy });
}

/** Pins one node's mask: a private frozen copy, or the refusal. Reads the caller's record once. */
function pinMask(nodeId: string, ref: TopologyMaskRef, table: PinInput['masks']): MaskRaster | TopologyRefusal {
  const { assetId } = ref;
  const raster = ownDataValue(table, assetId);
  if (typeof raster !== 'object' || raster === null) {
    return refusal('dangling-mask', nodeId, `mask '${assetId}' is not in the snapshot`);
  }
  const { revision, width, height, coverage } = raster as MaskRaster;
  if (revision !== ref.revision) {
    return refusal('stale-mask', nodeId, `mask '${assetId}' is at ${revision}, node pins ${ref.revision}`);
  }
  if (!isDimension(width) || !isDimension(height)) {
    return refusal('malformed-mask', nodeId, 'mask size must be positive integers');
  }
  if (!isOwnFloat32(coverage)) {
    return refusal('malformed-mask', nodeId, 'mask coverage must be a plain non-shared Float32Array');
  }
  const copy = new Float32Array(coverage);
  if (copy.length !== width * height) {
    return refusal('malformed-mask', nodeId, 'mask has the wrong coverage count');
  }
  const problem = checkMaskValues(copy);
  if (problem) return refusal('malformed-mask', nodeId, problem);
  return Object.freeze({ revision, width, height, coverage: copy });
}

const isRefusal = (value: object): value is TopologyRefusal => 'code' in value;

/** Reads a frame once into locals and checks those; the returned frame is built only from them. */
function readFrame(value: unknown): EvaluationFrame | string {
  if (typeof value !== 'object' || value === null) return 'frame must be an object';
  const { x, y, width, height } = value as EvaluationFrame;
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return 'frame origin must be integers';
  if (!isDimension(width) || !isDimension(height)) return 'frame size must be positive integers';
  if (width * height > MAX_FRAME_PIXELS) return `frame exceeds ${MAX_FRAME_PIXELS} pixels`;
  return Object.freeze({ x, y, width, height });
}

function pinUnsafe(input: PinInput): TopologyResult<TopologySnapshot> {
  if (typeof input !== 'object' || input === null) {
    return refuse([refusal('malformed', null, 'pin input is not an object')]);
  }
  // Each input field is read exactly once.
  const { document, frame: rawFrame, contents: contentTable, masks: maskTable } = input;
  const frame = readFrame(rawFrame);
  if (typeof frame === 'string') return refuse([refusal('malformed-frame', null, frame)]);
  const validated = validateTopology(document);
  if (!validated.ok) return validated;
  const topology = validated.value;
  if (
    typeof contentTable !== 'object' ||
    contentTable === null ||
    typeof maskTable !== 'object' ||
    maskTable === null
  ) {
    return refuse([refusal('malformed', null, 'contents and masks must be objects')]);
  }

  const issues: TopologyRefusal[] = [];
  const contents: Record<string, ContentRaster> = Object.create(null);
  const masks: Record<string, MaskRaster> = Object.create(null);
  for (const node of topology.document.nodes) {
    if (node.kind === 'leaf') {
      const result = pinContent(node.id, node.content, contentTable);
      if (isRefusal(result)) issues.push(result);
      else contents[node.content.contentId] = result;
    }
    if (node.mask) {
      const result = pinMask(node.id, node.mask, maskTable);
      if (isRefusal(result)) issues.push(result);
      else masks[node.mask.assetId] = result;
    }
  }
  if (issues.length > 0) return refuse(issues);

  const snapshot: TopologySnapshot = Object.freeze({ document: topology.document, frame });
  pinned.set(snapshot, Object.freeze({ topology, contents: Object.freeze(contents), masks: Object.freeze(masks) }));
  return accept(snapshot);
}

/**
 * Pins a complete, consistent input revision set: validates the document, checks every referenced raster and copies
 * it. Entries no node references are ignored and not copied. Never throws; refuses instead.
 */
export function pinTopologySnapshot(input: PinInput): TopologyResult<TopologySnapshot> {
  try {
    return pinUnsafe(input);
  } catch (error) {
    return refuse([refusal('malformed', null, `pin input could not be read: ${String(error)}`)]);
  }
}

/**
 * Which visible groups contribute (have at least one visible leaf below them through visible groups), and the
 * deepest nesting of contributing groups. Hidden subtrees and empty groups need no scratch.
 */
function planScratch(topology: ValidatedTopology): { contributes: ReadonlySet<TopologyNodeId>; levels: number } {
  const contributes = new Set<TopologyNodeId>();
  let levels = 0;
  const visit = (ids: readonly TopologyNodeId[], level: number): boolean => {
    let any = false;
    for (const id of ids) {
      const node = topology.nodesById[id];
      if (!node.visible) continue;
      if (node.kind === 'leaf') {
        any = true;
      } else if (visit(topology.childrenOf[id], level + 1)) {
        contributes.add(id);
        levels = Math.max(levels, level + 1);
        any = true;
      }
    }
    return any;
  };
  visit(topology.roots, 0);
  return { contributes, levels };
}

/** Blend modes on drawn nodes. Hidden nodes, and nodes under hidden groups, are not drawn and not checked. */
function checkCapability(topology: ValidatedTopology, contributes: ReadonlySet<TopologyNodeId>): TopologyRefusal[] {
  const issues: TopologyRefusal[] = [];
  const visit = (ids: readonly TopologyNodeId[]) => {
    for (const id of ids) {
      const node = topology.nodesById[id];
      if (!node.visible || (node.kind === 'group' && !contributes.has(id))) continue;
      if (node.blendMode !== 'source-over') {
        issues.push(
          refusal('unsupported-blend-mode', id, `blend mode '${node.blendMode}' is recorded but not evaluated in S01`)
        );
      }
      if (node.kind === 'group') visit(topology.childrenOf[id]);
    }
  };
  visit(topology.roots);
  return issues;
}

type Placement = Readonly<{ x: number; y: number }>;

/** Where a node's mask origin lands in document space. `local` is the node's own space; `parent` the one it is in. */
function maskPlacement(mask: TopologyMaskRef, local: Placement, parent: Placement): Placement {
  const base = mask.frame === 'node' ? local : parent;
  return { x: base.x + mask.origin.x, y: base.y + mask.origin.y };
}

function coverageAt(mask: TopologyMaskRef, raster: MaskRaster, at: Placement, docX: number, docY: number): number {
  const mx = docX - at.x;
  const my = docY - at.y;
  if (mx < 0 || my < 0 || mx >= raster.width || my >= raster.height) return mask.outside;
  return raster.coverage[my * raster.width + mx];
}

/**
 * The single blend step, shared by leaves and groups: premultiplied `source-over` with the source scaled by `k`.
 * `k` is `coverage * (opacity * fill)`, or exactly `opacity * fill` when there is no mask.
 */
function blendPixel(src: Float32Array, srcIndex: number, dst: Float32Array, dstIndex: number, k: number): void {
  const inverse = 1 - src[srcIndex + 3] * k;
  dst[dstIndex] = src[srcIndex] * k + dst[dstIndex] * inverse;
  dst[dstIndex + 1] = src[srcIndex + 1] * k + dst[dstIndex + 1] * inverse;
  dst[dstIndex + 2] = src[srcIndex + 2] * k + dst[dstIndex + 2] * inverse;
  dst[dstIndex + 3] = src[srcIndex + 3] * k + dst[dstIndex + 3] * inverse;
}

function render(
  state: PinnedState,
  frame: EvaluationFrame,
  contributes: ReadonlySet<TopologyNodeId>,
  frameBytes: number
): { pixels: Float32Array; surfacesAllocated: number } {
  const { topology } = state;
  const output = new Float32Array(frame.width * frame.height * 4);
  const pool: Float32Array[] = [];

  const drawLeaf = (node: TopologyLeafNode, target: Float32Array, local: Placement, parent: Placement) => {
    const raster = state.contents[node.content.contentId];
    const alpha = node.opacity * node.fill;
    const mask = node.mask;
    const maskRaster = mask ? state.masks[mask.assetId] : null;
    const maskAt = mask ? maskPlacement(mask, local, parent) : null;
    const x0 = Math.max(local.x, frame.x);
    const y0 = Math.max(local.y, frame.y);
    const x1 = Math.min(local.x + raster.width, frame.x + frame.width);
    const y1 = Math.min(local.y + raster.height, frame.y + frame.height);
    for (let docY = y0; docY < y1; docY += 1) {
      for (let docX = x0; docX < x1; docX += 1) {
        const k = mask && maskRaster && maskAt ? coverageAt(mask, maskRaster, maskAt, docX, docY) * alpha : alpha;
        const srcIndex = ((docY - local.y) * raster.width + (docX - local.x)) * 4;
        const dstIndex = ((docY - frame.y) * frame.width + (docX - frame.x)) * 4;
        blendPixel(raster.pixels, srcIndex, target, dstIndex, k);
      }
    }
  };

  const drawGroupResult = (
    node: TopologyNode,
    result: Float32Array,
    target: Float32Array,
    local: Placement,
    parent: Placement
  ) => {
    const alpha = node.opacity * node.fill;
    const mask = node.mask;
    const maskRaster = mask ? state.masks[mask.assetId] : null;
    const maskAt = mask ? maskPlacement(mask, local, parent) : null;
    for (let row = 0; row < frame.height; row += 1) {
      for (let column = 0; column < frame.width; column += 1) {
        const index = (row * frame.width + column) * 4;
        const k =
          mask && maskRaster && maskAt
            ? coverageAt(mask, maskRaster, maskAt, frame.x + column, frame.y + row) * alpha
            : alpha;
        blendPixel(result, index, target, index, k);
      }
    }
  };

  const compose = (ids: readonly TopologyNodeId[], target: Float32Array, space: Placement, level: number) => {
    for (const id of ids) {
      const node = topology.nodesById[id];
      if (!node.visible) continue;
      const local: TopologyOffset = { x: space.x + node.offset.x, y: space.y + node.offset.y };
      if (node.kind === 'leaf') {
        drawLeaf(node, target, local, space);
        continue;
      }
      if (!contributes.has(id)) continue;
      let scratch = pool[level];
      if (scratch) scratch.fill(0);
      else scratch = pool[level] = new Float32Array(frameBytes / 4);
      compose(topology.childrenOf[id], scratch, local, level + 1);
      drawGroupResult(node, scratch, target, local, space);
    }
  };

  compose(topology.roots, output, { x: 0, y: 0 }, 0);
  return { pixels: output, surfacesAllocated: pool.length };
}

function evaluateUnsafe(snapshot: TopologySnapshot, options: EvaluateOptions): TopologyResult<TopologyEvaluation> {
  const budget = options?.scratchBudgetBytes;
  if (!Number.isSafeInteger(budget) || budget < 0) {
    return refuse([refusal('malformed', null, 'scratchBudgetBytes must be a non-negative integer')]);
  }
  const state = typeof snapshot === 'object' && snapshot !== null ? pinned.get(snapshot) : undefined;
  if (!state) {
    return refuse([refusal('unpinned-snapshot', null, 'evaluate only snapshots minted by pinTopologySnapshot')]);
  }
  const { topology } = state;
  const { contributes, levels } = planScratch(topology);
  const capabilityIssues = checkCapability(topology, contributes);
  if (capabilityIssues.length > 0) return refuse(capabilityIssues);

  const frameBytes = snapshot.frame.width * snapshot.frame.height * SURFACE_BYTES_PER_PIXEL;
  const required = levels * frameBytes;
  if (required > budget) {
    return refuse([
      refusal(
        'scratch-budget-exceeded',
        null,
        `${levels} nested group level(s) need ${required} scratch bytes; the budget is ${budget}`
      ),
    ]);
  }

  const { pixels, surfacesAllocated } = render(state, snapshot.frame, contributes, frameBytes);
  return accept(
    Object.freeze({
      frame: snapshot.frame,
      pixels,
      scratch: Object.freeze({ surfacesAllocated, peakBytes: surfacesAllocated * frameBytes, budgetBytes: budget }),
    })
  );
}

/** Evaluates a pinned snapshot into a new premultiplied RGBA surface, or refuses it before writing any pixel. */
export function evaluateTopology(
  snapshot: TopologySnapshot,
  options: EvaluateOptions
): TopologyResult<TopologyEvaluation> {
  try {
    return evaluateUnsafe(snapshot, options);
  } catch (error) {
    return refuse([refusal('malformed', null, `snapshot could not be evaluated: ${String(error)}`)]);
  }
}
