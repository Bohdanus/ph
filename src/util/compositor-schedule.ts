/**
 * Compositor scheduling reference (PEWORK-209): the parts of the layer compositor that no ticket owns, as pure
 * functions and numbers a shader is checked against. Nothing in the app imports it yet; there is no WGSL here.
 * See docs/briefs/compositor-schedule.md for the findings, the decisions and what is not done.
 *
 * HALF FLOAT. Tiles are RGBA16F. `toHalf` rounds like the hardware (to nearest, ties to even), so the reference
 * compositor can store every step the way the GPU does.
 *
 * CULLING. A tile is a premultiplied RGBA array. A layer is an OCCLUDER on a tile when it is Normal blend, at
 * opacity exactly 1, not a knockout, and every alpha of its tile is exactly 1 in half float. Never "at least
 * 0.9995": the largest half below 1 is 1 - 2^-11, and a threshold there lets up to 4.9e-4 through, almost the
 * 5e-4 seam gate. With an exact occluder the culled composite is bit-identical to the full one, because over an
 * alpha of exactly 1 the backdrop is multiplied by exactly 0. The layers under the topmost occluder are culled,
 * except that a Deep knockout above still needs B_root, the bottom layer on its own.
 *
 * The layer model is flat: groups and Pass-Through entry snapshots (B_entry) are not modelled, and a knockout is
 * defined here as `out = s + (1 - a) * lerp(dst, B_root, a)`; text_13 is not in this checkout, so that is a
 * definition for the reference, not a copy of it.
 */
import { linearToOklab } from './defringe.ts';
import { acesCctDecode, acesCctEncode, buildLut3D, sampleLut3DTrilinear, type Lut3D, type Rgb } from './lut3d.ts';

// ---------------------------------------------------------------------------------------------
// Half float

/** The largest finite half. */
export const HALF_MAX = 65504;
/** The spacing of halves just below 1: the largest half under 1 is `1 - HALF_SPACING_BELOW_ONE`. */
export const HALF_SPACING_BELOW_ONE = 2 ** -11;
export const HALF_BELOW_ONE = 1 - HALF_SPACING_BELOW_ONE;

const roundHalfEven = (q: number): number => {
  const f = Math.floor(q);
  const d = q - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
};

/** The half-float value nearest to `x`: ties to even, overflow to infinity, subnormals kept; NaN stays NaN. */
export function toHalf(x: number): number {
  if (x === 0) return x;
  const magnitude = Math.abs(x);
  if (magnitude >= 65520) return x > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const exponent = Math.floor(Math.log2(magnitude));
  const quantum = 2 ** (Math.max(exponent, -14) - 10);
  const rounded = roundHalfEven(magnitude / quantum) * quantum;
  return x > 0 ? rounded : -rounded;
}

/** The value of a 16-bit half-float pattern. */
export function halfFromBits(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0x1f) return fraction === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

/** The error a culling threshold below 1 can introduce per unit of backdrop: what is left of it. */
export const cullingErrorAtThreshold = (threshold: number): number => 1 - threshold;

// ---------------------------------------------------------------------------------------------
// Tiles, layers and the reference compositor

export type BlendMode = 'normal' | 'multiply';

export type TileLayer = Readonly<{
  id: string;
  blend: BlendMode;
  /** Fill opacity, 0..1: scales the colour and alpha the layer contributes. */
  opacity: number;
  /**
   * `deep`: the layer's shape (its own alpha, not scaled by opacity) replaces what is under it with the bottom
   * layer on its own (B_root) before the layer is composited. The bottom layer itself ignores it.
   */
  knockout: 'none' | 'deep';
  /** Premultiplied RGBA of one tile, `size * size * 4` values, each exactly representable as a half. */
  pixels: Float32Array;
}>;

export type TileCoverage = 'empty' | 'partial' | 'opaque';

