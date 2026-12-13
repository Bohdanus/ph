/**
 * Deterministic masked PatchMatch for content-aware Patch and Spot Healing (PH-18, PEWORK-102, reference slice).
 *
 * This is the CPU reference of the search and nothing else: it is not wired into any tool, store or worker. It
 * answers, for a rectangular context window ("ROI") around a defect, which source patch best explains each target
 * patch, and then fills the defect with the coherence-weighted vote of those patches. The tiled backend and the
 * Patch / Spot Healing admission are later slices and are compared against this one.
 *
 * WHAT IS DECIDED HERE (the ticket's step 1)
 *
 *  - A patch is the square of radius `r`: (2r + 1)^2 pixels. The search is translation-only.
 *  - A TARGET patch is one centred on a pixel whose footprint (clipped to the image) holds a defect pixel. Those are the
 *    patches the fill will vote with. The NNF stores for each of them a relative offset `o`: the source patch is
 *    centred on `c + o`. Neighbour propagation COPIES the neighbour's offset to `c`; it never adds the neighbour's
 *    displacement.
 *  - A SOURCE patch is valid only if its whole footprint is inside the image and holds no defect pixel and no
 *    excluded pixel. The footprint is the actual `(2r + 1)` square at the actual pyramid level: exclusions are
 *    regenerated on every level from that level's restricted masks, so a coarse level never lends a patch that
 *    touches the dilated defect.
 *  - The COST of a candidate is the sum of squared differences over the four channels, over the pixels of the target
 *    footprint that may be compared. On the coarsest level only known pixels (not defect) may be compared; the defect
 *    has no estimate there. On finer levels every pixel in the image is compared, the defect pixels with the estimate
 *    prolonged from the level above. A target whose comparison support is empty is refused, never given cost 0: with
 *    cost 0 every candidate would tie and the defect would be copied from anywhere.
 *  - Candidates are ordered by (cost, then the source's linear index), a TOTAL order, so the best candidate is unique
 *    and the exhaustive oracle and the search mean the same thing by "best". Costs are integers, so the order cannot
 *    depend on the device. Colour weights are integers as well: nothing in this file uses floating point for a
 *    decision.
 *
 * WHAT THE SEARCH DOES
 *
 *  - Seeds come from `hash32(seed, level, ...)`, a counter-style hash of the persisted operation seed and the position
 *    in the search: never a shared generator, never the clock, never the order in which tiles happen to run.
 *  - Each pass is a Jacobi (ping-pong) pass: every target reads the PREVIOUS pass's offsets (its own, its four
 *    neighbours at distance 1 and at a jump distance of 2, 4, 8 or 16 that changes with the pass) and writes the next
 *    buffer. No target sees a neighbour's result from the same pass, so any partition of the targets into tiles gives
 *    the same answer, and a job can stop between passes.
 *  - Then a random search around the target's best so far, over radii max(width, height), half of that, ... down to 1.
 *  - Coarse to fine: the image is restricted 2x by the mean of the known pixels (rounded half up), the defect and the
 *    exclusions by OR. The NNF of the level above is prolonged by doubling its offsets (an offset of 2 coarse pixels
 *    is 4 fine pixels, and the four fine pixels of a coarse one keep the same offset), and a prolonged offset that is
 *    not a valid source on the finer level is replaced by a seeded random valid one.
 *  - The coarsest level is the first one on which every target has a known pixel to compare. If no level reaches that
 *    before the image is gone, the hole is too large for the context and the answer is `hole-too-large`, which is
 *    the "clear retry or manual source" case the card asks for; it is never filled from nothing.
 *  - After each search the defect is revoted: pixel `p` takes the weighted mean of `I(p + o(c))` over the target
 *    patches `c` that cover it, with weight `2^20 * tau / (tau + m)` where `m` is the patch's mean squared channel
 *    error in 1/256 units and `tau` is the 75th percentile of `m` over the targets of the level (at least 1). Known
 *    pixels are never changed.
 *
 * WHAT IT DOES NOT CLAIM. It is not semantic object removal; it does not know what the missing thing was. It copes
 * with textures that the context repeats and with edges the context continues. Cross-device bit identity of a GPU
 * search is not promised (the card says so); this file is the integer reference every faster backend is judged
 * against, and the accepted pixels, not a rerun, are what history stores.
 */

export const PATCHMATCH_ALGORITHM = 'patchmatch-nnf-v1';
/** Largest context window in pixels. A caller may ask for less, never more. */
export const PATCHMATCH_MAX_ROI_PIXELS = 1 << 20;
export const PATCHMATCH_MAX_RADIUS = 8;
export const PATCHMATCH_DEFAULT_RADIUS = 3;
export const PATCHMATCH_DEFAULT_ITERATIONS = 4;
export const PATCHMATCH_DEFAULT_ROUNDS = 2;
const MAX_ITERATIONS = 64;
const MAX_ROUNDS = 8;
const MAX_LEVELS = 12;
/** The weight of a patch with no error, so that the integer weights have 20 bits of resolution. */
const WEIGHT_ONE = 1 << 20;

