// Goes to: src/tools/__tests__/smudge-preview-session.reference.test.ts
// Registration: none (a src/ test; no REVIEWED / BUDGETED / Windows skip-map entry is needed).
// Runtime: about 1 s. Longer run: SMUDGE_REVIEW_SEEDS=240 npx vitest run src/tools/__tests__/smudge-preview-session.reference.test.ts
// Kills V01 V07 E10: damage that is the same on the resumed side and on the full side, which an equality test between
// the two cannot see. Also pins the layer-coordinate rounding of a hard whole-pixel rim, which the renderer before
// PEWORK-1403 did not give (the rim test fails on that renderer).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { createSmudgePreviewSession, type SmudgePreviewSession } from '../smudge-preview-session.ts';
import { applySmudgePickupToRegion, type PixelRect, type SmudgePickupToolArgs } from '../smudgePickup.ts';
import { planSmudgeV2, smudgeRetentionForStrength, smudgeTool } from '../smudgeV2.ts';

/**
 * PEWORK-1403: every other test in this family compares the resumed preview with the FULL render, which runs the
 * same engine. This file compares both with a small reference written from the engine's documented model: float64,
 * one dab and one texel at a time, no window, no resumed state, no shared code. It covers normal, darken and
 * lighten, Preserve Alpha, Finger Painting, and pickup from the layer or from a composite. It takes the dab centres
 * and the working region from the planner, so the spline is an input here and not under test.
 */
type Raster = { width: number; height: number; pixels: Uint8ClampedArray };
type MockCtx = CanvasRenderingContext2D;

/** An `OffscreenCanvas` with real integer-offset copies; reads outside it are transparent, as in a browser. */
class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx = createPixelCanvasContext(this);
    const copy = (from: Raster, to: Raster, atX: number, atY: number) => {
      // A browser resamples a fractional offset; here it is rounded, which is all the cases below need.
      const dx = Math.round(atX);
      const dy = Math.round(atY);
      const left = Math.max(0, dx);
      const right = Math.min(to.width, dx + from.width);
      if (right <= left) return;
      for (let y = Math.max(0, dy); y < Math.min(to.height, dy + from.height); y++) {
        const start = ((y - dy) * from.width + left - dx) * 4;
        to.pixels.set(from.pixels.subarray(start, start + (right - left) * 4), (y * to.width + left) * 4);
      }
    };
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown, dx = 0, dy = 0) =>
      copy(source as Raster, this, dx, dy)) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation((x: number, y: number, w: number, h: number) => {
      const out = { width: w, height: h, pixels: new Uint8ClampedArray(w * h * 4) };
      copy(this, out, -x, -y);
      return { data: out.pixels, width: w, height: h, colorSpace: 'srgb' } as ImageData;
    });
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) =>
      copy({ width: image.width, height: image.height, pixels: image.data }, this, x, y)) as MockCtx['putImageData']);
    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Transparent holes, faint pixels and opaque pixels, so that every alpha regime is met. */
const noise = (width: number, height: number, seed: number): Raster => {
  const random = mulberry32(seed);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const roll = random();
    const alpha =
      roll < 0.15 ? 0 : roll < 0.3 ? 1 + Math.floor(random() * 60) : roll < 0.7 ? 255 : 30 + Math.floor(random() * 226);
    if (alpha === 0) continue;
    for (let channel = 0; channel < 3; channel++) pixels[i + channel] = Math.floor(random() * 256);
    pixels[i + 3] = alpha;
  }
  return { width, height, pixels };
};

// ---------------------------------------------------------------------------------------------------------------
// The reference.
// ---------------------------------------------------------------------------------------------------------------
const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toSrgb = (v: number) => {
  if (!(v > 0)) return 0;
  if (v >= 1) return 1;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
};

/** Straight sRGB8 bytes to premultiplied linear float64. */
const decode = (bytes: Uint8ClampedArray): Float64Array => {
  const out = new Float64Array(bytes.length);
  for (let p = 0; p < bytes.length; p += 4) {
    const a = bytes[p + 3] / 255;
    for (let c = 0; c < 3; c++) out[p + c] = toLinear(bytes[p + c] / 255) * a;
    out[p + 3] = a;
  }
  return out;
};

