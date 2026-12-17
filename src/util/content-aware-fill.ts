/**
 * Content-aware fill reference: generalized PatchMatch with coarse-to-fine voting on RGBA 8-bit
 * buffers.
 *
 * Dependency-free and CPU-only. It is a REFERENCE implementation: it favours being obviously
 * correct, deterministic and testable over speed. It is not wired into any tool, store or worker,
 * and nothing here claims an interactive frame rate. See docs/CONTENT-AWARE-FILL.md.
 *
 * SOURCES (to be confirmed against the papers, see the brief):
 *  - Barnes, Shechtman, Finkelstein, Goldman, "PatchMatch: A Randomized Correspondence Algorithm
 *    for Structural Image Editing", SIGGRAPH 2009. Source of the nearest-neighbour field (NNF),
 *    scan-order propagation and the halving-radius random search.
 *  - Barnes, Shechtman, Goldman, Finkelstein, "The Generalized PatchMatch Correspondence
 *    Algorithm", ECCV 2010. Source of searching over rotation, scale and mirror in addition to
 *    translation.
 *  - Wexler, Shechtman, Irani, "Space-Time Completion of Video", TPAMI 2007. Source of the
 *    alternation "find the NNF, then replace every hole pixel by the weighted vote of all patches
 *    that cover it", run coarse to fine over an image pyramid.
 *
 * SEARCH SPACE. A source state for a target patch centred on hole pixel p is
 * (cx, cy, theta, scale, mirror). A target patch offset d = (dx, dy) in -r..r maps to the source
 * position c + s * R(theta) * (mirror ? -dx : dx, dy). Translation costs two degrees of freedom,
 * rotation and scale add two, mirror is a discrete flag. With rotation, scale and mirror all
 * disabled (the default) every state is exactly (integer cx, integer cy, 0, 1, 0): a pure
 * translation search with no interpolation. Transformed positions are sampled bilinearly.
 *
 * PATCH DISTANCE. Oklab, unit weights: dL^2 + da^2 + db^2 + dAlpha^2 (alpha in 0..1), averaged over
 * the target patch pixels that count. A target pixel that is KNOWN (outside the hole) has weight 1.
 * A hole pixel has weight `holeWeight` (default 0), so a patch on the fill boundary is compared on
 * known pixels only. A patch lying entirely inside the hole has no known pixel and falls back to
 * comparing the current estimates of the hole pixels with weight 1.
 *
 * SAMPLING AREA. A source patch is admissible only if EVERY pixel its footprint can touch is
 * inside the image, outside the hole, allowed by `include` (when given), not in `exclude` and not
 * within `samplingMargin` of the hole. Exclusion wins over inclusion. The footprint is the
 * integer bounding box of the transformed patch (one extra pixel for bilinear taps), tested with a
 * summed-area table, so a transformed patch is judged conservatively and a value read for voting
 * can never come from a pixel outside the sampling area. If no admissible source patch exists the
 * fill is refused with `CafError('empty-sampling-area')`. The patch radius is first reduced (down
 * to 0) so tiny images still have one admissible source patch.
 *
 * PYRAMID. Level 0 is the input. Each coarser level halves the size (ceil) with a box filter of the
 * known pixels in Oklab. A coarse pixel is a hole if ANY of its fine pixels is, and an admissible
 * source if ALL of its fine pixels are, so coarse levels are conservative on both counts. The
 * coarsest hole is initialised by onion-peeling (repeated 8-neighbour averages of known pixels);
 * finer levels inherit the coarse NNF (c_fine = 2 c + 0.5 + M (t - 0.5), re-validated, random
 * fallback) and the coarse colours (nearest).
 *
 * VOTING. After each search sweep every hole pixel becomes the weighted mean (in Oklab, alpha
 * separately) of the values predicted for it by every hole patch that covers it. A patch's weight
 * is exp(-D / (2 sigma^2)) with D its distance and sigma^2 the 75th percentile of D over the hole
 * (floored), after Wexler et al.
 *
 * DETERMINISM. Single-threaded, canonical raster scan order (reversed on odd iterations), a
 * 32-bit PCG generator (RXS-M-XS output, integer arithmetic only) seeded from `seed` and the
 * level index, no Map/Set iteration, no time or Math.random. The same input and options give the
 * same bytes on a given engine. Exactness across engines is not claimed (Math.exp / pow / cbrt /
 * sin / cos are implementation-defined); replay does not need it because the accepted result is
 * stored as content.
 *
 * OUTPUT. A fresh RGBA buffer that starts as a copy of the input; only pixels whose hole value is
 * non-zero are written. Every other byte is bit-exact.
 *
 * MEMORY (bounded, see `estimateCafMemory`). Roughly `CAF_BYTES_PER_PIXEL` bytes per source pixel
 * for the pyramid, the NNF and the vote accumulator, computed from the typed arrays allocated
 * below, not from a heap measurement. Sources above `CAF_MAX_PIXELS` are refused unless the
 * caller raises `maxPixels`.
 */

/** Sources larger than this many pixels are refused (`CafError` code `too-large`). Placeholder pending measurement. */
export const CAF_MAX_PIXELS = 2_097_152;