export type Rect = { x: number; y: number; width: number; height: number };
export type RgbaRaster = { width: number; height: number; data: Uint8Array | Uint8ClampedArray };

export type PatchMatchRequest = {
  /** The persisted operation seed, an integer in 0..2^32 - 1. The same seed and inputs always give the same pixels. */
  seed: number;
  image: RgbaRaster;
  /** `width * height` bytes; nonzero marks a defect pixel to synthesize. Pixels outside the ROI are ignored. */
  defect: Uint8Array;
  /** Pixels no source patch may touch (a user's "do not sample here"); same layout as `defect`. */
  excluded?: Uint8Array;
  /** The context window. Default: the whole image. Nothing outside it is read. */
  roi?: Rect;
  radius?: number;
  /** Search passes per round. */
  iterations?: number;
  /** Search-then-vote rounds on every level that has an estimate to compare (the coarsest level has one). */
  rounds?: number;
  /** An upper bound on the ROI, at most {@link PATCHMATCH_MAX_ROI_PIXELS}. */
  maxRoiPixels?: number;
};

export type UnsupportedReason = 'invalid-request' | 'roi-too-large' | 'no-defect' | 'no-source' | 'hole-too-large';

export type PatchMatchResult =
  | {
      kind: 'synthesized';
      algorithm: typeof PATCHMATCH_ALGORITHM;
      seed: number;
      radius: number;
      iterations: number;
      rounds: number;
      roi: Rect;
      levels: number;
      /** The ROI as RGBA with the defect filled. Known pixels are the input's. */
      pixels: Uint8ClampedArray;
      defectCount: number;
      /** Mean per-channel squared error of the finest level's target patches, in 1/256 units, rounded down. */
      meanError: number;
    }
  | { kind: 'unsupported'; reason: UnsupportedReason; detail: string };

/** One pyramid level. Every array is indexed by `y * width + x`. */
export type PatchLevel = {
  readonly width: number;
  readonly height: number;
  /** RGBA bytes. The defect holds the current estimate (0 before any exists). */
  readonly image: Uint8Array;
  readonly defect: Uint8Array;
  /** Defect or excluded: a source patch may not cover any of these. */
  readonly bad: Uint8Array;
  /** 1 where a source patch centred here is valid. */
  valid: Uint8Array;
  /** The valid centres, ascending. */
  validList: Int32Array;
  /** 1 where a target patch is centred here. */
  target: Uint8Array;
  targetList: Int32Array;
  /** Per target: the pixels of its clipped footprint that are not defect. */
  knownSupport: Int32Array;
  /** On the coarsest level only known pixels are compared (1 = comparable); null compares every pixel. */
  comparable: Uint8Array | null;
};

/** The nearest-neighbour field of one level: valid at the level's target pixels only. */
export type Nnf = { offX: Int32Array; offY: Int32Array; cost: Int32Array };

// ---------------------------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------------------------

function fmix32(value: number): number {
  let h = value | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * A stateless hash of a seed and up to four counters (a level, a round, a pass, a pixel...). Two different
 * argument lists give unrelated results, and the same list always gives the same one on every engine.
 */
export function hash32(seed: number, a = 0, b = 0, c = 0, d = 0): number {
  let h = fmix32(seed ^ 0x9e3779b9);
  h = fmix32((Math.imul(h, 0x01000193) ^ a) + 0x7f4a7c15);
  h = fmix32((Math.imul(h, 0x01000193) ^ b) + 0x7f4a7c15);
  h = fmix32((Math.imul(h, 0x01000193) ^ c) + 0x7f4a7c15);
  h = fmix32((Math.imul(h, 0x01000193) ^ d) + 0x7f4a7c15);
  return h;
}

// ---------------------------------------------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------------------------------------------

/** The number of nonzero entries of `mask` in each pixel's footprint of radius `r`, clipped to the image. */
export function footprintCounts(mask: Uint8Array, width: number, height: number, r: number): Int32Array {
  const stride = width + 1;
  const integral = new Int32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      if (mask[y * width + x]! !== 0) row += 1;
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1]! + row;
    }
  }
  const counts = new Int32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r) + 1;
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r) + 1;
      counts[y * width + x] =
        integral[y1 * stride + x1]! -
        integral[y0 * stride + x1]! -
        integral[y1 * stride + x0]! +
        integral[y0 * stride + x0]!;
    }
  }
  return counts;
}

/** The pixels in the clipped footprint of `(x, y)` (the denominator of `knownSupport`). */
function clippedArea(x: number, y: number, width: number, height: number, r: number): number {
  return (Math.min(width - 1, x + r) - Math.max(0, x - r) + 1) * (Math.min(height - 1, y + r) - Math.max(0, y - r) + 1);
}

