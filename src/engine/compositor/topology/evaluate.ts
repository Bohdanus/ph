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
 *    snapshot not minted here is refused (`unpinned-snapshot`). A caller may bound those copies with `pinBudgetBytes`:
 *    their total is known, and refused when it is over (`pin-budget-exceeded`), before the first copy.
 *  - Every refusal (document, pinning, capability, budget) is decided before the first output pixel is written; a
 *    refused evaluation allocates no surface and returns no pixels. Nothing throws and no input is mutated.
 *  - An isolated group composes its visible children, back to front, onto a cleared scratch surface. The result is
 *    then, per pixel: multiplied by mask coverage, then by `opacity * fill` (one factor), then `source-over` blended
 *    into the parent. A leaf follows the same order with its content raster as the "result".
 *  - Scratch: one frame-sized surface per nesting level of contributing groups, reused across siblings. The
 *    requirement is computed up front and refused when it exceeds `scratchBudgetBytes`. The output surface is not
 *    scratch and is not counted.
 *
 * PEWORK-116 (PH-30-S02, docs/adr/0007-clipping-and-pass-through.md) adds, for version 1.1 documents:
 *  - clip units: a base and its run of clipped siblings drawn as one unit (the clip shape is the base's alpha times
 *    its mask; the base's Fill paints only the base; the base's opacity fades the whole unit);
 *  - pass-through groups: children drawn straight into the parent's surface, then cross-faded with a snapshot of the
 *    backdrop taken before them by the group's mask and opacity.
 *  Scratch is now a stack of frame-sized surfaces whose peak is planned by a dry run of the very traversal that
 *  draws (`traverse`), so the budget check and the drawing cannot disagree. For a 1.0 document the stack peak equals
 *  the S01 nesting count and the pixels are computed by the same expressions.
 */