/**
 * Upper-bound arithmetic from the allocations in this file: finest level 16 (Oklab+alpha floats)
 * + 2 (hole, valid) + 4 (summed-area table) + 21 (NNF: x, y, theta, scale float32, mirror u8,
 * dist float32) + 20 (vote accumulator) + 4 (admissible-centre list), times 4/3 for the pyramid,
 * plus the output copy (4) and the caller-visible masks. Rounded up. Not measured.
 */
export const CAF_BYTES_PER_PIXEL = 96;

export type CafErrorCode = 'invalid-input' | 'too-large' | 'empty-sampling-area';

export class CafError extends Error {
  readonly code: CafErrorCode;
  constructor(code: CafErrorCode, message: string) {
    super(message);
    this.name = 'CafError';
    this.code = code;
  }
}

export interface CafImage {
  readonly data: Uint8ClampedArray | Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface CafOptions {
  /** PRNG seed (uint32). Default 1. */
  seed?: number;
  /** Patch radius r; patches are (2r+1)^2. Default 3, clamped so one source patch fits. */
  patchRadius?: number;
  /** Search sweeps (each followed by a vote) per pyramid level. Default 4. */
  iterations?: number;
  /** Maximum number of pyramid levels. Default 8 (auto-limited by image and hole size). 1 = single scale. */
  levels?: number;
  /** Weight of hole pixels inside a patch's distance (0..1). Default 0. */
  holeWeight?: number;
  /** Search rotation. Default false. */
  allowRotation?: boolean;
  /** Largest absolute rotation in radians. Default Math.PI. */
  maxRotation?: number;
  /** Search scale. Default false. */
  allowScale?: boolean;
  /** Smallest scale (0 < min <= 1). Default 0.75. */
  minScale?: number;
  /** Largest scale (>= 1). Default 4/3. */
  maxScale?: number;
  /** Search horizontal mirror (applied before rotation). Default false. */
  allowMirror?: boolean;
  /** width*height; non-zero pixels MAY be sampled. When omitted the whole image may be sampled. */
  include?: Uint8Array;
  /** width*height; non-zero pixels are NEVER sampled. Wins over `include`. */
  exclude?: Uint8Array;
  /** Pixels (Chebyshev) around the hole that are never sampled. Default 0. */
  samplingMargin?: number;
  /** Refuse sources larger than this many pixels. Default `CAF_MAX_PIXELS`. */
  maxPixels?: number;
}

/** Finest-level nearest-neighbour field; entries are meaningful only at hole pixels. */
export interface CafNnf {
  readonly width: number;
  readonly height: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly theta: Float32Array;
  readonly scale: Float32Array;
  readonly mirror: Uint8Array;
}

export interface CafLevelStats {
  width: number;
  height: number;
  holePixels: number;
  iterations: number;
  /** Mean patch distance over the hole at level entry (random at the coarsest level, inherited elsewhere). */
  initialEnergy: number;
  /** Mean best distance reached by the last search sweep (before its vote). */
  searchEnergy: number;
  /** Mean patch distance over the hole after the last vote. */
  finalEnergy: number;
  /**
   * Patch-distance evaluations (admissible candidates only) made by the search sweeps of this
   * level. The energy passes (level entry, inside every vote, level exit) are diagnostics and are
   * not counted.
   */
  distanceEvaluations: number;
  /** distanceEvaluations / (holePixels * iterations). */
  evaluationsPerPixelPerIteration: number;
}

export interface CafResult {
  image: { data: Uint8ClampedArray; width: number; height: number };
  /** Number of hole pixels written. */
  filled: number;
  nnf: CafNnf;
  /** Coarsest level first. */
  levels: CafLevelStats[];
  /** Patch radius actually used. */
  patchRadius: number;
}

// --- PRNG -------------------------------------------------------------------------------------

/** 32-bit PCG (pcg_oneseq_32 state, RXS-M-XS output). Integer arithmetic only. */
export class Pcg32 {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
    this.nextU32();
  }
  nextU32(): number {
    const old = this.state;
    this.state = (Math.imul(old, 747796405) + 2891336453) >>> 0;
    const word = Math.imul(((old >>> ((old >>> 28) + 4)) ^ old) >>> 0, 277803737) >>> 0;
    return ((word >>> 22) ^ word) >>> 0;
  }
  /** Uniform in [0, 1). */
  nextFloat(): number {
    return this.nextU32() / 4294967296;
  }
  /** Uniform integer in [0, n). */
  nextInt(n: number): number {
    return Math.floor(this.nextFloat() * n);
  }
}

function levelSeed(seed: number, level: number): number {
  const g = new Pcg32((seed ^ Math.imul(level + 1, 0x9e3779b9)) >>> 0);
  return g.nextU32();
}