/** Fills the derived arrays of a level from its `image`, `defect` and `bad` for patch radius `r`. */
export function finishLevel(level: PatchLevel, r: number): void {
  const { width, height } = level;
  const total = width * height;
  const badCounts = footprintCounts(level.bad, width, height, r);
  const defectCounts = footprintCounts(level.defect, width, height, r);
  const valid = new Uint8Array(total);
  const target = new Uint8Array(total);
  const knownSupport = new Int32Array(total);
  let validCount = 0;
  let targetCount = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (x >= r && x < width - r && y >= r && y < height - r && badCounts[i]! === 0) {
        valid[i] = 1;
        validCount += 1;
      }
      if (defectCounts[i]! > 0) {
        target[i] = 1;
        targetCount += 1;
        knownSupport[i] = clippedArea(x, y, width, height, r) - defectCounts[i]!;
      }
    }
  }
  const validList = new Int32Array(validCount);
  const targetList = new Int32Array(targetCount);
  let v = 0;
  let t = 0;
  for (let i = 0; i < total; i += 1) {
    if (valid[i]! !== 0) validList[v++] = i;
    if (target[i]! !== 0) targetList[t++] = i;
  }
  level.valid = valid;
  level.validList = validList;
  level.target = target;
  level.targetList = targetList;
  level.knownSupport = knownSupport;
}

/** A level from raw arrays (the finest level of a problem, or a fixture). Call {@link finishLevel} before use. */
export function makeLevel(
  width: number,
  height: number,
  image: Uint8Array,
  defect: Uint8Array,
  excluded: Uint8Array | null
): PatchLevel {
  const bad = new Uint8Array(width * height);
  for (let i = 0; i < bad.length; i += 1)
    bad[i] = defect[i]! !== 0 || (excluded !== null && excluded[i]! !== 0) ? 1 : 0;
  return {
    width,
    height,
    image,
    defect,
    bad,
    valid: new Uint8Array(0),
    validList: new Int32Array(0),
    target: new Uint8Array(0),
    targetList: new Int32Array(0),
    knownSupport: new Int32Array(0),
    comparable: null,
  };
}

/** Round half up: the mean of `count` integers whose sum is `sum`. */
export function meanRound(sum: number, count: number): number {
  return Math.floor((2 * sum + count) / (2 * count));
}

/**
 * The 2x restriction of a level: ceil(width / 2) by ceil(height / 2). A coarse pixel is defect (and bad) if ANY pixel
 * it covers is, so that the coarse defect is never smaller than the fine one; its colour is the rounded mean of the
 * covered KNOWN pixels (0 if there are none). Exclusions are not carried separately: they are already in `bad`, and
 * the coarse `bad` is rebuilt as the OR of the covered `bad` pixels.
 */
export function restrictLevel(level: PatchLevel): PatchLevel {
  const width = Math.ceil(level.width / 2);
  const height = Math.ceil(level.height / 2);
  const image = new Uint8Array(width * height * 4);
  const defect = new Uint8Array(width * height);
  const bad = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let count = 0;
      let anyDefect = 0;
      let anyBad = 0;
      const sums = [0, 0, 0, 0];
      for (let dy = 0; dy < 2; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          const fx = 2 * x + dx;
          const fy = 2 * y + dy;
          if (fx >= level.width || fy >= level.height) continue;
          const f = fy * level.width + fx;
          if (level.bad[f]! !== 0) anyBad = 1;
          if (level.defect[f]! !== 0) {
            anyDefect = 1;
            continue;
          }
          count += 1;
          for (let c = 0; c < 4; c += 1) sums[c] = sums[c]! + level.image[f * 4 + c]!;
        }
      }
      const i = y * width + x;
      defect[i] = anyDefect;
      bad[i] = anyBad;
      if (count > 0) for (let c = 0; c < 4; c += 1) image[i * 4 + c] = meanRound(sums[c]!, count);
    }
  }
  return {
    width,
    height,
    image,
    defect,
    bad,
    valid: new Uint8Array(0),
    validList: new Int32Array(0),
    target: new Uint8Array(0),
    targetList: new Int32Array(0),
    knownSupport: new Int32Array(0),
    comparable: null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Cost and the total order
// ---------------------------------------------------------------------------------------------------------------

/**
 * The sum of squared channel differences between the target patch centred on `(cx, cy)` and the source patch centred
 * on `(qx, qy)`, over the target's footprint clipped to the image and restricted to comparable pixels. Stops and
 * returns a value above `limit` as soon as the sum exceeds it. The source footprint must be inside the image.
 */
export function patchCost(
  level: PatchLevel,
  r: number,
  cx: number,
  cy: number,
  qx: number,
  qy: number,
  limit: number
): number {
  const { width, height, image, comparable } = level;
  const y0 = Math.max(0, cy - r);
  const y1 = Math.min(height - 1, cy + r);
  const x0 = Math.max(0, cx - r);
  const x1 = Math.min(width - 1, cx + r);
  const shiftX = qx - cx;
  const shiftY = qy - cy;
  let sum = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const p = y * width + x;
      if (comparable !== null && comparable[p]! === 0) continue;
      const q = (y + shiftY) * width + x + shiftX;
      for (let c = 0; c < 4; c += 1) {
        const d = image[p * 4 + c]! - image[q * 4 + c]!;
        sum += d * d;
      }
    }
    if (sum > limit) return sum;
  }
  return sum;
}