/**
 * `empty` when every value, colour as well as alpha, is 0 (a premultiplied pixel with alpha 0 and colour above 0
 * adds light and is not empty), `opaque` when every alpha is at least `opaqueAt` (exactly 1 by default),
 * otherwise `partial` (an alpha that is NaN is not opaque). A lower `opaqueAt` exists only to measure what a threshold costs; do not ship one.
 */
export function classifyTile(pixels: Float32Array, opaqueAt = 1): TileCoverage {
  let empty = true;
  let opaque = true;
  for (let k = 0; k < pixels.length; k++) {
    if (pixels[k] !== 0) empty = false;
    if (k % 4 === 3 && !(pixels[k]! >= opaqueAt)) opaque = false;
  }
  if (empty) return 'empty';
  return opaque ? 'opaque' : 'partial';
}

/** Whether the layer hides everything under it on this tile: exact by default, never a threshold. */
export const isOccluder = (layer: TileLayer, opaqueAt = 1): boolean =>
  layer.blend === 'normal' &&
  layer.opacity === 1 &&
  layer.knockout === 'none' &&
  classifyTile(layer.pixels, opaqueAt) === 'opaque';

export type TilePlan = Readonly<{
  /** Layers to composite, bottom to top, as indices into the stack. */
  steps: readonly number[];
  /** Layers skipped: empty on this tile, or under an occluder. */
  culled: readonly number[];
  /** The layer whose pixels a Deep knockout above needs as B_root, or null when none does. */
  root: number | null;
}>;

/**
 * Cull a stack for one tile: layers under the topmost occluder and layers that are empty on this tile are
 * skipped. The bottom layer is kept as B_root, even when culled from `steps`, if any layer that still draws is a
 * Deep knockout.
 */
export function planTile(layers: readonly TileLayer[], opaqueAt = 1): TilePlan {
  let occluder = -1;
  layers.forEach((layer, index) => {
    if (isOccluder(layer, opaqueAt)) occluder = index;
  });
  const steps: number[] = [];
  const culled: number[] = [];
  layers.forEach((layer, index) => {
    if (index < occluder || classifyTile(layer.pixels) === 'empty') culled.push(index);
    else steps.push(index);
  });
  const needsRoot = steps.some((index) => index > 0 && layers[index]!.knockout === 'deep');
  return { steps, culled, root: needsRoot ? 0 : null };
}

/** The plan that composites every layer of the stack and keeps the bottom layer as B_root. */
export const fullPlan = (layers: readonly TileLayer[]): TilePlan => ({
  steps: layers.map((_, index) => index),
  culled: [],
  root: layers.length > 0 ? 0 : null,
});

/**
 * A tile composited layer by layer, each step stored as a half like the GPU's ping-pong target. Premultiplied
 * Normal is `s + (1 - sa) * d`, Multiply is `s * (1 - ab) + d * (1 - sa) + s * d` (for alpha the same as Normal),
 * and a Deep knockout first replaces `d` by `d + shape * (B_root - d)`. With a plan whose `root` is null a knockout can only reveal nothing.
 */