// --- Oklab ------------------------------------------------------------------------------------

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  SRGB_TO_LINEAR[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgb8(v: number): number {
  const c = v <= 0 ? 0 : v >= 1 ? 1 : v;
  const e = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  const n = Math.round(e * 255);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

function rgbToOklab(r8: number, g8: number, b8: number, out: Float32Array, o: number): void {
  const r = SRGB_TO_LINEAR[r8] as number;
  const g = SRGB_TO_LINEAR[g8] as number;
  const b = SRGB_TO_LINEAR[b8] as number;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[o] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[o + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
}

function oklabToRgb8(L: number, a: number, b: number, out: Uint8ClampedArray, o: number): void {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  out[o] = linearToSrgb8(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  out[o + 1] = linearToSrgb8(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  out[o + 2] = linearToSrgb8(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
}

// --- Pyramid level ----------------------------------------------------------------------------

interface Level {
  readonly w: number;
  readonly h: number;
  /** 4 floats per pixel: L, a, b, alpha (0..1). */
  lab: Float32Array;
  /** 1 = fill this pixel. */
  hole: Uint8Array;
  /** 1 = may be sampled (inside sampling area and not a hole). */
  valid: Uint8Array;
  /** Summed-area table of NOT valid, (w+1)*(h+1). */
  sat: Int32Array;
}

function buildSat(valid: Uint8Array, w: number, h: number): Int32Array {
  const sw = w + 1;
  const sat = new Int32Array(sw * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += valid[y * w + x] === 0 ? 1 : 0;
      sat[(y + 1) * sw + x + 1] = (sat[y * sw + x + 1] as number) + row;
    }
  }
  return sat;
}

/** True when the inclusive box lies inside the level and contains no non-admissible pixel. */
function boxClear(L: Level, x0: number, y0: number, x1: number, y1: number): boolean {
  if (x0 < 0 || y0 < 0 || x1 >= L.w || y1 >= L.h) return false;
  const sw = L.w + 1;
  const s = L.sat;
  return (
    (s[(y1 + 1) * sw + x1 + 1] as number) -
      (s[y0 * sw + x1 + 1] as number) -
      (s[(y1 + 1) * sw + x0] as number) +
      (s[y0 * sw + x0] as number) ===
    0
  );
}

function listValidCenters(L: Level, r: number): Int32Array {
  const out: number[] = [];
  for (let y = r; y < L.h - r; y++) {
    for (let x = r; x < L.w - r; x++) {
      if (boxClear(L, x - r, y - r, x + r, y + r)) out.push(y * L.w + x);
    }
  }
  return Int32Array.from(out);
}

function downsample(src: Level): Level {
  const w = (src.w + 1) >> 1;
  const h = (src.h + 1) >> 1;
  const lab = new Float32Array(w * h * 4);
  const hole = new Uint8Array(w * h);
  const valid = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let kn = 0;
      let all = 0;
      const sk = [0, 0, 0, 0];
      const sa = [0, 0, 0, 0];
      let anyHole = 0;
      let allValid = 1;
      for (let fy = 2 * y; fy <= Math.min(2 * y + 1, src.h - 1); fy++) {
        for (let fx = 2 * x; fx <= Math.min(2 * x + 1, src.w - 1); fx++) {
          const i = fy * src.w + fx;
          all++;
          for (let c = 0; c < 4; c++) sa[c] = (sa[c] as number) + (src.lab[i * 4 + c] as number);
          if (src.hole[i]) anyHole = 1;
          else {
            kn++;
            for (let c = 0; c < 4; c++) sk[c] = (sk[c] as number) + (src.lab[i * 4 + c] as number);
          }
          if (!src.valid[i]) allValid = 0;
        }
      }
      const o = y * w + x;
      hole[o] = anyHole;
      valid[o] = allValid;
      for (let c = 0; c < 4; c++) {
        lab[o * 4 + c] = kn > 0 ? (sk[c] as number) / kn : (sa[c] as number) / all;
      }
    }
  }
  return { w, h, lab, hole, valid, sat: buildSat(valid, w, h) };
}

/** Fill hole colours by repeated 8-neighbour averaging of already-filled pixels. */
function onionFill(L: Level): void {
  const { w, h } = L;
  const filled = new Uint8Array(w * h);
  let remaining = 0;
  for (let i = 0; i < w * h; i++) {
    if (L.hole[i]) remaining++;
    else filled[i] = 1;
  }
  while (remaining > 0) {
    const idx: number[] = [];
    const val: number[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (filled[i]) continue;
        let n = 0;
        let s0 = 0;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const j = ny * w + nx;
            if (!filled[j]) continue;
            n++;
            s0 += L.lab[j * 4] as number;
            s1 += L.lab[j * 4 + 1] as number;
            s2 += L.lab[j * 4 + 2] as number;
            s3 += L.lab[j * 4 + 3] as number;
          }
        }
        if (n > 0) {
          idx.push(i);
          val.push(s0 / n, s1 / n, s2 / n, s3 / n);
        }
      }
    }
    if (idx.length === 0) break; // no known pixel at all; cannot happen when a source patch exists
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k] as number;
      for (let c = 0; c < 4; c++) L.lab[i * 4 + c] = val[k * 4 + c] as number;
      filled[i] = 1;
    }
    remaining -= idx.length;
  }
}

// --- Solver for one level ---------------------------------------------------------------------

interface Resolved {
  r: number;
  iterations: number;
  holeWeight: number;
  rot: boolean;
  maxRot: number;
  scl: boolean;
  minScale: number;
  maxScale: number;
  mirror: boolean;
}

class Solver {
  readonly L: Level;
  readonly o: Resolved;
  readonly rng: Pcg32;
  readonly holeList: Int32Array;
  readonly centers: Int32Array;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly th: Float32Array;
  readonly sc: Float32Array;
  readonly mir: Uint8Array;
  readonly dist: Float32Array;
  evals = 0;
  private readonly K: number;
  private readonly odx: Int32Array;
  private readonly ody: Int32Array;
  // Target-patch scratch, rebuilt per target pixel.
  private tN = 0;
  private tWsum = 0;
  private readonly tdx: Int32Array;
  private readonly tdy: Int32Array;
  private readonly tc: Float32Array; // 4 per entry
  private readonly tw: Float32Array;
  private readonly tap = new Float64Array(4);