/** Whether candidate (cost, source index) beats the current best under the total order. */
export function beats(cost: number, source: number, bestCost: number, bestSource: number): boolean {
  return cost < bestCost || (cost === bestCost && source < bestSource);
}

/** The number of comparable pixels in a target's clipped footprint (the support its cost is a sum over). */
export function comparableSupport(level: PatchLevel, r: number, cx: number, cy: number): number {
  const { width, height, comparable } = level;
  const y0 = Math.max(0, cy - r);
  const y1 = Math.min(height - 1, cy + r);
  const x0 = Math.max(0, cx - r);
  const x1 = Math.min(width - 1, cx + r);
  let n = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) if (comparable === null || comparable[y * width + x]! !== 0) n += 1;
  }
  return n;
}

export function newNnf(size: number): Nnf {
  return { offX: new Int32Array(size), offY: new Int32Array(size), cost: new Int32Array(size) };
}

/** The exact best source of every target by trying all valid sources: the oracle for tiny levels. */
export function exhaustiveNnf(level: PatchLevel, r: number): Nnf {
  const { width } = level;
  const nnf = newNnf(width * level.height);
  for (const c of level.targetList) {
    const cx = c % width;
    const cy = (c - cx) / width;
    let bestCost = Infinity;
    let bestSource = -1;
    for (const q of level.validList) {
      const qx = q % width;
      const qy = (q - qx) / width;
      const cost = patchCost(level, r, cx, cy, qx, qy, bestCost);
      if (beats(cost, q, bestCost, bestSource)) {
        bestCost = cost;
        bestSource = q;
      }
    }
    const sx = bestSource % width;
    nnf.offX[c] = sx - cx;
    nnf.offY[c] = (bestSource - sx) / width - cy;
    nnf.cost[c] = bestCost;
  }
  return nnf;
}

/** Recomputes the cost of every target's current offset, after the estimate the cost reads has changed. */
export function refreshCosts(level: PatchLevel, r: number, nnf: Nnf): void {
  const { width } = level;
  for (const c of level.targetList) {
    const cx = c % width;
    const cy = (c - cx) / width;
    nnf.cost[c] = patchCost(level, r, cx, cy, cx + nnf.offX[c]!, cy + nnf.offY[c]!, Infinity);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// NNF initialisation, prolongation and the search pass
// ---------------------------------------------------------------------------------------------------------------

/** A seeded random valid source for every target. Level `index` is part of the hash so that levels differ. */
export function initialNnf(level: PatchLevel, r: number, seed: number, index: number): Nnf {
  const { width } = level;
  const nnf = newNnf(width * level.height);
  const count = level.validList.length;
  for (const c of level.targetList) {
    const q = level.validList[hash32(seed, index, 0x1f, c) % count]!;
    const cx = c % width;
    const cy = (c - cx) / width;
    const qx = q % width;
    nnf.offX[c] = qx - cx;
    nnf.offY[c] = (q - qx) / width - cy;
  }
  refreshCosts(level, r, nnf);
  return nnf;
}

/**
 * The NNF of `fine` from that of `coarse`: every offset doubled. An offset that does not name a valid source on the
 * fine level is replaced by a seeded random valid one.
 */
export function prolongNnf(
  coarse: PatchLevel,
  coarseNnf: Nnf,
  fine: PatchLevel,
  r: number,
  seed: number,
  index: number
): Nnf {
  const { width } = fine;
  const nnf = newNnf(width * fine.height);
  const count = fine.validList.length;
  for (const c of fine.targetList) {
    const cx = c % width;
    const cy = (c - cx) / width;
    const k = (cy >> 1) * coarse.width + (cx >> 1);
    let ox = 2 * coarseNnf.offX[k]!;
    let oy = 2 * coarseNnf.offY[k]!;
    const qx = cx + ox;
    const qy = cy + oy;
    if (qx < 0 || qx >= width || qy < 0 || qy >= fine.height || fine.valid[qy * width + qx]! === 0) {
      const q = fine.validList[hash32(seed, index, 0x2f, c) % count]!;
      const sx = q % width;
      ox = sx - cx;
      oy = (q - sx) / width - cy;
    }
    nnf.offX[c] = ox;
    nnf.offY[c] = oy;
  }
  refreshCosts(fine, r, nnf);
  return nnf;
}

/** Carries the estimate of the defect from the level above: every defect pixel takes its parent's colour. */
export function prolongEstimate(coarse: PatchLevel, fine: PatchLevel): void {
  const { width, height } = fine;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const f = y * width + x;
      if (fine.defect[f]! === 0) continue;
      const k = (y >> 1) * coarse.width + (x >> 1);
      for (let c = 0; c < 4; c += 1) fine.image[f * 4 + c] = coarse.image[k * 4 + c]!;
    }
  }
}

/** The distance at which a pass also looks for a neighbour's offset, besides distance 1. */
export function jumpDistance(pass: number): number {
  return 2 << (pass & 3);
}

