/**
 * PEWORK-303 (S-I1b): a PURE memory plan for one Smudge v2 stroke over a layer that can GROW, so an admission step can
 * charge the buffers `smudgeV2` really holds at once before it builds them. It allocates nothing, reads no pixel, keeps
 * no state, and changes no behaviour: it is not wired into `smudgeV2.ts`, the ledger or any tool.
 *
 * WHAT `smudgeV2` ALLOCATES (src/tools/smudgeV2.ts, the full path). With `S` = the layer's RGBA8 bytes (retained: it is
 * the caller's `source`, alive for the whole call), `W` = the work canvas, `R` = the region read-back:
 *   1. work canvas    : ONE canvas covering the union of the layer and the working region          -> S + W
 *   2. region readback: `getImageData` of the region (RGBA8, `R` bytes)                             -> + R
 *   3. composite      : Sample All Layers only. `sampleRegionFromComposite` builds a region-size canvas and reads it
 *                       back, so `R` more canvas bytes and `R` more data bytes are live                -> + 2R
 *   4. pickup engine  : `applySmudgePickupToRegion` decodes the region to a Float32 premultiplied raster (16 bytes per
 *                       region pixel). `smudgeDabs` then holds a SECOND region-size Float32 raster for the whole call:
 *                       the frozen pickup snapshot (`data.slice()`, no pickupSource is passed) or, with Sample All
 *                       Layers, the decoded composite raster. Plus the `touched` mask (1 byte per pixel) and the per-dab
 *                       `previous`/`next` Float32 buffers, each (ceil(diameter) + 4)^2 * 4 floats, whatever the region
 *                       is (a tiny region with a 1500 px brush still costs ~72 MB)             -> + 33P + brush
 *   5. output         : the final layer canvas. It is the SAME canvas as the work canvas only when the final bounds
 *                       equal the union exactly (`sameAsWork`); otherwise it is a second canvas of the final size,
 *                       built while the work canvas is still referenced                                -> + O
 *   6. identity late  : a stroke that turns out to change nothing (`dirty === false`) answers with a layer-size copy
 *                       WHILE the work canvas and the read-backs are still in scope                    -> + S-size
 * No phase is assumed to have released an earlier one: the garbage collector is not a plan, so the scratch of an earlier
 * phase stays counted in every later phase (cumulative). The peak is the largest cumulative phase total.
 *
 * KINDS (a stroke is never silently an identity unless it is PROVEN one):
 *   'identity'    : no region (the stroke is the identity), or a region wholly outside the layer with no Finger
 *                   Painting and no Sample All Layers (the PEWORK-282 guard): only a layer-size copy is built.
 *   'no-growth'   : geometric: the union equals the layer, so the layer cannot grow and the output reuses the work canvas.
 *                   It is NOT a no-effect claim: the work canvas, read-back, engine scratch and output are still charged.
 *   'planned'     : the union is larger than the layer; the layer MAY grow. Without a caller-proven `finalBounds` the
 *                   output is bounded by a full second union-size canvas.
 *   'unsupported' : the working region is over the engine's pixel budget, so the real code takes the version-1 renderer.
 *                   Nothing is charged and nothing here says that path is correct (flagged for the Smudge/history owner).
 *   'over-budget' : the caller supplied `budgetBytes` and the additional peak exceeds it. Carries the whole plan.
 *   'invalid'     : malformed input or unrepresentable arithmetic (`overflow`), with a code. Never a plan.
 *
 * BUDGET. `budgetBytes` is the caller's own limit on the ADDITIONAL peak (peak minus the retained source, which the caller
 * already admitted). No default, no guessed production cap, no fallback policy: whether to refuse, queue or fall back is
 * the integration owner's decision.
 *
 * NOT CHARGED (stated, not hidden): the dab list and its region-local copy (they grow with stroke LENGTH, in objects
 * rather than bytes this planner can derive), the texture-preserving split (`preserveTexture` is forced off by smudgeV2),
 * browser/GPU copies and canvas overhead beyond the RGBA8 product. Arithmetic uses the PEWORK-274 checked helpers.
 */