  constructor(L: Level, o: Resolved, rng: Pcg32, centers: Int32Array) {
    this.L = L;
    this.o = o;
    this.rng = rng;
    this.centers = centers;
    const n = L.w * L.h;
    const holes: number[] = [];
    for (let i = 0; i < n; i++) if (L.hole[i]) holes.push(i);
    this.holeList = Int32Array.from(holes);
    this.x = new Float32Array(n);
    this.y = new Float32Array(n);
    this.th = new Float32Array(n);
    this.sc = new Float32Array(n).fill(1);
    this.mir = new Uint8Array(n);
    this.dist = new Float32Array(n);
    const side = 2 * o.r + 1;
    this.K = side * side;
    this.odx = new Int32Array(this.K);
    this.ody = new Int32Array(this.K);
    let k = 0;
    for (let dy = -o.r; dy <= o.r; dy++) {
      for (let dx = -o.r; dx <= o.r; dx++) {
        this.odx[k] = dx;
        this.ody[k] = dy;
        k++;
      }
    }
    this.tdx = new Int32Array(this.K);
    this.tdy = new Int32Array(this.K);
    this.tc = new Float32Array(this.K * 4);
    this.tw = new Float32Array(this.K);
  }

  get holeCount(): number {
    return this.holeList.length;
  }

  /** Random admissible state; falls back to a random identity translation. */
  private randomState(i: number): void {
    const o = this.o;
    const rng = this.rng;
    // Half of the random states keep rotation and scale at identity: a plain translation is the
    // exact answer on repetitive textures and gives the transform search something to improve on.
    const transformed = (o.rot || o.scl) && rng.nextInt(2) === 1;
    for (let attempt = 0; attempt < 8; attempt++) {
      const c = this.centers[rng.nextInt(this.centers.length)] as number;
      const th = transformed && o.rot ? Math.fround((rng.nextFloat() * 2 - 1) * o.maxRot) : 0;
      const sc = transformed && o.scl ? Math.fround(o.minScale + rng.nextFloat() * (o.maxScale - o.minScale)) : 1;
      const m = o.mirror && rng.nextInt(2) === 1 ? 1 : 0;
      const cx = c % this.L.w;
      const cy = (c - cx) / this.L.w;
      if (this.admissible(cx, cy, th, sc)) {
        this.setState(i, cx, cy, th, sc, m);
        return;
      }
    }
    const c = this.centers[rng.nextInt(this.centers.length)] as number;
    const cx = c % this.L.w;
    this.setState(i, cx, (c - cx) / this.L.w, 0, 1, 0);
  }

  private setState(i: number, cx: number, cy: number, th: number, sc: number, m: number): void {
    this.x[i] = cx;
    this.y[i] = cy;
    this.th[i] = th;
    this.sc[i] = sc;
    this.mir[i] = m;
  }

  initRandom(): void {
    for (let t = 0; t < this.holeList.length; t++) this.randomState(this.holeList[t] as number);
  }

  /** Inherit the NNF of the next coarser level. */
  initFromCoarse(c: Solver): void {
    const w = this.L.w;
    for (let t = 0; t < this.holeList.length; t++) {
      const i = this.holeList[t] as number;
      const px = i % w;
      const py = (i - px) / w;
      const xc = px >> 1;
      const yc = py >> 1;
      const j = yc * c.L.w + xc;
      const th = c.th[j] as number;
      const sc = c.sc[j] as number;
      const m = c.mir[j] as number;
      const tx = px - 2 * xc - 0.5;
      const ty = py - 2 * yc - 0.5;
      const ox = m ? -tx : tx;
      const cs = sc * Math.cos(th);
      const sn = sc * Math.sin(th);
      let cx = 2 * (c.x[j] as number) + 0.5 + cs * ox - sn * ty;
      let cy = 2 * (c.y[j] as number) + 0.5 + sn * ox + cs * ty;
      if (th === 0 && sc === 1) {
        cx = Math.round(cx);
        cy = Math.round(cy);
      }
      cx = Math.fround(cx);
      cy = Math.fround(cy);
      if (this.admissible(cx, cy, th, sc)) this.setState(i, cx, cy, th, sc, m);
      else this.randomState(i);
    }
    // Colours: nearest from the coarse result (the NNF alone cannot supply them).
    for (let t = 0; t < this.holeList.length; t++) {
      const i = this.holeList[t] as number;
      const px = i % w;
      const py = (i - px) / w;
      const j = (py >> 1) * c.L.w + (px >> 1);
      for (let k = 0; k < 4; k++) this.L.lab[i * 4 + k] = c.L.lab[j * 4 + k] as number;
    }
  }