const catmull = (t: number): number[] => [
  0.5 * (-t * t * t + 2 * t * t - t),
  0.5 * (3 * t * t * t - 5 * t * t + 2),
  0.5 * (-3 * t * t * t + 4 * t * t + t),
  0.5 * (t * t * t - t * t),
];

/**
 * Monotone-clamped Catmull-Rom sample of the point `(i0 + fx, j0 + fy)`; reads past the image take the nearest edge
 * texel. The integer base and the fraction are separate arguments on purpose: the sampler is discontinuous at an
 * integer phase, so how a coordinate is split is part of the model.
 */
const sampleAt = (
  img: Float64Array,
  w: number,
  h: number,
  i0: number,
  j0: number,
  fx: number,
  fy: number
): number[] => {
  const wx = catmull(fx);
  const wy = catmull(fy);
  const at = (i: number, j: number, c: number) =>
    img[(Math.min(h - 1, Math.max(0, j)) * w + Math.min(w - 1, Math.max(0, i))) * 4 + c];
  const out = [0, 0, 0, 0];
  for (let c = 0; c < 4; c++) {
    let sum = 0;
    for (let tj = 0; tj < 4; tj++) {
      for (let ti = 0; ti < 4; ti++) sum += at(i0 - 1 + ti, j0 - 1 + tj, c) * wx[ti] * wy[tj];
    }
    const centre = [at(i0, j0, c), at(i0 + 1, j0, c), at(i0, j0 + 1, c), at(i0 + 1, j0 + 1, c)];
    out[c] = Math.min(Math.max(sum, Math.min(...centre)), Math.max(...centre));
  }
  const a = Math.min(1, Math.max(0, out[3]));
  return [Math.min(a, Math.max(0, out[0])), Math.min(a, Math.max(0, out[1])), Math.min(a, Math.max(0, out[2])), a];
};

const tipAlpha = (distance: number, radius: number, hardness: number): number => {
  if (!(distance < radius)) return 0;
  const core = radius * (hardness / 100);
  if (distance <= core) return 1;
  const falloff = radius - core;
  return falloff > 0 ? 0.5 * (1 + Math.cos((Math.PI * (distance - core)) / falloff)) : 1;
};

/** The Strength slider as a retention per reference travel (a half-life curve), and whether 100 never fades. */
const strengthOf = (slider: number) => {
  if (slider >= 100) return { retention: 1, infinite: true };
  if (slider <= 0) return { retention: 0, infinite: false };
  const u = slider / 100;
  return { retention: Math.pow(0.5, 1 / Math.max((10 * u * u) / (1 - u + 0.025), 0.01)), infinite: false };
};

const foregroundOf = (hex: string): number[] => {
  const v = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? '000000';
  return [0, 2, 4].map((i) => toLinear(parseInt(v.slice(i, i + 2), 16) / 255)).concat([1]);
};

type Plan = NonNullable<ReturnType<typeof planSmudgeV2>>;
type Composite = { raster: Raster; x: number; y: number };