import { accept, refusal, refuse, validateTopology, type ValidatedTopology } from './validate.ts';
import { describeTopologyError } from './diagnostics.ts';
import type {
  TopologyContentRef,
  TopologyDocument,
  TopologyLeafNode,
  TopologyMaskRef,
  TopologyNode,
  TopologyNodeId,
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
  /**
   * The most bytes this pin may copy; absent means no limit. It counts raster copies only, one per reference (an
   * array supplied under two ids is copied twice). Evaluation's output and scratch are separate, so this does not bound
   * total memory.
   */
  pinBudgetBytes?: number;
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

/** The built-in getter itself: a caller can shadow `length` or `buffer` with an own property, but not this. */
function typedArrayGetter(key: 'buffer' | 'length' | typeof Symbol.toStringTag): (value: unknown) => unknown {
  const prototype = Object.getPrototypeOf(Float32Array.prototype) as object;
  const getter = Object.getOwnPropertyDescriptor(prototype, key)?.get;
  if (!getter) throw new Error(`typed arrays have no ${String(key)} getter`);
  return (value) => Reflect.apply(getter, value, []);
}

const typedArrayTag = typedArrayGetter(Symbol.toStringTag);
const typedArrayBuffer = typedArrayGetter('buffer');
const typedArrayLength = typedArrayGetter('length') as (value: Float32Array) => number;

/**
 * True when the value is a genuine (not a Proxy), plain (not shared, not subclassed) `Float32Array`: a shared buffer
 * could change while it is copied, and a subclass could override `length` or `buffer`.
 */
const isOwnFloat32 = (value: unknown): value is Float32Array =>
  typedArrayTag(value) === 'Float32Array' &&
  Object.getPrototypeOf(value) === Float32Array.prototype &&
  typedArrayBuffer(value) instanceof ArrayBuffer;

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

/** One referenced raster, read from the caller but not yet copied. */
type RasterSource = Readonly<{
  kind: 'content' | 'mask';
  nodeId: TopologyNodeId;
  /** The `contentId` or `assetId`. */
  key: string;
  revision: number;
  width: number;
  height: number;
  values: Float32Array;
}>;

/** Reads one leaf's content without copying it, or refuses. Reads the caller's record once (see `ownDataValue`). */
function readContent(
  nodeId: string,
  ref: TopologyContentRef,
  table: PinInput['contents']
): RasterSource | TopologyRefusal {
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
  return { kind: 'content', nodeId, key: contentId, revision, width, height, values: pixels };
}

/** Reads one node's mask without copying it, or refuses. Reads the caller's record once. */
function readMask(nodeId: string, ref: TopologyMaskRef, table: PinInput['masks']): RasterSource | TopologyRefusal {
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
  return { kind: 'mask', nodeId, key: assetId, revision, width, height, values: coverage };
}

/** Refuses a raster whose real value count is not the one its size needs. */
function checkCount(source: RasterSource): RasterSource | TopologyRefusal {
  const { kind, nodeId, key, width, height, values } = source;
  const expected = width * height * (kind === 'content' ? 4 : 1);
  if (Number.isSafeInteger(expected) && typedArrayLength(values) === expected) return source;
  return kind === 'content'
    ? refusal('malformed-content', nodeId, `content '${key}' has the wrong pixel count`)
    : refusal('malformed-mask', nodeId, 'mask has the wrong coverage count');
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
  const { document, frame: rawFrame, contents: contentTable, masks: maskTable, pinBudgetBytes: budget } = input;
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
    return refuse([refusal('malformed', null, 'pinBudgetBytes must be a non-negative integer')]);
  }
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

  const read: (RasterSource | TopologyRefusal)[] = [];
  for (const node of topology.document.nodes) {
    if (node.kind === 'leaf') read.push(readContent(node.id, node.content, contentTable));
    if (node.mask) read.push(readMask(node.id, node.mask, maskTable));
  }

  // No caller code runs from here on, so no getter can resize a buffer between this measurement and the copies.
  const sources = read.map((entry) => (isRefusal(entry) ? entry : checkCount(entry)));
  let bytes = 0;
  for (const source of sources) {
    if (!isRefusal(source)) bytes += typedArrayLength(source.values) * Float32Array.BYTES_PER_ELEMENT;
  }
  if (budget !== undefined && bytes > budget) {
    const detail = `the referenced rasters need ${bytes} bytes of copies; the budget is ${budget}`;
    return refuse([...sources.filter(isRefusal), refusal('pin-budget-exceeded', null, detail)]);
  }

  const issues: TopologyRefusal[] = [];
  const contents: Record<string, ContentRaster> = Object.create(null);
  const masks: Record<string, MaskRaster> = Object.create(null);
  for (const source of sources) {
    if (isRefusal(source)) {
      issues.push(source);
      continue;
    }
    const { kind, nodeId, key, revision, width, height, values } = source;
    const copy = new Float32Array(values);
    const problem = kind === 'content' ? checkContentValues(copy) : checkMaskValues(copy);
    if (problem) issues.push(refusal(kind === 'content' ? 'malformed-content' : 'malformed-mask', nodeId, problem));
    else if (kind === 'content') contents[key] = Object.freeze({ revision, width, height, pixels: copy });
    else masks[key] = Object.freeze({ revision, width, height, coverage: copy });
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
    return refuse([refusal('malformed', null, `pin input could not be read: ${describeTopologyError(error)}`)]);
  }
}

/**
 * Which nodes contribute pixels: a visible leaf, or a visible group with at least one contributing child that is not
 * clipped (clipped children only draw through their base, so they cannot make a group contribute on their own). Every
 * node is settled, clipped members included. Hidden subtrees and empty groups need no scratch.
 */