  /** Inclusive integer footprint of the transformed patch, or null if not representable. */
  private footprint(cx: number, cy: number, th: number, sc: number, out: number[]): void {
    const r = this.o.r;
    if (th === 0 && sc === 1 && cx === Math.floor(cx) && cy === Math.floor(cy)) {
      out[0] = cx - r;
      out[1] = cy - r;
      out[2] = cx + r;
      out[3] = cy + r;
      return;
    }
    const e = sc * r * (Math.abs(Math.cos(th)) + Math.abs(Math.sin(th))) + 1e-6;
    out[0] = Math.floor(cx - e);
    out[1] = Math.floor(cy - e);
    out[2] = Math.floor(cx + e) + 1;
    out[3] = Math.floor(cy + e) + 1;
  }

  private readonly box = [0, 0, 0, 0];

  admissible(cx: number, cy: number, th: number, sc: number): boolean {
    if (!(cx >= 0 && cy >= 0 && cx < this.L.w && cy < this.L.h)) return false;
    this.footprint(cx, cy, th, sc, this.box);
    return boxClear(this.L, this.box[0] as number, this.box[1] as number, this.box[2] as number, this.box[3] as number);
  }

  private prepareTarget(px: number, py: number): void {
    const { w, h, hole, lab } = this.L;
    let known = 0;
    for (let k = 0; k < this.K; k++) {
      const qx = px + (this.odx[k] as number);
      const qy = py + (this.ody[k] as number);
      if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
      if (!hole[qy * w + qx]) known++;
    }
    const hw = known > 0 ? this.o.holeWeight : 1;
    let n = 0;
    let wsum = 0;
    for (let k = 0; k < this.K; k++) {
      const dx = this.odx[k] as number;
      const dy = this.ody[k] as number;
      const qx = px + dx;
      const qy = py + dy;
      if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
      const q = qy * w + qx;
      const wt = hole[q] ? hw : 1;
      if (wt <= 0) continue;
      this.tdx[n] = dx;
      this.tdy[n] = dy;
      this.tw[n] = wt;
      this.tc[n * 4] = lab[q * 4] as number;
      this.tc[n * 4 + 1] = lab[q * 4 + 1] as number;
      this.tc[n * 4 + 2] = lab[q * 4 + 2] as number;
      this.tc[n * 4 + 3] = lab[q * 4 + 3] as number;
      wsum += wt;
      n++;
    }
    this.tN = n;
    this.tWsum = wsum;
  }

  /** Bilinear tap of the level at (X, Y) into `tap`. Position must be inside the image. */
  private tap4(X: number, Y: number): void {
    const { w, lab } = this.L;
    const x0 = Math.floor(X);
    const y0 = Math.floor(Y);
    const fx = X - x0;
    const fy = Y - y0;
    const i00 = (y0 * w + x0) * 4;
    const i10 = i00 + 4;
    const i01 = i00 + w * 4;
    const i11 = i01 + 4;
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    for (let c = 0; c < 4; c++) {
      this.tap[c] =
        w00 * (lab[i00 + c] as number) +
        w10 * (lab[i10 + c] as number) +
        w01 * (lab[i01 + c] as number) +
        w11 * (lab[i11 + c] as number);
    }
  }

  /**
   * Weighted mean patch distance of the prepared target against a source state; Infinity if the
   * state is not admissible or (with a finite bound) once the partial sum exceeds `bound`.
   */
  private evalState(cx: number, cy: number, th: number, sc: number, m: number, bound: number): number {
    if (!this.admissible(cx, cy, th, sc)) return Infinity;
    this.evals++;
    const { w, lab } = this.L;
    const limit = bound * this.tWsum;
    let sum = 0;
    const n = this.tN;
    if (th === 0 && sc === 1 && cx === Math.floor(cx) && cy === Math.floor(cy)) {
      for (let k = 0; k < n; k++) {
        const ox = m ? -(this.tdx[k] as number) : (this.tdx[k] as number);
        const si = ((cy + (this.tdy[k] as number)) * w + cx + ox) * 4;
        const d0 = (lab[si] as number) - (this.tc[k * 4] as number);
        const d1 = (lab[si + 1] as number) - (this.tc[k * 4 + 1] as number);
        const d2 = (lab[si + 2] as number) - (this.tc[k * 4 + 2] as number);
        const d3 = (lab[si + 3] as number) - (this.tc[k * 4 + 3] as number);
        sum += (this.tw[k] as number) * (d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3);
        if (sum > limit) return Infinity;
      }
    } else {
      const cs = sc * Math.cos(th);
      const sn = sc * Math.sin(th);
      for (let k = 0; k < n; k++) {
        const dx = this.tdx[k] as number;
        const dy = this.tdy[k] as number;
        const ox = m ? -dx : dx;
        this.tap4(cx + cs * ox - sn * dy, cy + sn * ox + cs * dy);
        const d0 = (this.tap[0] as number) - (this.tc[k * 4] as number);
        const d1 = (this.tap[1] as number) - (this.tc[k * 4 + 1] as number);
        const d2 = (this.tap[2] as number) - (this.tc[k * 4 + 2] as number);
        const d3 = (this.tap[3] as number) - (this.tc[k * 4 + 3] as number);
        sum += (this.tw[k] as number) * (d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3);
        if (sum > limit) return Infinity;
      }
    }
    return sum / this.tWsum;
  }