/** The region bytes after the stroke, and which pixels a dab wrote. */
const smudgeRegion = (
  regionBytes: Uint8ClampedArray,
  pickupBytes: Uint8ClampedArray | null,
  plan: Plan,
  args: SmudgePickupToolArgs
): { bytes: Uint8ClampedArray; touched: Uint8Array } => {
  const { region, dabs } = plan;
  const { width: w, height: h } = region;
  const out = Uint8ClampedArray.from(regionBytes);
  const touched = new Uint8Array(w * h);
  const { retention, infinite } = strengthOf(args.strength);
  const canvas = decode(regionBytes);
  const frozen = decode(pickupBytes ?? regionBytes);
  const diameter = plan.diameter;
  const radius = diameter / 2;
  const S = Math.ceil(diameter) + 4;
  const C = (S - 1) / 2;
  const unit = 0.05 * diameter;
  const fg = foregroundOf(args.color ?? '#000000');
  const mode = args.mode ?? 'normal';
  let held: Float64Array | null = null;
  let count = 0;
  for (const dab of dabs) {
    if (!Number.isFinite(dab.x) || !Number.isFinite(dab.y)) continue;
    const first = count === 0;
    count += 1;
    const keep = first ? 0 : infinite || !(dab.step > 0) ? 1 : Math.pow(Math.min(retention, 0.9995), dab.step / unit);
    const startMix = first && args.fingerPainting === true ? retention : 0;
    // The carried buffer: brush texel (i, j) is the canvas point dab + (i - C, j - C), read from the frozen raster.
    const buffer = new Float64Array(S * S * 4);
    const ox = dab.x - C;
    const oy = dab.y - C;
    const bx = Math.floor(ox);
    const by = Math.floor(oy);
    for (let j = 0; j < S; j++) {
      for (let i = 0; i < S; i++) {
        const s = sampleAt(frozen, w, h, bx + i - region.x, by + j - region.y, ox - bx, oy - by);
        for (let c = 0; c < 4; c++) {
          const carried = first || !held ? s[c] : keep * held[(j * S + i) * 4 + c] + (1 - keep) * s[c];
          buffer[(j * S + i) * 4 + c] = startMix > 0 ? (1 - startMix) * carried + startMix * fg[c] : carried;
        }
      }
    }
    held = buffer;
    if (first && !(startMix > 0)) continue; // a plain click only picks up
    const travel = first ? 1 : dab.step / unit;
    if (!(travel > 0)) continue;
    const px = C - dab.x;
    const py = C - dab.y;
    const dbx = Math.floor(px);
    const dby = Math.floor(py);
    for (let y = Math.ceil(dab.y - radius); y <= Math.floor(dab.y + radius); y++) {
      for (let x = Math.ceil(dab.x - radius); x <= Math.floor(dab.x + radius); x++) {
        const col = x - region.x;
        const row = y - region.y;
        if (col < 0 || row < 0 || col >= w || row >= h) continue;
        const coverage = tipAlpha(Math.hypot(x - dab.x, y - dab.y), radius, plan.hardness);
        if (!(coverage > 0)) continue;
        const weight = coverage >= 1 ? 1 : 1 - Math.pow(1 - coverage, travel);
        if (!(weight > 0)) continue;
        const t = sampleAt(buffer, S, S, x + dbx, y + dby, px - dbx, py - dby);
        const p = (row * w + col) * 4;
        const dst = [canvas[p], canvas[p + 1], canvas[p + 2], canvas[p + 3]];
        const sa = t[3];
        const target = [t[0], t[1], t[2]];
        if (mode !== 'normal' && dst[3] > 1e-4 && sa > 1e-4) {
          const pick = mode === 'darken' ? Math.min : Math.max;
          for (let c = 0; c < 3; c++) target[c] = pick(dst[c] / dst[3], t[c] / sa) * sa;
        }
        const mixed = [0, 1, 2].map((c) => dst[c] + (target[c] - dst[c]) * weight);
        mixed.push(dst[3] + (sa - dst[3]) * weight);
        if (args.preserveAlpha === true) {
          if (mixed[3] > 1e-4) {
            const k = dst[3] / mixed[3];
            for (let c = 0; c < 3; c++) mixed[c] *= k;
            mixed[3] = dst[3];
          } else for (let c = 0; c < 4; c++) mixed[c] = dst[c];
        }
        const a = Math.min(1, Math.max(0, mixed[3]));
        for (let c = 0; c < 3; c++) canvas[p + c] = Math.min(a, Math.max(0, mixed[c]));
        canvas[p + 3] = a;
        touched[row * w + col] = 1;
      }
    }
  }
  for (let pixel = 0; pixel < w * h; pixel++) {
    if (!touched[pixel]) continue;
    const p = pixel * 4;
    const a = Math.min(1, Math.max(0, canvas[p + 3]));
    const alphaByte = Math.round(a * 255);
    if (!(a > 1e-4) || alphaByte === 0) out.fill(0, p, p + 4);
    else {
      for (let c = 0; c < 3; c++) out[p + c] = Math.round(toSrgb(canvas[p + c] / a) * 255);
      out[p + 3] = alphaByte;
    }
  }
  return { bytes: out, touched };
};

const regionOf = (source: Raster, region: PixelRect, origin = { x: 0, y: 0 }): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(region.width * region.height * 4);
  for (let row = 0; row < region.height; row++) {
    for (let col = 0; col < region.width; col++) {
      const x = region.x + col - origin.x;
      const y = region.y + row - origin.y;
      if (x < 0 || y < 0 || x >= source.width || y >= source.height) continue;
      const from = (y * source.width + x) * 4;
      out.set(source.pixels.subarray(from, from + 4), (row * region.width + col) * 4);
    }
  }
  return out;
};