export function compositeTile(
  layers: readonly TileLayer[],
  size: number,
  plan: TilePlan = fullPlan(layers)
): Float32Array {
  let out = new Float32Array(size * size * 4);
  const root = plan.root === null ? null : layers[plan.root]!;
  for (const index of plan.steps) {
    const layer = layers[index]!;
    const next = new Float32Array(out.length);
    const knocks = layer.knockout === 'deep' && layer !== root;
    const under = [0, 0, 0, 0];
    for (let p = 0; p < out.length; p += 4) {
      const shape = layer.pixels[p + 3]!;
      const sa = shape * layer.opacity;
      for (let c = 0; c < 4; c++) {
        under[c] = out[p + c]!;
        if (knocks) under[c]! += shape * ((root === null ? 0 : root.pixels[p + c]! * root.opacity) - under[c]!);
      }
      for (let c = 0; c < 4; c++) {
        const s = layer.pixels[p + c]! * layer.opacity;
        const d = under[c]!;
        const value = layer.blend === 'multiply' ? s * (1 - under[3]!) + d * (1 - sa) + s * d : s + d * (1 - sa);
        next[p + c] = toHalf(value);
      }
    }
    out = next;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Batches of layers per pass, and the Blend If halo

/** Layers composited per pass in the WebGPU design. */
export const LAYERS_PER_PASS = 8;

/** Workgroup edge, in pixels, of the compute design. */
export const WORKGROUP = 16;

/** Work done per output pixel, relative to one, when a workgroup also evaluates a halo of `halo` pixels. */
export const haloRedundancy = (halo: number, workgroup = WORKGROUP): number =>
  ((workgroup + 2 * halo) / workgroup) ** 2;

/**
 * Layer evaluations per output pixel for one pass, `blendIf[i]` being true when layer `i` of the pass is a
 * Blend If layer. A Blend If layer reads the running backdrop one pixel around its own pixel; the halo threads
 * must therefore have evaluated every layer under it, and a second Blend If layer above grows the halo again.
 * Layer `i`'s output is needed at a distance of one pixel for each Blend If layer above it, and at no distance
 * for the top of the pass. A Blend If layer in the first slot reads the previous pass's texture: no redundancy.
 */
export function passEvaluations(blendIf: readonly boolean[], workgroup = WORKGROUP): number {
  let total = 0;
  for (let i = 0; i < blendIf.length; i++) {
    let halo = 0;
    for (let j = i + 1; j < blendIf.length; j++) if (blendIf[j]) halo++;
    total += haloRedundancy(halo, workgroup);
  }
  return total;
}

/**
 * Split layers into passes of at most `size`. With `cutBeforeBlendIf` a Blend If layer always starts a pass, so
 * its halo reads a texture (option c, cheaper than a separate pass for each); without it, passes are just full.
 * Returns the layer indices of each pass, in order.
 */
export function batchLayers(blendIf: readonly boolean[], size = LAYERS_PER_PASS, cutBeforeBlendIf = true): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  blendIf.forEach((flag, index) => {
    if (current.length === size || (cutBeforeBlendIf && flag && current.length > 0)) {
      batches.push(current);
      current = [];
    }
    current.push(index);
  });
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Bytes per pixel one pass boundary costs: the RGBA16F target is written once and read once. */
export const PASS_BOUNDARY_BYTES = 16;

export type PassCost = Readonly<{
  passes: number;
  /** Layer evaluations per output pixel (the number of layers when nothing is evaluated twice). */
  evaluations: number;
  /** Texture traffic of the pass boundaries, bytes per pixel. */
  boundaryBytes: number;
}>;

export function passCost(blendIf: readonly boolean[], size = LAYERS_PER_PASS, cutBeforeBlendIf = true): PassCost {
  const batches = batchLayers(blendIf, size, cutBeforeBlendIf);
  const evaluations = batches.reduce((sum, batch) => sum + passEvaluations(batch.map((i) => blendIf[i]!)), 0);
  return { passes: batches.length, evaluations, boundaryBytes: Math.max(0, batches.length - 1) * PASS_BOUNDARY_BYTES };
}

/** The ticket's option (d): a fixed ramp width of 0.65 / 4096 in metric units, used when no gradient is known. */
export const BLEND_IF_FLOOR = 0.65 / 4096;

/**
 * Weight of a Blend If split at `threshold` for a pixel whose metric is `metric`, anti-aliased over `width`
 * metric units (the metric's gradient magnitude per pixel, or the floor when no gradient is available).
 */
export const blendIfWeight = (metric: number, threshold: number, width: number): number =>
  Math.min(1, Math.max(0, 0.5 + (metric - threshold) / Math.max(width, BLEND_IF_FLOOR)));

// ---------------------------------------------------------------------------------------------
// Adjustment fusion

export type Adjustment = Readonly<{
  name: string;
  /** True when the output depends on this pixel only. Only those can be baked into a lookup table. */
  pointwise: boolean;
  /** Linear scene-referred RGB, which may be above 1. Pointwise adjustments only. */
  apply?: (rgb: Rgb) => Rgb;
}>;

export type AdjustmentRun = Readonly<{ fused: boolean; adjustments: readonly Adjustment[] }>;

/**
 * Split a stack of adjustments into runs. A maximal run of pointwise adjustments of two or more is fused;
 * anything that reads neighbours stands alone and breaks the run.
 */
export function fuseRuns(adjustments: readonly Adjustment[]): AdjustmentRun[] {
  const runs: AdjustmentRun[] = [];
  let current: Adjustment[] = [];
  const flush = (): void => {
    if (current.length > 0) runs.push({ fused: current.length >= 2, adjustments: current });
    current = [];
  };
  for (const adjustment of adjustments) {
    if (adjustment.pointwise && adjustment.apply) current.push(adjustment);
    else {
      flush();
      runs.push({ fused: false, adjustments: [adjustment] });
    }
  }
  flush();
  return runs;
}

/** Bytes of an RGBA16F cube lattice of `size` nodes a side. */
export const lutBytes = (size: number): number => size * size * size * 4 * 2;

const chain = (run: readonly Adjustment[], rgb: Rgb): Rgb => run.reduce<Rgb>((value, a) => a.apply!(value), rgb);

/**
 * Bake a run into a lattice over the shaper space. The shaper is ACEScct, which takes scene-linear values up to
 * about 222 into 0..1, so a highlight above 1 is inside the table. Without a shaper the table covers 0..1 linear
 * and clips every highlight.
 */
export function buildFusedLut(run: readonly Adjustment[], size = 33, shaper = true): Lut3D {
  const decode = shaper ? acesCctDecode : (x: number) => x;
  const encode = shaper ? acesCctEncode : (x: number) => x;
  return buildLut3D(size, (r, g, b) => {
    const out = chain(run, [decode(r), decode(g), decode(b)]);
    return [encode(out[0]), encode(out[1]), encode(out[2])];
  });
}

/** The same lattice stored as RGBA16F: every node rounded to a half, as the GPU texture holds it. */
export const quantizeLutToHalf = (lut: Lut3D): Lut3D => ({ ...lut, data: Float32Array.from(lut.data, toHalf) });

/** Apply a baked run to a scene-linear pixel. */
export function applyFusedLut(lut: Lut3D, rgb: Rgb, shaper = true): Rgb {
  const decode = shaper ? acesCctDecode : (x: number) => x;
  const encode = shaper ? acesCctEncode : (x: number) => x;
  const sample = sampleLut3DTrilinear(lut, [encode(rgb[0]), encode(rgb[1]), encode(rgb[2])]);
  return [decode(sample[0]!), decode(sample[1]!), decode(sample[2]!)];
}

/** Distance in OKLab between two scene-linear colours. Negative components are treated as black. */
export function deltaEOk(a: Rgb, b: Rgb): number {
  const p = linearToOklab(Math.max(0, a[0]), Math.max(0, a[1]), Math.max(0, a[2]));
  const q = linearToOklab(Math.max(0, b[0]), Math.max(0, b[1]), Math.max(0, b[2]));
  return Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b);
}

/** The largest OKLab distance between a run applied one adjustment at a time and its baked table, over `samples`. */
export function fusionError(run: readonly Adjustment[], lut: Lut3D, samples: readonly Rgb[], shaper = true): number {
  let worst = 0;
  for (const rgb of samples) worst = Math.max(worst, deltaEOk(chain(run, rgb), applyFusedLut(lut, rgb, shaper)));
  return worst;
}

// ---------------------------------------------------------------------------------------------
// Bindings of the batch pass

/** Limits of a default WebGPU device, as the ticket verified them. */
export const WEBGPU_LIMITS = Object.freeze({ sampledTextures: 16, storageTextures: 4, arrayLayers: 256 });
/** The guaranteed minimum of WebGL2 `MAX_TEXTURE_IMAGE_UNITS`; the CI adapter reports 32. */
export const WEBGL2_MIN_TEXTURE_UNITS = 16;

export type PassBindingPlan = Readonly<{
  atlasBanks: number;
  stackedPageTables: number;
  maskPageTables: number;
  selectionPageTables: number;
  preStrokeTables: number;
  luts: number;
  shapers: number;
  /** The previous pass's output, sampled to start from (the ping-pong source). */
  previousOutput: number;
  /** Write-only storage textures: the pass's destination when it is a compute pass. */
  storageTextures: number;
}>;

/** What the 8-layer pass binds, by the design as the ticket lists it; these counts are an assumption about text_13. */
export const BATCH_PASS_BINDINGS: PassBindingPlan = Object.freeze({
  atlasBanks: 4,
  stackedPageTables: 1,
  maskPageTables: 1,
  selectionPageTables: 1,
  preStrokeTables: 1,
  luts: 1,
  shapers: 1,
  previousOutput: 1,
  storageTextures: 1,
});

export const sampledTextureCount = (plan: PassBindingPlan): number =>
  plan.atlasBanks +
  plan.stackedPageTables +
  plan.maskPageTables +
  plan.selectionPageTables +
  plan.preStrokeTables +
  plan.luts +
  plan.shapers +
  plan.previousOutput;

// ---------------------------------------------------------------------------------------------
// Dirty tiles

export type Rect = Readonly<{ x0: number; y0: number; x1: number; y1: number }>;

export type LayerReach = Readonly<{
  /** Pixels of neighbourhood the layer reads from what is below it (a blur radius); 0 for pointwise layers. */
  radius: number;
  /** The layer is a Blend If layer evaluated with a halo of this many pixels (option b); 0 otherwise. */
  halo?: number;
}>;

/**
 * The tiles of the output a stroke on one layer invalidates: those its rectangle touches, grown by the sum of
 * the neighbourhoods of every layer above it that reads neighbours (each reads the output of those below it,
 * so the reaches add), clamped to the document. Inclusive tile ranges. Null for a stroke with no extent (the
 * rectangle is half open, so equal corners on either axis paint nothing, whatever the reach) and for one whose
 * grown rectangle does not meet the document.
 */
export function dirtyTileRange(
  stroke: Rect,
  tileSize: number,
  above: readonly LayerReach[],
  width: number,
  height: number
): { tx0: number; ty0: number; tx1: number; ty1: number } | null {
  // A stroke with no extent in either direction painted nothing, so nothing is invalidated, however far the layers
  // above read: this is judged before the reach grows the rectangle (an empty stroke on a tile junction with a
  // halo of 1 used to become a 2 pixel one and mark four tiles). A rectangle given in either corner order is the
  // same rectangle; not-a-number coordinates fail the comparison and are nothing too.
  const sx0 = Math.min(stroke.x0, stroke.x1);
  const sy0 = Math.min(stroke.y0, stroke.y1);
  const sx1 = Math.max(stroke.x0, stroke.x1);
  const sy1 = Math.max(stroke.y0, stroke.y1);
  if (!(sx1 > sx0) || !(sy1 > sy0)) return null;
  const reach = above.reduce((sum, layer) => sum + layer.radius + (layer.halo ?? 0), 0);
  const x0 = Math.max(0, sx0 - reach);
  const y0 = Math.max(0, sy0 - reach);
  const x1 = Math.min(width, sx1 + reach);
  const y1 = Math.min(height, sy1 + reach);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return {
    tx0: Math.floor(x0 / tileSize),
    ty0: Math.floor(y0 / tileSize),
    tx1: Math.ceil(x1 / tileSize) - 1,
    ty1: Math.ceil(y1 / tileSize) - 1,
  };
}