  /**
   * Mean over the hole of the distance of the current NNF against the current colours. A pure
   * diagnostic: its evaluations are not search cost, so `evals` (which reports the sweeps only)
   * is restored afterwards.
   */
  energy(): number {
    const w = this.L.w;
    const evalsBefore = this.evals;
    let total = 0;
    for (let t = 0; t < this.holeList.length; t++) {
      const i = this.holeList[t] as number;
      const px = i % w;
      this.prepareTarget(px, (i - px) / w);
      const d = this.evalState(
        this.x[i] as number,
        this.y[i] as number,
        this.th[i] as number,
        this.sc[i] as number,
        this.mir[i] as number,
        Infinity
      );
      this.dist[i] = d;
      total += d;
    }
    this.evals = evalsBefore;
    return this.holeList.length > 0 ? total / this.holeList.length : 0;
  }

  /** One PatchMatch sweep: propagation then halving-radius random search. Returns mean best distance. */
  sweep(iteration: number): number {
    const { w, h, hole } = this.L;
    const o = this.o;
    const rev = (iteration & 1) === 1;
    const n = this.holeList.length;
    const dir = rev ? 1 : -1;
    const maxR = Math.max(w, h);
    const lnScale = Math.log(o.maxScale / o.minScale);
    let total = 0;
    for (let t = 0; t < n; t++) {
      const i = this.holeList[rev ? n - 1 - t : t] as number;
      const px = i % w;
      const py = (i - px) / w;
      this.prepareTarget(px, py);
      let bx = this.x[i] as number;
      let by = this.y[i] as number;
      let bth = this.th[i] as number;
      let bsc = this.sc[i] as number;
      let bm = this.mir[i] as number;
      let bd = this.evalState(bx, by, bth, bsc, bm, Infinity);
      // Propagation from the two already-visited neighbours.
      for (let nb = 0; nb < 2; nb++) {
        const nx = nb === 0 ? px + dir : px;
        const ny = nb === 0 ? py : py + dir;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (!hole[j]) continue;
        const th = this.th[j] as number;
        const sc = this.sc[j] as number;
        const m = this.mir[j] as number;
        const tx = px - nx;
        const ty = py - ny;
        const ox = m ? -tx : tx;
        let cx: number;
        let cy: number;
        if (th === 0 && sc === 1) {
          cx = (this.x[j] as number) + ox;
          cy = (this.y[j] as number) + ty;
        } else {
          const cs = sc * Math.cos(th);
          const sn = sc * Math.sin(th);
          cx = Math.fround((this.x[j] as number) + cs * ox - sn * ty);
          cy = Math.fround((this.y[j] as number) + sn * ox + cs * ty);
        }
        const d = this.evalState(cx, cy, th, sc, m, bd);
        if (d < bd) {
          bd = d;
          bx = cx;
          by = cy;
          bth = th;
          bsc = sc;
          bm = m;
        }
      }
      // Random search around the current best.
      for (let R = maxR; R >= 1; R = Math.floor(R / 2)) {
        const f = R / maxR;
        const cx = bx + Math.round((this.rng.nextFloat() * 2 - 1) * R);
        const cy = by + Math.round((this.rng.nextFloat() * 2 - 1) * R);
        let th = bth;
        let sc = bsc;
        let m = bm;
        if (o.rot) {
          th = Math.fround(
            Math.max(-o.maxRot, Math.min(o.maxRot, bth + (this.rng.nextFloat() * 2 - 1) * o.maxRot * f))
          );
        }
        if (o.scl) {
          sc = Math.fround(
            Math.max(o.minScale, Math.min(o.maxScale, bsc * Math.exp((this.rng.nextFloat() * 2 - 1) * lnScale * f)))
          );
        }
        if (o.mirror && this.rng.nextInt(2) === 0) m = 1 - bm;
        const d = this.evalState(cx, cy, th, sc, m, bd);
        if (d < bd) {
          bd = d;
          bx = cx;
          by = cy;
          bth = th;
          bsc = sc;
          bm = m;
        }
        if (o.rot || o.scl) {
          // Also try the same jittered centre as a pure translation (keeping the mirror flag), so
          // the search can always fall back to the exact, interpolation-free state.
          const dt = this.evalState(cx, cy, 0, 1, bm, bd);
          if (dt < bd) {
            bd = dt;
            bx = cx;
            by = cy;
            bth = 0;
            bsc = 1;
          }
        }
      }
      this.setState(i, bx, by, bth, bsc, bm);
      this.dist[i] = bd;
      total += bd;
    }
    return n > 0 ? total / n : 0;
  }