/** The whole result of a stroke, in the shape `smudgeTool` returns: the layer raster after growth. */
const reference = (layer: Raster, args: SmudgePickupToolArgs, composite?: Composite): Raster => {
  const plan = planSmudgeV2(args, layer.width, layer.height);
  if (!plan) return layer;
  const { region } = plan;
  const bounds = args.layerBounds!;
  const pickup = composite
    ? regionOf(composite.raster, region, { x: composite.x - bounds.x, y: composite.y - bounds.y })
    : null;
  const run = smudgeRegion(regionOf(layer, region), pickup, plan, args);
  if (!run.touched.some((flag) => flag === 1)) return layer;
  // The layer grows to the pixels outside it that the stroke left visible, and keeps its own pixels where they were.
  let gl = Infinity;
  let gt = Infinity;
  let gr = -Infinity;
  let gb = -Infinity;
  for (let row = 0; row < region.height; row++) {
    for (let col = 0; col < region.width; col++) {
      const x = region.x + col;
      const y = region.y + row;
      if (x >= 0 && y >= 0 && x < layer.width && y < layer.height) continue;
      if (run.bytes[(row * region.width + col) * 4 + 3] === 0) continue;
      gl = Math.min(gl, x);
      gt = Math.min(gt, y);
      gr = Math.max(gr, x);
      gb = Math.max(gb, y);
    }
  }
  const grew = gr >= gl;
  const fl = grew ? Math.min(0, gl) : 0;
  const ft = grew ? Math.min(0, gt) : 0;
  const fw = (grew ? Math.max(layer.width - 1, gr) : layer.width - 1) - fl + 1;
  const fh = (grew ? Math.max(layer.height - 1, gb) : layer.height - 1) - ft + 1;
  const pixels = new Uint8ClampedArray(fw * fh * 4);
  for (let y = 0; y < layer.height; y++) {
    pixels.set(layer.pixels.subarray(y * layer.width * 4, (y + 1) * layer.width * 4), ((y - ft) * fw - fl) * 4);
  }
  for (let row = 0; row < region.height; row++) {
    for (let col = 0; col < region.width; col++) {
      const x = region.x + col - fl;
      const y = region.y + row - ft;
      if (x < 0 || y < 0 || x >= fw || y >= fh) continue;
      const from = (row * region.width + col) * 4;
      pixels.set(run.bytes.subarray(from, from + 4), (y * fw + x) * 4);
    }
  }
  return { width: fw, height: fh, pixels };
};

// ---------------------------------------------------------------------------------------------------------------
// The harness.
// ---------------------------------------------------------------------------------------------------------------
type Scene = { layer: Raster; composite?: Composite };

const render = (scene: Scene, args: SmudgePickupToolArgs, smudgePreview?: SmudgePreviewSession): Raster => {
  const [canvas] = smudgeTool({
    bitmap: scene.layer as unknown as ImageBitmap,
    size: { width: scene.layer.width, height: scene.layer.height },
    ...(scene.composite
      ? {
          documentSample: {
            bitmap: scene.composite.raster as unknown as ImageBitmap,
            x: scene.composite.x,
            y: scene.composite.y,
          },
        }
      : {}),
    ...(smudgePreview ? { smudgePreview } : {}),
  })(args);
  const { width, height, pixels } = canvas as unknown as PixelCanvas;
  return { width, height, pixels };
};

/** Largest per-channel difference, or `Infinity` for a different size. The reference rounds in float64, the engine in float32. */
const distance = (a: Raster, b: Raster): number => {
  if (a.width !== b.width || a.height !== b.height) return Infinity;
  let worst = 0;
  for (let i = 0; i < a.pixels.length; i++) worst = Math.max(worst, Math.abs(a.pixels[i] - b.pixels[i]));
  return worst;
};

const stroke = (
  points: { x: number; y: number }[],
  extra: Partial<SmudgePickupToolArgs> = {}
): SmudgePickupToolArgs => ({
  toolName: 'smudge',
  algorithm: 2,
  size: 12,
  hardness: 40,
  strength: 80,
  mode: 'normal',
  fingerPainting: false,
  color: '#3366cc',
  points,
  ...extra,
});

const SEEDS = Number(process.env.SMUDGE_REVIEW_SEEDS ?? 24);