/**
 * One ping-pong pass: every target reads `prev` and writes `next`. Candidates, in order: its own offset, its
 * neighbours' offsets at distance 1 and at `jumpDistance(pass)` (copied, not shifted), then a random search around
 * the best so far with halving radii. Each candidate is kept only if it is a valid source and beats the best under
 * the total order.
 */
export function searchPass(
  level: PatchLevel,
  r: number,
  prev: Nnf,
  next: Nnf,
  seed: number,
  levelIndex: number,
  round: number,
  pass: number
): void {
  const { width, height, valid } = level;
  const jump = jumpDistance(pass);
  const distances = [1, jump];
  const maxRadius = Math.max(width, height);
  for (const c of level.targetList) {
    const cx = c % width;
    const cy = (c - cx) / width;
    let bestX = cx + prev.offX[c]!;
    let bestY = cy + prev.offY[c]!;
    let bestCost = prev.cost[c]!;
    let bestSource = bestY * width + bestX;
    const consider = (qx: number, qy: number): void => {
      if (qx < 0 || qx >= width || qy < 0 || qy >= height) return;
      const q = qy * width + qx;
      if (valid[q]! === 0 || q === bestSource) return;
      const cost = patchCost(level, r, cx, cy, qx, qy, bestCost);
      if (beats(cost, q, bestCost, bestSource)) {
        bestCost = cost;
        bestSource = q;
        bestX = qx;
        bestY = qy;
      }
    };
    for (const d of distances) {
      for (let side = 0; side < 4; side += 1) {
        const nx = cx + (side === 0 ? -d : side === 1 ? d : 0);
        const ny = cy + (side === 2 ? -d : side === 3 ? d : 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const n = ny * width + nx;
        if (level.target[n]! === 0) continue;
        consider(cx + prev.offX[n]!, cy + prev.offY[n]!);
      }
    }
    let radius = maxRadius;
    for (let k = 0; radius >= 1; k += 1, radius >>= 1) {
      const h1 = hash32(seed, levelIndex, round * 256 + pass, c, 2 * k);
      const h2 = hash32(seed, levelIndex, round * 256 + pass, c, 2 * k + 1);
      consider(bestX + (h1 % (2 * radius + 1)) - radius, bestY + (h2 % (2 * radius + 1)) - radius);
    }
    next.offX[c] = bestX - cx;
    next.offY[c] = bestY - cy;
    next.cost[c] = bestCost;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Voting
// ---------------------------------------------------------------------------------------------------------------

/** A patch's mean squared channel error in 1/256 units, rounded down: `floor(256 * cost / (4 * support))`. */
export function meanErrorOf(cost: number, support: number): number {
  return Math.floor((cost * 64) / support);
}

/**
 * The integer coherence weight of a patch of error `m` when the level's scale is `tau`: `2^20 * tau / (tau + m)`,
 * and never below 1. Every defect pixel is covered by the patch centred on it, so with a weight of at least 1 every
 * defect pixel gets a vote; a patch that is far worse than the typical one (and would round to 0) still counts a
 * little, rather than leaving a pixel with no colour at all.
 */
export function coherenceWeight(m: number, tau: number): number {
  return Math.max(1, Math.floor((WEIGHT_ONE * tau) / (tau + m)));
}

/**
 * Revotes every defect pixel from the patches that cover it. Known pixels are untouched. Returns the sum of the
 * patches' mean errors (1/256 units) so a caller can report the mean.
 */
export function votePatches(level: PatchLevel, r: number, nnf: Nnf): number {
  const { width, height, image, defect } = level;
  const targets = level.targetList;
  const errors = new Int32Array(targets.length);
  for (let t = 0; t < targets.length; t += 1) {
    const c = targets[t]!;
    const cx = c % width;
    const cy = (c - cx) / width;
    errors[t] = meanErrorOf(nnf.cost[c]!, comparableSupport(level, r, cx, cy));
  }
  const sorted = Int32Array.from(errors).sort();
  const tau = Math.max(1, sorted.length === 0 ? 1 : sorted[Math.floor(0.75 * (sorted.length - 1))]!);
  const sums = new Float64Array(width * height * 4);
  const weights = new Float64Array(width * height);
  let errorTotal = 0;
  for (let t = 0; t < targets.length; t += 1) {
    const c = targets[t]!;
    const cx = c % width;
    const cy = (c - cx) / width;
    const weight = coherenceWeight(errors[t]!, tau);
    errorTotal += errors[t]!;
    const shift = nnf.offY[c]! * width + nnf.offX[c]!;
    for (let y = Math.max(0, cy - r); y <= Math.min(height - 1, cy + r); y += 1) {
      for (let x = Math.max(0, cx - r); x <= Math.min(width - 1, cx + r); x += 1) {
        const p = y * width + x;
        if (defect[p]! === 0) continue;
        const q = p + shift;
        weights[p] = weights[p]! + weight;
        for (let ch = 0; ch < 4; ch += 1) sums[p * 4 + ch] = sums[p * 4 + ch]! + weight * image[q * 4 + ch]!;
      }
    }
  }
  // Sources are known pixels, so no vote reads a pixel written here; the votes are applied after all are added up.
  // Every defect pixel has a positive weight: the patch centred on it covers it, and every weight is at least 1.
  for (let p = 0; p < width * height; p += 1) {
    if (defect[p]! === 0) continue;
    const w = weights[p]!;
    for (let ch = 0; ch < 4; ch += 1) image[p * 4 + ch] = Math.floor((2 * sums[p * 4 + ch]! + w) / (2 * w));
  }
  return errorTotal;
}

// ---------------------------------------------------------------------------------------------------------------
// Requests, the plan and the job
// ---------------------------------------------------------------------------------------------------------------

type Settings = {
  seed: number;
  roi: Rect;
  radius: number;
  iterations: number;
  rounds: number;
  maxRoiPixels: number;
};

function isWhole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** The settings of a request with the defaults filled in, or the reason it is refused. */
export function resolveSettings(request: PatchMatchRequest): Settings | string {
  const { image } = request;
  if (!isWhole(image.width, 1, 2 ** 24) || !isWhole(image.height, 1, 2 ** 24))
    return 'the image size is not a positive whole number';
  const total = image.width * image.height;
  if (image.data.length !== total * 4) return `the image has ${image.data.length} bytes, expected ${total * 4}`;
  if (request.defect.length !== total) return `the defect mask has ${request.defect.length} entries, expected ${total}`;
  if (request.excluded !== undefined && request.excluded.length !== total) {
    return `the exclusion mask has ${request.excluded.length} entries, expected ${total}`;
  }
  if (!isWhole(request.seed, 0, 0xffffffff)) return 'the seed is not an integer in 0..2^32 - 1';
  const roi = request.roi ?? { x: 0, y: 0, width: image.width, height: image.height };
  if (
    !isWhole(roi.x, 0, image.width - 1) ||
    !isWhole(roi.y, 0, image.height - 1) ||
    !isWhole(roi.width, 1, image.width - roi.x) ||
    !isWhole(roi.height, 1, image.height - roi.y)
  ) {
    return 'the context window is not inside the image';
  }
  const radius = request.radius ?? PATCHMATCH_DEFAULT_RADIUS;
  const iterations = request.iterations ?? PATCHMATCH_DEFAULT_ITERATIONS;
  const rounds = request.rounds ?? PATCHMATCH_DEFAULT_ROUNDS;
  const maxRoiPixels = request.maxRoiPixels ?? PATCHMATCH_MAX_ROI_PIXELS;
  if (!isWhole(radius, 1, PATCHMATCH_MAX_RADIUS))
    return `the patch radius is not a whole number in 1..${PATCHMATCH_MAX_RADIUS}`;
  if (!isWhole(iterations, 1, MAX_ITERATIONS)) return `the pass count is not a whole number in 1..${MAX_ITERATIONS}`;
  if (!isWhole(rounds, 1, MAX_ROUNDS)) return `the round count is not a whole number in 1..${MAX_ROUNDS}`;
  if (!isWhole(maxRoiPixels, 1, PATCHMATCH_MAX_ROI_PIXELS)) {
    return `the context limit is not a whole number in 1..${PATCHMATCH_MAX_ROI_PIXELS}`;
  }
  return { seed: request.seed, roi, radius, iterations, rounds, maxRoiPixels };
}

export type PatchPlan = {
  /** Level 0 is the finest (the ROI itself); the last is the coarsest. */
  levels: PatchLevel[];
  settings: Settings;
  defectCount: number;
};

/**
 * Crops the ROI, builds the pyramid down to the first level on which every target has a known pixel to compare,
 * and refuses before any search when there is nothing to fill, nothing to fill it from, or too little context.
 */
export function planPatchMatch(request: PatchMatchRequest): PatchPlan | { reason: UnsupportedReason; detail: string } {
  const settings = resolveSettings(request);
  if (typeof settings === 'string') return { reason: 'invalid-request', detail: settings };
  const { roi, radius } = settings;
  if (roi.width * roi.height > settings.maxRoiPixels) {
    return {
      reason: 'roi-too-large',
      detail: `a ${roi.width} by ${roi.height} context window is over the limit of ${settings.maxRoiPixels} pixels`,
    };
  }
  const { image } = request;
  const size = roi.width * roi.height;
  const pixels = new Uint8Array(size * 4);
  const defect = new Uint8Array(size);
  const excluded = new Uint8Array(size);
  let defectCount = 0;
  for (let y = 0; y < roi.height; y += 1) {
    for (let x = 0; x < roi.width; x += 1) {
      const from = (roi.y + y) * image.width + roi.x + x;
      const to = y * roi.width + x;
      for (let c = 0; c < 4; c += 1) pixels[to * 4 + c] = image.data[from * 4 + c]!;
      if (request.defect[from]! !== 0) {
        defect[to] = 1;
        defectCount += 1;
      }
      if (request.excluded !== undefined && request.excluded[from]! !== 0) excluded[to] = 1;
    }
  }
  if (defectCount === 0) return { reason: 'no-defect', detail: 'the context window holds no defect pixel' };
  if (defectCount === size) return { reason: 'no-source', detail: 'the whole context window is defect' };
  const levels: PatchLevel[] = [makeLevel(roi.width, roi.height, pixels, defect, excluded)];
  for (;;) {
    const level = levels[levels.length - 1]!;
    finishLevel(level, radius);
    let unsupported = false;
    for (const c of level.targetList) {
      if (level.knownSupport[c]! === 0) {
        unsupported = true;
        break;
      }
    }
    if (!unsupported) {
      if (level.validList.length === 0) {
        return levels.length === 1
          ? {
              reason: 'no-source',
              detail: `no patch of radius ${radius} in the context window avoids the defect and the exclusions`,
            }
          : {
              reason: 'hole-too-large',
              detail: `the defect is only small enough to compare at 1/${2 ** (levels.length - 1)} scale, and at that scale the context window holds no patch of radius ${radius} that avoids it`,
            };
      }
      const comparable = new Uint8Array(level.width * level.height);
      for (let i = 0; i < comparable.length; i += 1) comparable[i] = level.defect[i]! === 0 ? 1 : 0;
      level.comparable = comparable;
      return { levels, settings, defectCount };
    }
    if (levels.length >= MAX_LEVELS || Math.min(level.width, level.height) <= 1) {
      return {
        reason: 'hole-too-large',
        detail: 'the defect is too large for the context window: some patch has nothing known to compare',
      };
    }
    levels.push(restrictLevel(level));
  }
}

type Unit = { kind: 'init' | 'prolong' | 'refresh' | 'search' | 'vote'; level: number; round: number; pass: number };

function unitsOf(levelCount: number, iterations: number, rounds: number): Unit[] {
  const units: Unit[] = [];
  const coarsest = levelCount - 1;
  units.push({ kind: 'init', level: coarsest, round: 0, pass: 0 });
  for (let pass = 0; pass < iterations; pass += 1) units.push({ kind: 'search', level: coarsest, round: 0, pass });
  units.push({ kind: 'vote', level: coarsest, round: 0, pass: 0 });
  for (let level = coarsest - 1; level >= 0; level -= 1) {
    units.push({ kind: 'prolong', level, round: 0, pass: 0 });
    for (let round = 0; round < rounds; round += 1) {
      if (round > 0) units.push({ kind: 'refresh', level, round, pass: 0 });
      for (let pass = 0; pass < iterations; pass += 1) units.push({ kind: 'search', level, round, pass });
      units.push({ kind: 'vote', level, round, pass: 0 });
    }
  }
  return units;
}

/** FNV-1a over a byte array, continued from `hash`. */
function fnv(hash: number, bytes: ArrayLike<number>, from: number, to: number): number {
  let h = hash;
  for (let i = from; i < to; i += 1) h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
  return h;
}

/**
 * A key that changes with every input of the search: seed, parameters, window, and the bytes of the window's image,
 * defect and exclusions (nothing outside the window). It is `null` for a request that would be refused as invalid.
 * A window over the limit is refused whatever it holds, and the refusal names the limit, so its key stops at the
 * settings and the limit and the window is not read.
 */
export function patchMatchKey(request: PatchMatchRequest): string | null {
  const settings = resolveSettings(request);
  if (typeof settings === 'string') return null;
  const { roi } = settings;
  // A window over the limit is refused whatever it holds, so its key is a function of the settings and the limit and
  // the window is not read (hashing it would cost what the refusal exists to avoid).
  const refusedBySize = roi.width * roi.height > settings.maxRoiPixels;
  let h = 0x811c9dc5;
  for (let y = 0; y < roi.height && !refusedBySize; y += 1) {
    const from = (roi.y + y) * request.image.width + roi.x;
    h = fnv(h, request.image.data, from * 4, (from + roi.width) * 4);
    h = fnv(h, request.defect, from, from + roi.width);
    if (request.excluded !== undefined) h = fnv(h, request.excluded, from, from + roi.width);
  }
  const parts = [
    PATCHMATCH_ALGORITHM,
    settings.seed,
    roi.x,
    roi.y,
    roi.width,
    roi.height,
    settings.radius,
    settings.iterations,
    settings.rounds,
  ];
  return `${parts.join(':')}:${request.excluded === undefined ? 0 : 1}:${refusedBySize ? `-${settings.maxRoiPixels}` : h.toString(16)}`;
}

/**
 * A request as a job that runs in bounded units (one initialisation, one search pass, one vote, one prolongation).
 * The units, their order and their seeds are fixed by the request, so any way of stepping gives the same pixels.
 * `cancel` stops the job; `finish(liveKey)` returns the result only for a job that ran to the end, was not
 * cancelled and whose key is `liveKey`.
 */
export class PatchMatchJob {
  readonly key: string | null;
  private readonly early: PatchMatchResult | null;
  private readonly plan: PatchPlan | null;
  private readonly units: Unit[];
  private position = 0;
  private cancelled = false;
  private current: Nnf | null = null;
  private spare: Nnf | null = null;
  private errorTotal = 0;
  private finished: PatchMatchResult | null = null;

  constructor(request: PatchMatchRequest) {
    this.key = patchMatchKey(request);
    const planned = planPatchMatch(request);
    if ('reason' in planned) {
      this.early = { kind: 'unsupported', reason: planned.reason, detail: planned.detail };
      this.plan = null;
      this.units = [];
    } else {
      this.early = null;
      this.plan = planned;
      this.units = unitsOf(planned.levels.length, planned.settings.iterations, planned.settings.rounds);
    }
  }

  /** The number of units in all, 0 for a request that was refused. */
  get unitCount(): number {
    return this.units.length;
  }

  get done(): boolean {
    return this.early !== null || this.position >= this.units.length;
  }

  cancel(): void {
    this.cancelled = true;
  }

  /** Runs up to `maxUnits` units (at least one). Returns whether the job is finished. */
  step(maxUnits = 1): boolean {
    if (this.cancelled || this.early !== null) return this.done && !this.cancelled;
    const plan = this.plan!;
    const { radius, seed } = plan.settings;
    const budget = Math.max(1, Math.floor(maxUnits));
    for (let n = 0; n < budget && this.position < this.units.length; n += 1) {
      const unit = this.units[this.position]!;
      const level = plan.levels[unit.level]!;
      if (unit.kind === 'init') {
        this.current = initialNnf(level, radius, seed, unit.level);
        this.spare = newNnf(level.width * level.height);
      } else if (unit.kind === 'prolong') {
        const coarse = plan.levels[unit.level + 1]!;
        prolongEstimate(coarse, level);
        this.current = prolongNnf(coarse, this.current!, level, radius, seed, unit.level);
        this.spare = newNnf(level.width * level.height);
      } else if (unit.kind === 'refresh') {
        refreshCosts(level, radius, this.current!);
      } else if (unit.kind === 'search') {
        searchPass(level, radius, this.current!, this.spare!, seed, unit.level, unit.round, unit.pass);
        const swap = this.current!;
        this.current = this.spare;
        this.spare = swap;
      } else {
        this.errorTotal = votePatches(level, radius, this.current!);
      }
      this.position += 1;
    }
    return this.done;
  }

  /**
   * Runs to the end and returns the result (the refusal, for a request that was refused). A cancelled job has no
   * result to give, and throws rather than hand out the pixels of a search that did not finish.
   */
  run(): PatchMatchResult {
    if (this.cancelled) throw new Error('the PatchMatch job was cancelled');
    while (!this.step(64));
    return this.result();
  }

  private result(): PatchMatchResult {
    if (this.early !== null) return this.early;
    if (this.finished === null) {
      const plan = this.plan!;
      const finest = plan.levels[0]!;
      const { roi, radius, iterations, rounds, seed } = plan.settings;
      this.finished = {
        kind: 'synthesized',
        algorithm: PATCHMATCH_ALGORITHM,
        seed,
        radius,
        iterations,
        rounds,
        roi,
        levels: plan.levels.length,
        pixels: Uint8ClampedArray.from(finest.image),
        defectCount: plan.defectCount,
        meanError: Math.floor(this.errorTotal / Math.max(1, finest.targetList.length)),
      };
    }
    return this.finished;
  }

  /** The result of a finished, uncancelled job whose key is the live one; otherwise null. */
  finish(liveKey: string | null): PatchMatchResult | null {
    if (this.cancelled || !this.done || this.key !== liveKey) return null;
    return this.result();
  }
}

/** Runs a request to the end. Equal requests give equal pixels on every engine: the arithmetic is integer. */
export function synthesize(request: PatchMatchRequest): PatchMatchResult {
  return new PatchMatchJob(request).run();
}

/**
 * An upper bound on the bytes a request of this size needs, to be checked BEFORE the search. Per pixel of a level:
 * the image (4), the masks (defect, bad, valid, target, comparable: 5), the support counts (4) and the two lists
 * (up to 4 + 4); the NNF pair of the two finest levels at 12 each way; and the finest level's vote buffers
 * (8 per channel sum, 8 for the weight, 4 for the error, 4 for its sorted copy).
 */
export function patchMatchWorkspaceBytes(width: number, height: number): number {
  let levels = 0;
  let w = width;
  let h = height;
  let levelBytes = 0;
  const sizes: number[] = [];
  while (levels < MAX_LEVELS) {
    sizes.push(w * h);
    levelBytes += w * h * (4 + 5 + 4 + 8);
    levels += 1;
    if (w <= 1 && h <= 1) break;
    w = Math.ceil(w / 2);
    h = Math.ceil(h / 2);
  }
  const nnf = 24 * ((sizes[0] ?? 0) + (sizes[1] ?? 0));
  const vote = (sizes[0] ?? 0) * (32 + 8 + 4 + 4);
  return levelBytes + nnf + vote;
}