  /** Replace every hole pixel by the weighted vote of all hole patches covering it. */
  vote(acc: Float32Array): void {
    const { w, h, hole, lab } = this.L;
    const n = this.holeList.length;
    if (n === 0) return;
    // Distances against the current colours (also refreshes `dist`).
    this.energy();
    const sorted = new Float32Array(n);
    for (let t = 0; t < n; t++) sorted[t] = this.dist[this.holeList[t] as number] as number;
    sorted.sort();
    const p75 = sorted[Math.min(n - 1, Math.floor(0.75 * n))] as number;
    const sigma2 = Math.max(p75, 1e-6);
    acc.fill(0, 0, w * h * 5);
    for (let t = 0; t < n; t++) {
      const i = this.holeList[t] as number;
      const px = i % w;
      const py = (i - px) / w;
      const wt = Math.exp(-(this.dist[i] as number) / (2 * sigma2));
      const cx = this.x[i] as number;
      const cy = this.y[i] as number;
      const th = this.th[i] as number;
      const sc = this.sc[i] as number;
      const m = this.mir[i] as number;
      const exact = th === 0 && sc === 1 && cx === Math.floor(cx) && cy === Math.floor(cy);
      const cs = sc * Math.cos(th);
      const sn = sc * Math.sin(th);
      for (let k = 0; k < this.K; k++) {
        const dx = this.odx[k] as number;
        const dy = this.ody[k] as number;
        const qx = px + dx;
        const qy = py + dy;
        if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
        const q = qy * w + qx;
        if (!hole[q]) continue;
        const ox = m ? -dx : dx;
        const a = q * 5;
        if (exact) {
          const si = ((cy + dy) * w + cx + ox) * 4;
          acc[a] = (acc[a] as number) + wt * (lab[si] as number);
          acc[a + 1] = (acc[a + 1] as number) + wt * (lab[si + 1] as number);
          acc[a + 2] = (acc[a + 2] as number) + wt * (lab[si + 2] as number);
          acc[a + 3] = (acc[a + 3] as number) + wt * (lab[si + 3] as number);
        } else {
          this.tap4(cx + cs * ox - sn * dy, cy + sn * ox + cs * dy);
          acc[a] = (acc[a] as number) + wt * (this.tap[0] as number);
          acc[a + 1] = (acc[a + 1] as number) + wt * (this.tap[1] as number);
          acc[a + 2] = (acc[a + 2] as number) + wt * (this.tap[2] as number);
          acc[a + 3] = (acc[a + 3] as number) + wt * (this.tap[3] as number);
        }
        acc[a + 4] = (acc[a + 4] as number) + wt;
      }
    }
    for (let t = 0; t < n; t++) {
      const i = this.holeList[t] as number;
      const ws = acc[i * 5 + 4] as number;
      if (ws > 0) {
        lab[i * 4] = (acc[i * 5] as number) / ws;
        lab[i * 4 + 1] = (acc[i * 5 + 1] as number) / ws;
        lab[i * 4 + 2] = (acc[i * 5 + 2] as number) / ws;
        lab[i * 4 + 3] = (acc[i * 5 + 3] as number) / ws;
      }
    }
  }
}

// --- Entry points -----------------------------------------------------------------------------

/** Conservative peak-memory estimate in bytes for a `width` x `height` fill (arithmetic, not measured). */
export function estimateCafMemory(width: number, height: number): number {
  return Math.ceil(width * height * CAF_BYTES_PER_PIXEL);
}

function fail(code: CafErrorCode, message: string): never {
  throw new CafError(code, message);
}

function checkMask(name: string, m: Uint8Array | undefined, n: number): void {
  if (m !== undefined && m.length !== n) fail('invalid-input', `${name} length ${m.length} != width*height ${n}`);
}

function dilate(mask: Uint8Array, w: number, h: number, rad: number): Uint8Array {
  if (rad <= 0) return mask;
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let k = Math.max(0, x - rad); k <= Math.min(w - 1, x + rad) && !v; k++) v = mask[y * w + k] as number;
      tmp[y * w + x] = v;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let k = Math.max(0, y - rad); k <= Math.min(h - 1, y + rad) && !v; k++) v = tmp[k * w + x] as number;
      out[y * w + x] = v;
    }
  }
  return out;
}

/**
 * Fill the non-zero pixels of `hole` from the sampling area of `image`. Pixels outside the hole
 * are returned bit-exact. Throws `CafError` on invalid input, an oversized source, or an empty
 * sampling area.
 */