/** One seeded gesture: whole-pixel hard tips on even seeds (rims on pixel centres), free-hand soft tips on odd ones. */
const gesture = (seed: number) => {
  const random = mulberry32(seed * 7919);
  const int = (n: number) => Math.floor(random() * n);
  const grid = seed % 2 === 0;
  const width = 6 + int(30);
  const height = 6 + int(30);
  const composite = seed % 4 === 1;
  const documentBounds = { x: 0, y: 0, width: 90, height: 80 };
  // A layer right of the document origin and the window it needs can start left of the layer: region origins below 0.
  const layerBounds = { x: int(40), y: int(30), width, height };
  const extra: Partial<SmudgePickupToolArgs> = {
    size: grid ? [2, 5, 6, 12][int(4)] : [1, 3, 9.5, 14][int(4)],
    hardness: grid ? 100 : [0, 35, 70][int(3)],
    strength: [1, 25, 60, 85, 99, 100][int(6)],
    mode: (['normal', 'darken', 'lighten'] as const)[seed % 3],
    fingerPainting: random() < 0.4,
    color: ['#3366cc', '#ff0000', '#ffffff'][int(3)],
    sampleAllLayers: composite,
    preserveAlpha: seed % 5 === 0,
    layerBounds,
    documentBounds,
    clipToDocument: seed % 3 !== 0,
  };
  const scene: Scene = {
    layer: noise(width, height, seed),
    ...(composite
      ? { composite: { raster: noise(documentBounds.width, documentBounds.height, seed + 500), x: 0, y: 0 } }
      : {}),
  };
  const snap = (v: number) => (grid ? Math.round(v) : v);
  const points = [{ x: snap(random() * width), y: snap(random() * height) }];
  for (let i = 0; i < 4; i++) {
    const last = points[points.length - 1];
    const kind = random();
    if (kind < 0.12) points.push({ ...last });
    else if (kind < 0.25) points.push({ x: snap(random() * 90 - 30), y: snap(random() * 90 - 30) });
    else points.push({ x: snap(last.x + random() * 20 - 10), y: snap(last.y + random() * 20 - 10) });
  }
  return { scene, extra, points };
};

let session: SmudgePreviewSession;

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
  session = createSmudgePreviewSession();
});
afterEach(() => {
  session.release();
  vi.unstubAllGlobals();
});

