/**
 * PEWORK-114 (PH-30-S01): the CPU reference evaluator for isolated groups and masks.
 *
 * WHY. Before a GPU or tiled compositor implements groups, the semantics need one small, exact, deterministic
 * reference that tests and later back ends can be compared with. This is it: premultiplied RGBA `Float32Array`
 * surfaces in [0, 1], `source-over` only, integer offsets only. It is not wired into the app.
 *
 * CONTRACT (frozen in docs/adr/0006-layer-topology-and-isolated-groups.md).
 *  - Input is one frozen snapshot: the document, the evaluation frame, and every referenced content raster and mask
 *    asset with its revision. Each leaf's content revision and each mask revision must equal the snapshot's, for
 *    every node (hidden ones too): a snapshot is a complete, consistent revision set or it is refused.
 *  - Every refusal (document, pinning, capability, budget) is decided before the first pixel is written; a refused
 *    evaluation allocates no surface and returns no pixels. Nothing throws and no input is mutated.
 *  - An isolated group composes its visible children, back to front, onto a cleared scratch surface. The result is
 *    then, per pixel: multiplied by mask coverage, then by `opacity * fill` (one factor), then `source-over` blended
 *    into the parent. A leaf follows the same order with its content raster as the "result".
 *  - Scratch: one frame-sized surface per nesting level of contributing groups, reused across siblings. The
 *    requirement is computed up front and refused when it exceeds `scratchBudgetBytes`. The output surface is not
 *    scratch and is not counted.
 */
import { accept, refusal, refuse, validateTopology, type ValidatedTopology } from './validate.ts';
import type {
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

export type TopologySnapshot = Readonly<{
  document: unknown;
  frame: EvaluationFrame;
  contents: Readonly<Record<string, ContentRaster>>;
  masks: Readonly<Record<string, MaskRaster>>;
}>;

export type EvaluateOptions = Readonly<{ scratchBudgetBytes: number }>;

export type TopologyEvaluation = Readonly<{
  frame: EvaluationFrame;
  /** Premultiplied RGBA, `frame.width * frame.height * 4` values, owned by the caller. */
  pixels: Float32Array;
  scratch: Readonly<{ surfacesAllocated: number; peakBytes: number; budgetBytes: number }>;
}>;

/**
 * Builds a snapshot whose object graph (not the pixel arrays, which JavaScript cannot freeze) is frozen. The tables
 * are copied, so later changes to the caller's records do not reach the snapshot.
 */
export function pinTopologySnapshot(input: {
  document: unknown;
  frame: EvaluationFrame;
  contents: Readonly<Record<string, ContentRaster>>;
  masks: Readonly<Record<string, MaskRaster>>;
}): TopologySnapshot {
  const contents: Record<string, ContentRaster> = Object.create(null);
  for (const [id, raster] of Object.entries(input.contents)) contents[id] = Object.freeze({ ...raster });
  const masks: Record<string, MaskRaster> = Object.create(null);
  for (const [id, raster] of Object.entries(input.masks)) masks[id] = Object.freeze({ ...raster });
  return Object.freeze({
    document: input.document,
    frame: Object.freeze({ ...input.frame }),
    contents: Object.freeze(contents),
    masks: Object.freeze(masks),
  });
}

const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);
const isDimension = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** True when the array is a plain (not shared) `Float32Array`: a shared buffer could change during evaluation. */
const isOwnFloat32 = (value: unknown): value is Float32Array =>
  value instanceof Float32Array && value.buffer instanceof ArrayBuffer;