export function fillContentAware(image: CafImage, hole: Uint8Array, options: CafOptions = {}): CafResult {
  const { width: w, height: h } = image;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
    fail('invalid-input', `bad image size ${w}x${h}`);
  }
  const n = w * h;
  if (image.data.length !== n * 4) fail('invalid-input', 'data length is not width*height*4');
  checkMask('hole', hole, n);
  checkMask('include', options.include, n);
  checkMask('exclude', options.exclude, n);
  const maxPixels = options.maxPixels ?? CAF_MAX_PIXELS;
  if (n > maxPixels) fail('too-large', `${n} pixels exceeds maxPixels ${maxPixels}`);

  const seed = (options.seed ?? 1) >>> 0;
  const reqRadius = options.patchRadius ?? 3;
  const iterations = options.iterations ?? 4;
  const maxLevels = options.levels ?? 8;
  const holeWeight = options.holeWeight ?? 0;
  const margin = options.samplingMargin ?? 0;
  const minScale = options.minScale ?? 0.75;
  const maxScale = options.maxScale ?? 4 / 3;
  const maxRot = options.maxRotation ?? Math.PI;
  if (!Number.isInteger(reqRadius) || reqRadius < 0 || reqRadius > 32)
    fail('invalid-input', 'patchRadius must be an integer 0..32');
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 256)
    fail('invalid-input', 'iterations must be an integer 1..256');
  if (!Number.isInteger(maxLevels) || maxLevels < 1) fail('invalid-input', 'levels must be an integer >= 1');
  if (!(holeWeight >= 0 && holeWeight <= 1)) fail('invalid-input', 'holeWeight must be 0..1');
  if (!Number.isInteger(margin) || margin < 0) fail('invalid-input', 'samplingMargin must be an integer >= 0');
  if (!(minScale > 0 && minScale <= 1 && maxScale >= 1)) fail('invalid-input', 'need 0 < minScale <= 1 <= maxScale');
  if (!(maxRot >= 0 && maxRot <= Math.PI)) fail('invalid-input', 'maxRotation must be 0..PI');

  const out = new Uint8ClampedArray(image.data);
  const holeBin = new Uint8Array(n);
  let holeCount = 0;
  for (let i = 0; i < n; i++) {
    if (hole[i]) {
      holeBin[i] = 1;
      holeCount++;
    }
  }

  // Sampling area: include (or everything), minus exclude, minus the dilated hole.
  const valid0 = new Uint8Array(n);
  const near = dilate(holeBin, w, h, margin);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const inc = options.include ? options.include[i] !== 0 : true;
    const exc = options.exclude ? options.exclude[i] !== 0 : false;
    if (inc && !exc && !near[i] && !holeBin[i]) {
      valid0[i] = 1;
      validCount++;
    }
  }

  const emptyNnf = (): CafNnf => ({
    width: w,
    height: h,
    x: new Float32Array(n),
    y: new Float32Array(n),
    theta: new Float32Array(n),
    scale: new Float32Array(n).fill(1),
    mirror: new Uint8Array(n),
  });
  if (holeCount === 0) {
    return { image: { data: out, width: w, height: h }, filled: 0, nnf: emptyNnf(), levels: [], patchRadius: 0 };
  }
  if (validCount === 0) fail('empty-sampling-area', 'the sampling area contains no pixel outside the fill region');

  // Level 0.
  const lab0 = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    rgbToOklab(
      image.data[i * 4] as number,
      image.data[i * 4 + 1] as number,
      image.data[i * 4 + 2] as number,
      lab0,
      i * 4
    );
    lab0[i * 4 + 3] = (image.data[i * 4 + 3] as number) / 255;
  }
  const level0: Level = { w, h, lab: lab0, hole: holeBin, valid: valid0, sat: buildSat(valid0, w, h) };

  // Largest radius (<= requested) with at least one admissible source patch.
  let r = Math.min(reqRadius, (Math.min(w, h) - 1) >> 1);
  let centers0: Int32Array = new Int32Array(0);
  for (; r >= 0; r--) {
    centers0 = listValidCenters(level0, r);
    if (centers0.length > 0) break;
  }
  if (r < 0) fail('empty-sampling-area', 'no source patch fits entirely inside the sampling area');

  // Pyramid, finest first; grow while the next level still holds a few patches.
  const pyramid: Level[] = [level0];
  const minDim = Math.max(2 * (2 * r + 1), 8);
  while (pyramid.length < maxLevels) {
    const top = pyramid[pyramid.length - 1] as Level;
    if ((top.w + 1) >> 1 < minDim || (top.h + 1) >> 1 < minDim) break;
    pyramid.push(downsample(top));
  }
  // Drop coarse levels that have no admissible source patch.
  const centersByLevel: Int32Array[] = [centers0];
  for (let l = 1; l < pyramid.length; l++) {
    const c = listValidCenters(pyramid[l] as Level, r);
    if (c.length === 0) {
      pyramid.length = l;
      break;
    }
    centersByLevel.push(c);
  }

  const resolved: Resolved = {
    r,
    iterations,
    holeWeight,
    rot: options.allowRotation === true,
    maxRot,
    scl: options.allowScale === true,
    minScale,
    maxScale,
    mirror: options.allowMirror === true,
  };
  const acc = new Float32Array(n * 5);
  const stats: CafLevelStats[] = [];
  let coarser: Solver | null = null;
  let finest: Solver | null = null;
  for (let l = pyramid.length - 1; l >= 0; l--) {
    const L = pyramid[l] as Level;
    const solver = new Solver(L, resolved, new Pcg32(levelSeed(seed, l)), centersByLevel[l] as Int32Array);
    if (coarser === null) {
      onionFill(L);
      solver.initRandom();
    } else {
      solver.initFromCoarse(coarser);
    }
    const initialEnergy = solver.energy();
    let searchEnergy = initialEnergy;
    for (let it = 0; it < iterations; it++) {
      searchEnergy = solver.sweep(it);
      solver.vote(acc);
    }
    const finalEnergy = solver.energy();
    stats.push({
      width: L.w,
      height: L.h,
      holePixels: solver.holeCount,
      iterations,
      initialEnergy,
      searchEnergy,
      finalEnergy,
      distanceEvaluations: solver.evals,
      evaluationsPerPixelPerIteration: solver.evals / (Math.max(1, solver.holeCount) * iterations),
    });
    coarser = solver;
    finest = solver;
  }

  const f = finest as Solver;
  for (let t = 0; t < f.holeList.length; t++) {
    const i = f.holeList[t] as number;
    oklabToRgb8(
      level0.lab[i * 4] as number,
      level0.lab[i * 4 + 1] as number,
      level0.lab[i * 4 + 2] as number,
      out,
      i * 4
    );
    const a = Math.round((level0.lab[i * 4 + 3] as number) * 255);
    out[i * 4 + 3] = a < 0 ? 0 : a > 255 ? 255 : a;
  }
  return {
    image: { data: out, width: w, height: h },
    filled: holeCount,
    nnf: { width: w, height: h, x: f.x, y: f.y, theta: f.th, scale: f.sc, mirror: f.mir },
    levels: stats,
    patchRadius: r,
  };
}