function contributingNodes(topology: ValidatedTopology): ReadonlySet<TopologyNodeId> {
  const contributes = new Set<TopologyNodeId>();
  const settle = (id: TopologyNodeId): boolean => {
    const node = topology.nodesById[id];
    let any = false;
    if (node.kind === 'group') {
      for (const child of topology.childrenOf[id]) {
        if (settle(child) && !topology.nodesById[child].clipped) any = true;
      }
    }
    const result = node.visible && (node.kind === 'leaf' || any);
    if (result) contributes.add(id);
    return result;
  };
  for (const id of topology.roots) settle(id);
  return contributes;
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

/** One node's mask, resolved for drawing: the ref, its pinned raster and where its origin lands. */
type ResolvedMask = Readonly<{ ref: TopologyMaskRef; raster: MaskRaster; at: Placement }> | null;

/**
 * The traversal shared by planning and rendering. With `dry` set it touches no pixels: it only records the deepest
 * scratch stack (`peak`) and the blend-mode capability refusals of every node that would be drawn, in drawing order.
 * Planning and drawing therefore cannot disagree about which surfaces are needed (ADR 0007, "Scratch").
 *
 * Surfaces form a stack: `depth` is the number of surfaces live at the moment. An isolated group takes one for its
 * result; a pass-through group takes one for its backdrop snapshot unless its cross-fade factor is exactly 1 without a
 * mask; a clip unit takes one for its clipped stack, plus one for its base's result when the base is a group.
 * Surfaces at one depth are reused (cleared) by later siblings.
 */
function traverse(
  state: PinnedState,
  frame: EvaluationFrame,
  contributes: ReadonlySet<TopologyNodeId>,
  dry: boolean,
  plannedSurfaces: number
): { pixels: Float32Array; peak: number; capability: TopologyRefusal[] } {
  const { topology } = state;
  const pixelCount = frame.width * frame.height;
  const output = dry ? new Float32Array(0) : new Float32Array(pixelCount * 4);
  const pool: Float32Array[] = [];
  const capability: TopologyRefusal[] = [];
  let peak = 0;

  const acquire = (depth: number): Float32Array => {
    peak = Math.max(peak, depth + 1);
    if (dry) return output;
    if (depth >= plannedSurfaces) throw new Error(`scratch depth ${depth} exceeds the planned ${plannedSurfaces}`);
    const existing = pool[depth];
    if (existing) {
      existing.fill(0);
      return existing;
    }
    return (pool[depth] = new Float32Array(pixelCount * 4));
  };

  const checkBlend = (node: TopologyNode) => {
    if (dry && node.blendMode !== 'source-over') {
      capability.push(
        refusal('unsupported-blend-mode', node.id, `blend mode '${node.blendMode}' is recorded but not evaluated`)
      );
    }
  };

  const resolveMask = (node: TopologyNode, local: Placement, parent: Placement): ResolvedMask =>
    node.mask
      ? { ref: node.mask, raster: state.masks[node.mask.assetId], at: maskPlacement(node.mask, local, parent) }
      : null;

  const drawLeaf = (node: TopologyLeafNode, target: Float32Array, local: Placement, parent: Placement) => {
    const raster = state.contents[node.content.contentId];
    const alpha = node.opacity * node.fill;
    const mask = resolveMask(node, local, parent);
    const x0 = Math.max(local.x, frame.x);
    const y0 = Math.max(local.y, frame.y);
    const x1 = Math.min(local.x + raster.width, frame.x + frame.width);
    const y1 = Math.min(local.y + raster.height, frame.y + frame.height);
    for (let docY = y0; docY < y1; docY += 1) {
      for (let docX = x0; docX < x1; docX += 1) {
        const k = mask ? coverageAt(mask.ref, mask.raster, mask.at, docX, docY) * alpha : alpha;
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
    const mask = resolveMask(node, local, parent);
    for (let row = 0; row < frame.height; row += 1) {
      for (let column = 0; column < frame.width; column += 1) {
        const index = (row * frame.width + column) * 4;
        const k = mask ? coverageAt(mask.ref, mask.raster, mask.at, frame.x + column, frame.y + row) * alpha : alpha;
        blendPixel(result, index, target, index, k);
      }
    }
  };

  /**
   * Pass-through cross-fade (ADR 0007): `target = before * (1 - k) + target * k` per channel (exact at k = 0 and
   * k = 1, so the no-snapshot path at k = 1 is bit-identical to this one), with
   * `k = coverage * (opacity * fill)`, or exactly `opacity * fill` without a mask. `before` is the backdrop snapshot
   * taken before the children were drawn straight into `target`.
   */
  const crossFade = (
    node: TopologyNode,
    before: Float32Array,
    target: Float32Array,
    local: Placement,
    parent: Placement
  ) => {
    const alpha = node.opacity * node.fill;
    const mask = resolveMask(node, local, parent);
    for (let row = 0; row < frame.height; row += 1) {
      for (let column = 0; column < frame.width; column += 1) {
        const index = (row * frame.width + column) * 4;
        const k = mask ? coverageAt(mask.ref, mask.raster, mask.at, frame.x + column, frame.y + row) * alpha : alpha;
        for (let channel = 0; channel < 4; channel += 1) {
          target[index + channel] = before[index + channel] * (1 - k) + target[index + channel] * k;
        }
      }
    }
  };

  /**
   * One clip unit (ADR 0007): the base `B` and its clipped stack `T` (drawn members composed by the ordinary rules on
   * a cleared surface). Per pixel, with `r` the base's result (its raster, or its isolated group result), `m` its mask
   * coverage, `f` its Fill and `o` its opacity:
   *   a  = r.alpha * m             (exactly r.alpha without a mask)  the clip shape: Fill and opacity do not shape it
   *   kb = m * f                   (exactly f without a mask)        the base's own paint factor
   *   u  = t * a + (r * kb) * (1 - t.alpha)                          per channel, alpha included
   *   dst = u * o + dst * (1 - u.alpha * o)                          the unit blends with the base's opacity
   */
  const drawUnit = (
    base: TopologyNode,
    baseResult: Float32Array | null,
    stack: Float32Array,
    target: Float32Array,
    local: Placement,
    parent: Placement
  ) => {
    const opacity = base.opacity;
    const fill = base.fill;
    const mask = resolveMask(base, local, parent);
    let source: Float32Array;
    let sourceWidth: number;
    let originX: number;
    let originY: number;
    let x0: number;
    let y0: number;
    let x1: number;
    let y1: number;
    if (base.kind === 'leaf') {
      const raster = state.contents[base.content.contentId];
      source = raster.pixels;
      sourceWidth = raster.width;
      originX = local.x;
      originY = local.y;
      x0 = Math.max(local.x, frame.x);
      y0 = Math.max(local.y, frame.y);
      x1 = Math.min(local.x + raster.width, frame.x + frame.width);
      y1 = Math.min(local.y + raster.height, frame.y + frame.height);
    } else {
      source = baseResult as Float32Array;
      sourceWidth = frame.width;
      originX = frame.x;
      originY = frame.y;
      x0 = frame.x;
      y0 = frame.y;
      x1 = frame.x + frame.width;
      y1 = frame.y + frame.height;
    }
    for (let docY = y0; docY < y1; docY += 1) {
      for (let docX = x0; docX < x1; docX += 1) {
        const s = ((docY - originY) * sourceWidth + (docX - originX)) * 4;
        const d = ((docY - frame.y) * frame.width + (docX - frame.x)) * 4;
        const coverage = mask ? coverageAt(mask.ref, mask.raster, mask.at, docX, docY) : 1;
        const shape = mask ? source[s + 3] * coverage : source[s + 3];
        const paint = mask ? coverage * fill : fill;
        const keep = 1 - stack[d + 3];
        const u0 = stack[d] * shape + source[s] * paint * keep;
        const u1 = stack[d + 1] * shape + source[s + 1] * paint * keep;
        const u2 = stack[d + 2] * shape + source[s + 2] * paint * keep;
        const u3 = stack[d + 3] * shape + source[s + 3] * paint * keep;
        const inverse = 1 - u3 * opacity;
        target[d] = u0 * opacity + target[d] * inverse;
        target[d + 1] = u1 * opacity + target[d + 1] * inverse;
        target[d + 2] = u2 * opacity + target[d + 2] * inverse;
        target[d + 3] = u3 * opacity + target[d + 3] * inverse;
      }
    }
  };

  const drawNode = (node: TopologyNode, target: Float32Array, space: Placement, depth: number) => {
    checkBlend(node);
    const local: Placement = { x: space.x + node.offset.x, y: space.y + node.offset.y };
    if (node.kind === 'leaf') {
      if (!dry) drawLeaf(node, target, local, space);
      return;
    }
    if (node.isolation === 'isolated') {
      const scratch = acquire(depth);
      compose(topology.childrenOf[node.id], scratch, local, depth + 1);
      if (!dry) drawGroupResult(node, scratch, target, local, space);
      return;
    }
    // Pass-through: no snapshot is needed when the cross-fade factor is exactly 1 everywhere.
    const needsBackdrop = node.mask !== null || node.opacity * node.fill !== 1;
    const before = needsBackdrop ? acquire(depth) : null;
    if (before && !dry) before.set(target);
    compose(topology.childrenOf[node.id], target, local, needsBackdrop ? depth + 1 : depth);
    if (before && !dry) crossFade(node, before, target, local, space);
  };

  const drawClipUnit = (
    base: TopologyNode,
    members: readonly TopologyNode[],
    target: Float32Array,
    space: Placement,
    depth: number
  ) => {
    checkBlend(base);
    const local: Placement = { x: space.x + base.offset.x, y: space.y + base.offset.y };
    let next = depth;
    let baseResult: Float32Array | null = null;
    if (base.kind === 'group') {
      // Validation refuses a pass-through base, so a group base is isolated.
      baseResult = acquire(next);
      next += 1;
      compose(topology.childrenOf[base.id], baseResult, local, next);
    }
    const stack = acquire(next);
    next += 1;
    for (const member of members) drawNode(member, stack, space, next);
    if (!dry) drawUnit(base, baseResult, stack, target, local, space);
  };

  const compose = (ids: readonly TopologyNodeId[], target: Float32Array, space: Placement, depth: number) => {
    for (const id of ids) {
      const node = topology.nodesById[id];
      // A clipped node is drawn by its base's unit; a non-contributing base takes its whole run with it.
      if (node.clipped || !contributes.has(id)) continue;
      const run = topology.clipRunOf[id];
      const members = run
        ? run.filter((member) => contributes.has(member)).map((member) => topology.nodesById[member])
        : [];
      if (members.length === 0) drawNode(node, target, space, depth);
      else drawClipUnit(node, members, target, space, depth);
    }
  };

  compose(topology.roots, output, { x: 0, y: 0 }, 0);
  return { pixels: output, peak, capability };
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
  const contributes = contributingNodes(state.topology);
  const plan = traverse(state, snapshot.frame, contributes, true, 0);
  if (plan.capability.length > 0) return refuse(plan.capability);

  const frameBytes = snapshot.frame.width * snapshot.frame.height * SURFACE_BYTES_PER_PIXEL;
  const required = plan.peak * frameBytes;
  if (required > budget) {
    return refuse([
      refusal(
        'scratch-budget-exceeded',
        null,
        `${plan.peak} scratch surface(s) need ${required} scratch bytes; the budget is ${budget}`
      ),
    ]);
  }

  const { pixels, peak: surfacesAllocated } = traverse(state, snapshot.frame, contributes, false, plan.peak);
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
    return refuse([refusal('malformed', null, `snapshot could not be evaluated: ${describeTopologyError(error)}`)]);
  }
}