function checkContent(id: string, raster: ContentRaster): string | null {
  if (!Object.isFrozen(raster)) return 'content record is not frozen';
  if (!isDimension(raster.width) || !isDimension(raster.height)) return 'content size must be positive integers';
  if (!isOwnFloat32(raster.pixels)) return 'content pixels must be a non-shared Float32Array';
  if (raster.pixels.length !== raster.width * raster.height * 4) return `content '${id}' has the wrong pixel count`;
  const pixels = raster.pixels;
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

function checkMask(raster: MaskRaster): string | null {
  if (!Object.isFrozen(raster)) return 'mask record is not frozen';
  if (!isDimension(raster.width) || !isDimension(raster.height)) return 'mask size must be positive integers';
  if (!isOwnFloat32(raster.coverage)) return 'mask coverage must be a non-shared Float32Array';
  if (raster.coverage.length !== raster.width * raster.height) return 'mask has the wrong coverage count';
  for (let index = 0; index < raster.coverage.length; index += 1) {
    const value = raster.coverage[index];
    if (!(value >= 0 && value <= 1)) return `coverage at ${index} is outside [0, 1]`;
  }
  return null;
}

function checkPins(topology: ValidatedTopology, snapshot: TopologySnapshot): TopologyRefusal[] {
  const issues: TopologyRefusal[] = [];
  for (const node of topology.document.nodes) {
    if (node.kind === 'leaf') {
      const { contentId, revision } = node.content;
      const raster = hasOwn(snapshot.contents, contentId) ? snapshot.contents[contentId] : undefined;
      if (!raster) {
        issues.push(refusal('missing-content', node.id, `content '${contentId}' is not in the snapshot`));
      } else if (raster.revision !== revision) {
        issues.push(
          refusal('stale-content', node.id, `content '${contentId}' is at ${raster.revision}, node pins ${revision}`)
        );
      } else {
        const problem = checkContent(contentId, raster);
        if (problem) issues.push(refusal('malformed-content', node.id, problem));
      }
    }
    if (node.mask) {
      const { assetId, revision } = node.mask;
      const raster = hasOwn(snapshot.masks, assetId) ? snapshot.masks[assetId] : undefined;
      if (!raster) {
        issues.push(refusal('dangling-mask', node.id, `mask '${assetId}' is not in the snapshot`));
      } else if (raster.revision !== revision) {
        issues.push(
          refusal('stale-mask', node.id, `mask '${assetId}' is at ${raster.revision}, node pins ${revision}`)
        );
      } else {
        const problem = checkMask(raster);
        if (problem) issues.push(refusal('malformed-mask', node.id, problem));
      }
    }
  }
  return issues;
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
  topology: ValidatedTopology,
  snapshot: TopologySnapshot,
  contributes: ReadonlySet<TopologyNodeId>,
  frameBytes: number
): { pixels: Float32Array; surfacesAllocated: number } {
  const { frame } = snapshot;
  const output = new Float32Array(frame.width * frame.height * 4);
  const pool: Float32Array[] = [];

  const drawLeaf = (node: TopologyLeafNode, target: Float32Array, local: Placement, parent: Placement) => {
    const raster = snapshot.contents[node.content.contentId];
    const alpha = node.opacity * node.fill;
    const mask = node.mask;
    const maskRaster = mask ? snapshot.masks[mask.assetId] : null;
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
    const maskRaster = mask ? snapshot.masks[mask.assetId] : null;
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

function checkFrame(frame: unknown): string | null {
  if (typeof frame !== 'object' || frame === null || !Object.isFrozen(frame)) return 'frame must be a frozen object';
  const { x, y, width, height } = frame as EvaluationFrame;
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return 'frame origin must be integers';
  if (!isDimension(width) || !isDimension(height)) return 'frame size must be positive integers';
  if (width * height > MAX_FRAME_PIXELS) return `frame exceeds ${MAX_FRAME_PIXELS} pixels`;
  return null;
}

function evaluateUnsafe(snapshot: TopologySnapshot, options: EvaluateOptions): TopologyResult<TopologyEvaluation> {
  const budget = options?.scratchBudgetBytes;
  if (!Number.isSafeInteger(budget) || budget < 0) {
    return refuse([refusal('malformed', null, 'scratchBudgetBytes must be a non-negative integer')]);
  }
  if (
    typeof snapshot !== 'object' ||
    snapshot === null ||
    !Object.isFrozen(snapshot) ||
    typeof snapshot.contents !== 'object' ||
    snapshot.contents === null ||
    !Object.isFrozen(snapshot.contents) ||
    typeof snapshot.masks !== 'object' ||
    snapshot.masks === null ||
    !Object.isFrozen(snapshot.masks)
  ) {
    return refuse([refusal('snapshot-not-frozen', null, 'snapshot and its content and mask tables must be frozen')]);
  }
  const frameProblem = checkFrame(snapshot.frame);
  if (frameProblem) return refuse([refusal('malformed-frame', null, frameProblem)]);

  const validated = validateTopology(snapshot.document);
  if (!validated.ok) return validated;
  const topology = validated.value;

  const pinIssues = checkPins(topology, snapshot);
  if (pinIssues.length > 0) return refuse(pinIssues);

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

  const { pixels, surfacesAllocated } = render(topology, snapshot, contributes, frameBytes);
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