import {
  LedgerError,
  checkedAdd,
  checkedBytes,
  checkedMul,
  rgba8Bytes,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { SMUDGE_MAX_DIAMETER } from '../util/smudge-engine.ts';
import { SMUDGE_PICKUP_MAX_REGION_PIXELS } from './smudgePickup.ts';

/** `sampled`/`carried` (2 x 4 Float32) and the four 4-float Float64 weight arrays that `smudgeDabs` allocates per call. */
const BRUSH_SMALL_BYTES = 2 * 4 * 4 + 4 * 4 * 8;

export type GrowthRect = Readonly<{ x: number; y: number; width: number; height: number }>;
/** Inclusive layer-local bounds of the final layer, when the caller has proven them. */
export type FinalBounds = Readonly<{ left: number; top: number; right: number; bottom: number }>;

export type GrowthPlanInput = Readonly<{
  /** The layer, in layer-local pixels `[0, width) x [0, height)`. */
  layer: Readonly<{ width: number; height: number }>;
  /** `planSmudgeV2`'s working region in the same frame (it may be negative), or `null` when the stroke is the identity. */
  region: GrowthRect | null;
  sampleAllLayers: boolean;
  fingerPainting: boolean;
  /** The brush diameter in px as `smudgeDabs` receives it (clamped to [1, 1500] there, so it is clamped the same way here). */
  diameter: number;
  /** The caller's limit on the additional peak, in bytes. Absent: no limit is applied. */
  budgetBytes?: number;
  /** The final layer bounds if proven (for example from a replay); absent: an upper bound is charged. */
  finalBounds?: FinalBounds;
}>;

export type PhaseName =
  | 'work-canvas'
  | 'region-readback'
  | 'composite-sample'
  | 'pickup-engine'
  | 'output'
  | 'identity-late'
  | 'identity-copy';

export type PlanPhase = Readonly<{ name: PhaseName; totalBytes: number }>;

export type InvalidCode =
  | 'not-an-object'
  | 'invalid-layer'
  | 'invalid-region'
  | 'invalid-flags'
  | 'invalid-diameter'
  | 'unreadable-input'
  | 'invalid-budget'
  | 'invalid-final-bounds'
  | 'overflow';

type PlanCommon = Readonly<{
  layerBytes: number;
  phases: readonly PlanPhase[];
  peakPhase: PhaseName;
  /** Largest cumulative phase total, retained source included. */
  peakBytes: number;
  /** `peakBytes` minus the retained source: what this stroke newly allocates at its peak. */
  additionalPeakBytes: number;
  notCharged: readonly string[];
}>;

export type UnionRect = Readonly<{
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}>;

export type GrowthPlan =
  | (PlanCommon & Readonly<{ kind: 'identity'; reason: 'no-region' | 'region-outside-layer' }>)
  | (PlanCommon &
      Readonly<{
        kind: 'no-growth' | 'planned';
        /** `[left, right) x [top, bottom)` in layer-local pixels: the layer joined with the working region. */
        union: UnionRect;
        regionBytes: number;
        workBytes: number;
        /** `proven-reused`: the output is the work canvas. `proven-separate`: a second canvas of the final size. `bounded`: an upper bound was charged. */
        outputCanvas: 'proven-reused' | 'proven-separate' | 'bounded';
      }>);

export type GrowthPlanResult =
  | GrowthPlan
  | Readonly<{ kind: 'unsupported'; code: 'legacy-fallback-oversized-region'; regionPixels: number; limit: number }>
  | Readonly<{ kind: 'over-budget'; budgetBytes: number; needed: number; shortBytes: number; plan: GrowthPlan }>
  | Readonly<{ kind: 'invalid'; code: InvalidCode; message: string }>;

const NOT_CHARGED = Object.freeze([
  'dab list and its region-local copy (grow with stroke length)',
  'texture-preserving split (forced off by smudgeV2)',
  'browser, GPU and canvas overhead beyond RGBA8 bytes',
]);

const invalid = (code: InvalidCode, message: string): GrowthPlanResult => ({ kind: 'invalid', code, message });
const isSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isPositiveInt = (v: unknown): v is number => isSafeInt(v) && v > 0;

/** A signed safe-integer sum or `overflow`: the checked helpers are unsigned, so signed endpoints are guarded here. */
function signedAdd(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new LedgerError('overflow', `${a} + ${b} is not a safe integer`);
  return sum;
}
const signedSub = (a: number, b: number): number => signedAdd(a, -b);

function phase(name: PhaseName, totalBytes: number): PlanPhase {
  return { name, totalBytes };
}

function finish(
  common: Omit<PlanCommon, 'peakPhase' | 'peakBytes' | 'additionalPeakBytes' | 'notCharged'>,
  source: number
) {
  let peak = common.phases[0];
  for (const p of common.phases) if (p.totalBytes > peak.totalBytes) peak = p;
  return {
    ...common,
    peakPhase: peak.name,
    peakBytes: peak.totalBytes,
    additionalPeakBytes: peak.totalBytes - source,
    notCharged: NOT_CHARGED,
  } satisfies PlanCommon;
}

/** Plan one stroke. Pure and total: every bad input is an `invalid` result, never an exception. */
export function planSmudgeGrowth(input: GrowthPlanInput): GrowthPlanResult {
  try {
    return planGrowth(input);
  } catch (error) {
    return invalid('unreadable-input', error instanceof Error ? error.message : 'input could not be read');
  }
}

function planGrowth(input: GrowthPlanInput): GrowthPlanResult {
  if (typeof input !== 'object' || input === null) return invalid('not-an-object', 'input must be an object');
  const { layer, region, sampleAllLayers, fingerPainting, diameter, budgetBytes, finalBounds } = input;
  if (typeof layer !== 'object' || layer === null || !isPositiveInt(layer.width) || !isPositiveInt(layer.height)) {
    return invalid('invalid-layer', 'layer width and height must be positive safe integers');
  }
  if (typeof sampleAllLayers !== 'boolean' || typeof fingerPainting !== 'boolean') {
    return invalid('invalid-flags', 'sampleAllLayers and fingerPainting must be booleans');
  }
  if (typeof diameter !== 'number' || !Number.isFinite(diameter) || diameter <= 0) {
    return invalid('invalid-diameter', 'diameter must be a positive finite number');
  }
  if (budgetBytes !== undefined) {
    try {
      checkedBytes(budgetBytes, 'budgetBytes');
    } catch {
      return invalid('invalid-budget', 'budgetBytes must be a non-negative safe integer');
    }
  }
  if (region !== null) {
    if (
      typeof region !== 'object' ||
      !isSafeInt(region.x) ||
      !isSafeInt(region.y) ||
      !isPositiveInt(region.width) ||
      !isPositiveInt(region.height)
    ) {
      return invalid('invalid-region', 'region must be null or integer x/y with positive integer width/height');
    }
  }

  try {
    const layerBytes = rgba8Bytes(layer.width, layer.height);

    const identityPlan = (reason: 'no-region' | 'region-outside-layer'): GrowthPlanResult => {
      const common = finish(
        { layerBytes, phases: [phase('identity-copy', checkedAdd(layerBytes, layerBytes))] },
        layerBytes
      );
      return withBudget({ kind: 'identity', reason, ...common }, budgetBytes);
    };

    if (region === null) return identityPlan('no-region');

    const regionPixels = checkedMul(region.width, region.height);
    // Decided before any allocation in smudgeV2: a region over the engine budget is rendered by the version-1 renderer.
    if (regionPixels > SMUDGE_PICKUP_MAX_REGION_PIXELS) {
      return {
        kind: 'unsupported',
        code: 'legacy-fallback-oversized-region',
        regionPixels,
        limit: SMUDGE_PICKUP_MAX_REGION_PIXELS,
      };
    }

    // The PEWORK-282 guard: wholly outside, half-open on both sides, and nothing to carry in.
    const regionRight = signedAdd(region.x, region.width);
    const regionBottom = signedAdd(region.y, region.height);
    const outside = regionRight <= 0 || region.x >= layer.width || regionBottom <= 0 || region.y >= layer.height;
    if (!sampleAllLayers && !fingerPainting && outside) return identityPlan('region-outside-layer');

    // Union of the layer and the region, half-open `[left, right) x [top, bottom)`.
    const left = Math.min(0, region.x);
    const top = Math.min(0, region.y);
    const right = Math.max(layer.width, regionRight);
    const bottom = Math.max(layer.height, regionBottom);
    const unionWidth = signedSub(right, left);
    const unionHeight = signedSub(bottom, top);
    const union: UnionRect = { left, top, right, bottom, width: unionWidth, height: unionHeight };
    const workBytes = rgba8Bytes(unionWidth, unionHeight);
    const regionBytes = rgba8Bytes(region.width, region.height);
    // The union always contains the layer, so equal dimensions mean the union IS the layer (left and top are 0).
    const noGrowth = unionWidth === layer.width && unionHeight === layer.height;

    // Final output size.
    let outputCanvas: 'proven-reused' | 'proven-separate' | 'bounded';
    let outputBytes: number;
    if (finalBounds !== undefined) {
      // Validated on every full path, including no-growth (where only the layer's own bounds can be valid).
      const fb = finalBounds;
      const ok =
        typeof fb === 'object' &&
        fb !== null &&
        isSafeInt(fb.left) &&
        isSafeInt(fb.top) &&
        isSafeInt(fb.right) &&
        isSafeInt(fb.bottom) &&
        fb.left <= 0 &&
        fb.top <= 0 &&
        fb.right >= layer.width - 1 &&
        fb.bottom >= layer.height - 1 &&
        fb.left >= left &&
        fb.top >= top &&
        fb.right <= right - 1 &&
        fb.bottom <= bottom - 1;
      if (!ok) {
        return invalid('invalid-final-bounds', 'finalBounds must contain the layer and lie inside the union');
      }
      const finalWidth = signedAdd(signedSub(fb.right, fb.left), 1);
      const finalHeight = signedAdd(signedSub(fb.bottom, fb.top), 1);
      if (finalWidth === unionWidth && finalHeight === unionHeight) {
        outputCanvas = 'proven-reused';
        outputBytes = 0;
      } else {
        outputCanvas = 'proven-separate';
        outputBytes = rgba8Bytes(finalWidth, finalHeight);
      }
    } else if (noGrowth) {
      outputCanvas = 'proven-reused'; // final bounds = layer bounds = work bounds
      outputBytes = 0;
    } else {
      outputCanvas = 'bounded'; // may or may not equal the work canvas: charge a full second union-size canvas
      outputBytes = workBytes;
    }

    // Cumulative phases: nothing is assumed freed.
    const floatBytes = checkedMul(regionPixels, 16);
    const compositeBytes = sampleAllLayers ? checkedMul(regionBytes, 2) : 0;
    // Raster (16P) + second raster (16P: snapshot, or the composite pickup raster) + touched mask (P) + brush buffers.
    // The same 33P with and without Sample All Layers; the extra Sample All cost is the composite canvas and read-back.
    const brushSide = checkedAdd(
      // diameter > 0 is validated, so ceil() is already >= 1 (the engine's lower clamp of 1 changes nothing here).
      Math.ceil(Math.min(SMUDGE_MAX_DIAMETER, diameter)),
      4
    );
    const brushBytes = checkedAdd(checkedMul(checkedMul(brushSide, brushSide), 32), BRUSH_SMALL_BYTES);
    const engineBytes = checkedAdd(checkedAdd(checkedMul(floatBytes, 2), regionPixels), brushBytes);
    const afterWork = checkedAdd(layerBytes, workBytes);
    const afterReadback = checkedAdd(afterWork, regionBytes);
    const afterComposite = checkedAdd(afterReadback, compositeBytes);
    const afterEngine = checkedAdd(afterComposite, engineBytes);
    const phases: PlanPhase[] = [
      phase('work-canvas', afterWork),
      phase('region-readback', afterReadback),
      ...(sampleAllLayers ? [phase('composite-sample', afterComposite)] : []),
      phase('pickup-engine', afterEngine),
      phase('output', checkedAdd(afterEngine, outputBytes)),
      // dirty === false: a layer-size copy while the work canvas and everything above are still in scope.
      phase('identity-late', checkedAdd(afterEngine, layerBytes)),
    ];
    const common = finish({ layerBytes, phases }, layerBytes);
    return withBudget(
      { kind: noGrowth ? 'no-growth' : 'planned', union, regionBytes, workBytes, outputCanvas, ...common },
      budgetBytes
    );
  } catch (error) {
    if (error instanceof LedgerError) {
      return invalid(error.code === 'overflow' ? 'overflow' : 'invalid-layer', error.message);
    }
    throw error;
  }
}

function withBudget(plan: GrowthPlan, budgetBytes: number | undefined): GrowthPlanResult {
  if (budgetBytes === undefined || plan.additionalPeakBytes <= budgetBytes) return plan;
  return {
    kind: 'over-budget',
    budgetBytes,
    needed: plan.additionalPeakBytes,
    shortBytes: plan.additionalPeakBytes - budgetBytes,
    plan,
  };
}