describe('Smudge preview against an independent reference', () => {
  it('the full render and the resumed preview both match it on seeded strokes', () => {
    let checked = 0;
    let changed = 0;
    let worstFull = 0;
    let worstResumed = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { scene, extra, points } = gesture(seed);
      const own = createSmudgePreviewSession();
      for (let count = 1; count <= points.length; count++) {
        const args = stroke(points.slice(0, count), extra);
        const resumed = render(scene, args, own);
        // The reference is slow, so it judges the second move and the last; the resumed state is built on every move.
        if (count !== 2 && count !== points.length) continue;
        const full = render(scene, args);
        const expected = reference(scene.layer, args, scene.composite);
        worstFull = Math.max(worstFull, distance(full, expected));
        worstResumed = Math.max(worstResumed, distance(resumed, expected));
        if (distance(full, scene.layer) > 0) changed += 1;
        checked += 1;
      }
      own.release();
    }
    // Not vacuous: most checked strokes really changed pixels.
    expect(checked).toBe(SEEDS * 2);
    expect(changed).toBeGreaterThan(checked / 3);
    // A float32 / float64 rounding flip is one level; anything larger means a different model.
    expect(worstFull).toBeLessThanOrEqual(1);
    expect(worstResumed).toBeLessThanOrEqual(1);
  });

  it.each([
    [0, 0],
    [0.5, 0],
    [0, 0.5],
  ])('hands a composite at offset (%s, %s) to the session only when it sits on whole pixels', (dx, dy) => {
    // Reading a rectangle of a composite that sits between pixels rounds by the rectangle read, so a preview that
    // grew its window could round differently from the full render. `smudgeV2` therefore keeps no state then.
    const { scene, extra, points } = gesture(5);
    const shifted: Scene = { ...scene, composite: { ...scene.composite!, x: dx, y: dy } };
    let offered = 0;
    const spy: SmudgePreviewSession = {
      render: () => {
        offered += 1;
        return 'unsupported';
      },
      release: () => undefined,
      stats: () => ({ dabsRun: 0, resumed: 0, rebuilt: 0, residentBytes: 0, peakBytes: 0 }),
    };
    for (let count = 2; count <= points.length; count++) {
      const args = stroke(points.slice(0, count), extra);
      expect(distance(render(shifted, args, spy), render(shifted, args))).toBe(0);
    }
    expect(offered > 0).toBe(dx === 0 && dy === 0);
  });

  it('puts the rim of a hard whole-pixel tip where the layer-coordinate model puts it, with a window that starts left of the layer', () => {
    // A layer inside a larger document, so the stroke's window starts left of and above the layer (a negative region
    // origin). A hard tip centred on whole pixels has its rim exactly on pixel centres, where one rounding decides a
    // whole pixel. The renderer before this card shifted every dab by the window origin and rounded some of these rims
    // the other way; the model here, like the resumed preview, does not depend on the window.
    let checked = 0;
    for (const size of [2, 3, 4, 5, 6, 8]) {
      for (const side of [8, 12]) {
        for (const [x0, y0, x1, y1] of [
          [1, 3, 5, 3],
          [2, 2, 6, 4],
          [1, 1, 7, 5],
          [3, 4, 3, 1],
          [0, 0, 6, 0],
        ]) {
          const pixels = new Uint8ClampedArray(side * side * 4);
          for (let y = 0; y < side; y++) {
            for (let x = 0; x < side; x++) {
              pixels.set([(37 * x + 11 * y) % 256, (91 * y + 5 * x) % 256, 150, 255], (y * side + x) * 4);
            }
          }
          const layer = { width: side, height: side, pixels };
          const args = stroke(
            [
              { x: x0, y: y0 },
              { x: x1, y: y1 },
            ],
            {
              size,
              hardness: 100,
              strength: 80,
              color: '#000000',
              layerBounds: { x: 5, y: 5, width: side, height: side },
              documentBounds: { x: 0, y: 0, width: 60, height: 60 },
              clipToDocument: true,
            }
          );
          const plan = planSmudgeV2(args, side, side)!;
          expect(plan.region.x < 0 && plan.region.y < 0).toBe(true);
          const label = `size ${size} layer ${side} from ${x0},${y0} to ${x1},${y1}`;
          expect(distance(render({ layer }, args), reference(layer, args)), label).toBeLessThanOrEqual(1);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(60);
  });

  it('gives a stroke the same pixels over any window of the layer, including one that starts left of it', () => {
    // Dabs stay in layer coordinates and the raster carries its own origin. Shifting each dab into the window instead
    // rounds it differently for every window and moves whole rim pixels of a hard whole-pixel tip.
    let compared = 0;
    for (let seed = 2; seed <= 2 * SEEDS; seed += 2) {
      const { scene, extra, points } = gesture(seed);
      const args = stroke(points, extra);
      const plan = planSmudgeV2(args, scene.layer.width, scene.layer.height);
      if (!plan) continue;
      const wide = {
        ...plan,
        region: {
          x: plan.region.x - 9,
          y: plan.region.y - 7,
          width: plan.region.width + 14,
          height: plan.region.height + 12,
        },
      };
      const engineArgs = {
        ...args,
        infiniteCarry: smudgeRetentionForStrength(args.strength).infinite,
        preserveTexture: false,
      };
      const small = regionOf(scene.layer, plan.region);
      const large = regionOf(scene.layer, wide.region);
      applySmudgePickupToRegion(small, plan, engineArgs);
      applySmudgePickupToRegion(large, wide, engineArgs);
      // Pixels at least 8 from the small window's edge only: the pickup reads a few texels out, and a window that
      // clips them answers with the nearest edge texel.
      for (let row = 8; row < plan.region.height - 8; row++) {
        for (let col = 8; col < plan.region.width - 8; col++) {
          const a = (row * plan.region.width + col) * 4;
          const b =
            ((row + plan.region.y - wide.region.y) * wide.region.width + col + plan.region.x - wide.region.x) * 4;
          compared += 1;
          const mine = Array.from(small.subarray(a, a + 4));
          const theirs = Array.from(large.subarray(b, b + 4));
          if (mine.join() !== theirs.join())
            expect({ seed, col, row, pixel: mine }).toEqual({ seed, col, row, pixel: theirs });
        }
      }
    }
    expect(compared).toBeGreaterThan(200);
  });
});
