import { describe, expect, it } from 'vitest';

import {
  PATCHMATCH_ALGORITHM,
  PATCHMATCH_DEFAULT_ITERATIONS,
  PATCHMATCH_DEFAULT_RADIUS,
  PATCHMATCH_DEFAULT_ROUNDS,
  PATCHMATCH_MAX_RADIUS,
  PATCHMATCH_MAX_ROI_PIXELS,
  PatchMatchJob,
  beats,
  coherenceWeight,
  comparableSupport,
  exhaustiveNnf,
  finishLevel,
  footprintCounts,
  hash32,
  initialNnf,
  jumpDistance,
  makeLevel,
  meanErrorOf,
  meanRound,
  newNnf,
  patchCost,
  patchMatchKey,
  patchMatchWorkspaceBytes,
  planPatchMatch,
  prolongEstimate,
  prolongNnf,
  refreshCosts,
  resolveSettings,
  restrictLevel,
  searchPass,
  synthesize,
  votePatches,
  type Nnf,
  type PatchLevel,
  type PatchMatchRequest,
  type PatchMatchResult,
} from '../patchmatch.ts';

type Pixel = [number, number, number, number];

/** Deterministic pseudo-random numbers in [0, 1), so that a failing fixture can be reproduced. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

type LevelOptions = { excluded?: (x: number, y: number) => boolean; knownOnly?: boolean };

/** A finished level built from per-pixel functions. `knownOnly` makes only known pixels comparable. */
function levelOf(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Pixel,
  isDefect: (x: number, y: number) => boolean,
  r: number,
  options: LevelOptions = {}
): PatchLevel {
  const image = new Uint8Array(width * height * 4);
  const defect = new Uint8Array(width * height);
  const excluded = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      image.set(pixel(x, y), (y * width + x) * 4);
      if (isDefect(x, y)) defect[y * width + x] = 1;
      if (options.excluded?.(x, y)) excluded[y * width + x] = 1;
    }
  }
  const level = makeLevel(width, height, image, defect, options.excluded ? excluded : null);
  finishLevel(level, r);
  if (options.knownOnly) level.comparable = Uint8Array.from(defect, (d) => (d === 0 ? 1 : 0));
  return level;
}

const noisePixel =
  (seed: number) =>
  (x: number, y: number): Pixel => {
    const r = rng(seed + x * 7919 + y * 104729);
    r();
    return [Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256), 255];
  };

const inRect = (x0: number, y0: number, w: number, h: number) => (x: number, y: number) =>
  x >= x0 && x < x0 + w && y >= y0 && y < y0 + h;

// ---- brute-force definitions, written from the text of the contract and sharing nothing with the module -------

function bruteValid(level: PatchLevel, r: number, x: number, y: number): boolean {
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const px = x + dx;
      const py = y + dy;
      if (px < 0 || px >= level.width || py < 0 || py >= level.height) return false;
      if (level.bad[py * level.width + px] !== 0) return false;
    }
  }
  return true;
}

function bruteFootprint(level: PatchLevel, r: number, x: number, y: number): number[] {
  const out: number[] = [];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const px = x + dx;
      const py = y + dy;
      if (px >= 0 && px < level.width && py >= 0 && py < level.height) out.push(py * level.width + px);
    }
  }
  return out;
}

function bruteCost(level: PatchLevel, r: number, cx: number, cy: number, qx: number, qy: number): number {
  let sum = 0;
  for (const p of bruteFootprint(level, r, cx, cy)) {
    if (level.comparable && level.comparable[p] === 0) continue;
    const px = p % level.width;
    const py = (p - px) / level.width;
    const q = (qy + (py - cy)) * level.width + qx + (px - cx);
    for (let c = 0; c < 4; c++) sum += (level.image[p * 4 + c]! - level.image[q * 4 + c]!) ** 2;
  }
  return sum;
}

/** The best source of one target by trying EVERY pixel as a source centre and judging validity from scratch. */
function naiveBest(level: PatchLevel, r: number, cx: number, cy: number): { source: number; cost: number } {
  let best = { source: -1, cost: Infinity };
  for (let qy = 0; qy < level.height; qy++) {
    for (let qx = 0; qx < level.width; qx++) {
      if (!bruteValid(level, r, qx, qy)) continue;
      const cost = bruteCost(level, r, cx, cy, qx, qy);
      const source = qy * level.width + qx;
      if (cost < best.cost || (cost === best.cost && source < best.source)) best = { source, cost };
    }
  }
  return best;
}

function sourceOf(level: PatchLevel, nnf: Nnf, c: number): { x: number; y: number } {
  const cx = c % level.width;
  const cy = (c - cx) / level.width;
  return { x: cx + nnf.offX[c]!, y: cy + nnf.offY[c]! };
}

function sumCost(level: PatchLevel, nnf: Nnf): number {
  let total = 0;
  for (const c of level.targetList) total += nnf.cost[c]!;
  return total;
}

// ---- hash ---------------------------------------------------------------------------------------------------------

describe('hash32', () => {
  it('is a pure function with pinned values, so the same seed gives the same search on every engine', () => {
    expect(hash32(0)).toBe(1169943761);
    expect(hash32(1, 2, 3, 4, 5)).toBe(86166514);
    expect(hash32(0xffffffff, 1)).toBe(2098028024);
    expect(hash32(7, 1, 2, 3, 4)).toBe(hash32(7, 1, 2, 3, 4));
  });

  it('changes with every argument, and the arguments are not interchangeable', () => {
    const random = rng(1);
    for (let k = 0; k < 400; k++) {
      const args = [0, 1, 2, 3, 4].map(() => Math.floor(random() * 1e6));
      const base = hash32(args[0]!, args[1], args[2], args[3], args[4]);
      for (let position = 0; position < 5; position++) {
        const changed = [...args];
        changed[position] = changed[position]! + 1;
        expect(hash32(changed[0]!, changed[1], changed[2], changed[3], changed[4])).not.toBe(base);
      }
      expect(hash32(args[0]!, args[2], args[1], args[3], args[4])).not.toBe(
        hash32(args[0]!, args[1], args[2], args[3], args[4])
      );
    }
  });

  it('spreads consecutive counters over all residues, as a modulo pick needs', () => {
    const buckets = new Array<number>(16).fill(0);
    for (let i = 0; i < 4096; i++) buckets[hash32(3, i, 9) % 16]!++;
    for (const count of buckets) {
      expect(count).toBeGreaterThan(256 * 0.8);
      expect(count).toBeLessThan(256 * 1.2);
    }
    expect(new Set(Array.from({ length: 5000 }, (_, i) => hash32(5, i))).size).toBe(5000);
  });
});

// ---- restriction and footprints -----------------------------------------------------------------------------------

describe('meanRound and the 2x restriction', () => {
  it('rounds the mean of integers half up, exactly', () => {
    expect(meanRound(0, 1)).toBe(0);
    expect(meanRound(5, 2)).toBe(3); // 2.5
    expect(meanRound(4, 2)).toBe(2);
    expect(meanRound(7, 4)).toBe(2); // 1.75
    expect(meanRound(6, 4)).toBe(2); // 1.5
    expect(meanRound(5, 4)).toBe(1); // 1.25
    expect(meanRound(10, 3)).toBe(3); // 3.33
    expect(meanRound(11, 3)).toBe(4); // 3.67
    expect(meanRound(255 * 4, 4)).toBe(255);
    for (let count = 1; count <= 4; count++) {
      for (let sum = 0; sum <= 255 * count; sum += 7) expect(meanRound(sum, count)).toBe(Math.floor(sum / count + 0.5));
    }
  });

  it('halves the size rounding up, averages the known pixels of each 2x2 block and ORs defect and bad', () => {
    const level = levelOf(
      5,
      3,
      (x, y) => [10 * x + y, 200 - 3 * x, 7, 255],
      (x, y) => x === 2 && y === 0,
      1,
      { excluded: (x, y) => x === 4 && y === 2 }
    );
    const coarse = restrictLevel(level);
    expect([coarse.width, coarse.height]).toEqual([3, 2]);
    // Block (0, 0): pixels (0,0) (1,0) (0,1) (1,1), all known.
    const px = (x: number, y: number, c: number) => level.image[(y * 5 + x) * 4 + c]!;
    for (let c = 0; c < 4; c++) {
      expect(coarse.image[c]).toBe(meanRound(px(0, 0, c) + px(1, 0, c) + px(0, 1, c) + px(1, 1, c), 4));
    }
    // Block (1, 0) holds the defect (2, 0): its colour is the mean of the three known pixels, and it is defect.
    expect(coarse.defect[1]).toBe(1);
    expect(coarse.bad[1]).toBe(1);
    for (let c = 0; c < 4; c++) {
      expect(coarse.image[4 + c]).toBe(meanRound(px(3, 0, c) + px(2, 1, c) + px(3, 1, c), 3));
    }
    // Block (2, 1) is the 1x1 corner (4, 2), which is excluded: bad but not defect, colour = that pixel.
    expect(coarse.defect[5]).toBe(0);
    expect(coarse.bad[5]).toBe(1);
    for (let c = 0; c < 4; c++) expect(coarse.image[5 * 4 + c]).toBe(px(4, 2, c));
    // Block (2, 0) is the 1x2 strip of column 4: mean of two pixels, not four.
    for (let c = 0; c < 4; c++) expect(coarse.image[2 * 4 + c]).toBe(meanRound(px(4, 0, c) + px(4, 1, c), 2));
    // Everything else is clean.
    expect([...coarse.defect]).toEqual([0, 1, 0, 0, 0, 0]);
    expect([...coarse.bad]).toEqual([0, 1, 0, 0, 0, 1]);
  });

  it('never reads the colour of a defect pixel, and a block that is all defect is 0 and defect', () => {
    const base = levelOf(
      4,
      4,
      () => [100, 100, 100, 255],
      (x, y) => x < 2 && y < 2,
      1
    );
    const stale = levelOf(
      4,
      4,
      (x, y) => (x < 2 && y < 2 ? [255, 0, 255, 9] : [100, 100, 100, 255]),
      (x, y) => x < 2 && y < 2,
      1
    );
    expect([...restrictLevel(stale).image]).toEqual([...restrictLevel(base).image]);
    const coarse = restrictLevel(base);
    expect([...coarse.image.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect(coarse.defect[0]).toBe(1);
    expect([...coarse.image.subarray(4, 8)]).toEqual([100, 100, 100, 255]);
  });

  it('a 1x1 level restricts to 1x1', () => {
    const level = levelOf(
      1,
      1,
      () => [3, 4, 5, 6],
      () => false,
      1
    );
    const coarse = restrictLevel(level);
    expect([coarse.width, coarse.height, ...coarse.image]).toEqual([1, 1, 3, 4, 5, 6]);
  });
});

describe('footprintCounts', () => {
  it('counts the nonzero entries of every clipped footprint, as a brute-force sum does', () => {
    const random = rng(4);
    for (let trial = 0; trial < 60; trial++) {
      const width = 1 + Math.floor(random() * 9);
      const height = 1 + Math.floor(random() * 9);
      const r = 1 + Math.floor(random() * 4);
      const mask = Uint8Array.from({ length: width * height }, () =>
        random() < 0.3 ? 1 + Math.floor(random() * 3) : 0
      );
      const counts = footprintCounts(mask, width, height, r);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let expected = 0;
          for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
              const px = x + dx;
              const py = y + dy;
              if (px >= 0 && px < width && py >= 0 && py < height && mask[py * width + px] !== 0) expected++;
            }
          }
          expect(counts[y * width + x]).toBe(expected);
        }
      }
    }
  });
});

// ---- levels: valid sources and targets ---------------------------------------------------------------------------

describe('finishLevel', () => {
  it('marks a source valid only when its whole footprint is inside and free of defect and exclusions', () => {
    const random = rng(8);
    for (let trial = 0; trial < 80; trial++) {
      const width = 3 + Math.floor(random() * 10);
      const height = 3 + Math.floor(random() * 10);
      const r = 1 + Math.floor(random() * 3);
      const defectMap = Uint8Array.from({ length: width * height }, () => (random() < 0.08 ? 1 : 0));
      const excludedMap = Uint8Array.from({ length: width * height }, () => (random() < 0.06 ? 1 : 0));
      const level = levelOf(
        width,
        height,
        () => [1, 2, 3, 4],
        (x, y) => defectMap[y * width + x] === 1,
        r,
        {
          excluded: (x, y) => excludedMap[y * width + x] === 1,
        }
      );
      let validCount = 0;
      let targetCount = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          const valid = bruteValid(level, r, x, y);
          const footprint = bruteFootprint(level, r, x, y);
          const defects = footprint.filter((p) => level.defect[p] === 1).length;
          expect(level.valid[i] === 1).toBe(valid);
          expect(level.target[i] === 1).toBe(defects > 0);
          if (defects > 0) expect(level.knownSupport[i]).toBe(footprint.length - defects);
          else expect(level.knownSupport[i]).toBe(0);
          if (valid) validCount++;
          if (defects > 0) targetCount++;
        }
      }
      expect(level.validList.length).toBe(validCount);
      expect(level.targetList.length).toBe(targetCount);
      expect([...level.validList]).toEqual([...level.validList].sort((a, b) => a - b));
      expect([...level.targetList]).toEqual([...level.targetList].sort((a, b) => a - b));
      for (const i of level.validList) expect(level.valid[i]).toBe(1);
      for (const i of level.targetList) expect(level.target[i]).toBe(1);
    }
  });

  it('a defect pixel is bad, so no valid source covers it; an exclusion is bad but not defect', () => {
    const level = levelOf(
      9,
      9,
      () => [0, 0, 0, 255],
      (x, y) => x === 4 && y === 4,
      2,
      { excluded: (x, y) => x === 1 && y === 1 }
    );
    expect(level.bad[4 * 9 + 4]).toBe(1);
    expect(level.bad[1 * 9 + 1]).toBe(1);
    expect(level.defect[1 * 9 + 1]).toBe(0);
    expect(level.target[1 * 9 + 1]).toBe(0);
    // r = 2 on 9x9: centres 2..6, minus those whose 5x5 footprint touches (4, 4) or (1, 1): none of 2..6 x 2..6
    // avoids (4, 4), so no source is valid at all.
    expect(level.validList.length).toBe(0);
  });
});

// ---- cost, support and the total order ---------------------------------------------------------------------------

describe('patchCost and the total order', () => {
  it('is the sum of squared channel differences over the target footprint, by hand', () => {
    // 5x1 rows: r = 1 clips the footprint to the 3x1 strip.
    const colours: Pixel[] = [
      [10, 20, 30, 40],
      [11, 22, 33, 44],
      [12, 24, 36, 48],
      [100, 100, 100, 100],
      [101, 99, 100, 98],
    ];
    const level = levelOf(
      5,
      1,
      (x) => colours[x]!,
      () => false,
      1
    );
    // target centre 1 (footprint 0..2), source centre 3 (footprint 2..4)... the source must be inside: 1..3 is c = 2.
    // Compare centre 1 against source centre 3: shift 2. Pairs: (0,2) (1,3) (2,4).
    const expected =
      (10 - 12) ** 2 +
      (20 - 24) ** 2 +
      (30 - 36) ** 2 +
      (40 - 48) ** 2 +
      (11 - 100) ** 2 +
      (22 - 100) ** 2 +
      (33 - 100) ** 2 +
      (44 - 100) ** 2 +
      (12 - 101) ** 2 +
      (24 - 99) ** 2 +
      (36 - 100) ** 2 +
      (48 - 98) ** 2;
    expect(patchCost(level, 1, 1, 0, 3, 0, Infinity)).toBe(expected);
    expect(patchCost(level, 1, 1, 0, 3, 0, Infinity)).toBe(bruteCost(level, 1, 1, 0, 3, 0));
    // A patch costs nothing against itself.
    expect(patchCost(level, 1, 2, 0, 2, 0, Infinity)).toBe(0);
  });

  it('on the coarsest level compares only the known pixels of the target', () => {
    const pixel = (x: number): Pixel => [x * 10, 0, 0, 255];
    const open = levelOf(6, 1, pixel, (x) => x === 1, 1);
    const known = levelOf(6, 1, pixel, (x) => x === 1, 1, { knownOnly: true });
    // Target centre 1 (footprint 0..2, pixel 1 is defect), source centre 4 (footprint 3..5): shift 3.
    const all = (0 - 30) ** 2 + (10 - 40) ** 2 + (20 - 50) ** 2;
    const withoutDefect = (0 - 30) ** 2 + (20 - 50) ** 2;
    expect(patchCost(open, 1, 1, 0, 4, 0, Infinity)).toBe(all);
    expect(patchCost(known, 1, 1, 0, 4, 0, Infinity)).toBe(withoutDefect);
    expect(comparableSupport(open, 1, 1, 0)).toBe(3);
    expect(comparableSupport(known, 1, 1, 0)).toBe(2);
    expect(comparableSupport(known, 1, 0, 0)).toBe(1); // clipped to pixels 0..1, of which 1 is defect
  });

  it('stops early above the limit, and is exact at or below it', () => {
    const level = levelOf(12, 12, noisePixel(3), () => false, 2);
    const exact = patchCost(level, 2, 4, 4, 8, 8, Infinity);
    expect(patchCost(level, 2, 4, 4, 8, 8, exact)).toBe(exact);
    expect(patchCost(level, 2, 4, 4, 8, 8, exact + 1)).toBe(exact);
    const early = patchCost(level, 2, 4, 4, 8, 8, 10);
    expect(early).toBeGreaterThan(10);
    expect(early).toBeLessThanOrEqual(exact);
  });

  it('orders candidates by cost, then by the source index', () => {
    expect(beats(1, 9, 2, 0)).toBe(true);
    expect(beats(3, 0, 2, 9)).toBe(false);
    expect(beats(2, 3, 2, 4)).toBe(true);
    expect(beats(2, 4, 2, 3)).toBe(false);
    expect(beats(2, 4, 2, 4)).toBe(false);
    expect(beats(0, 0, Infinity, -1)).toBe(true);
  });

  it('meanErrorOf and coherenceWeight are the integer formulas of the contract', () => {
    expect(meanErrorOf(0, 5)).toBe(0);
    expect(meanErrorOf(4 * 255 * 255, 1)).toBe(256 * 255 * 255); // every channel off by 255
    expect(meanErrorOf(10, 3)).toBe(Math.floor((10 * 64) / 3));
    expect(meanErrorOf(1, 64)).toBe(1);
    expect(meanErrorOf(1, 65)).toBe(0);
    expect(coherenceWeight(0, 5)).toBe(2 ** 20);
    expect(coherenceWeight(5, 5)).toBe(2 ** 19);
    expect(coherenceWeight(15, 5)).toBe(Math.floor((2 ** 20 * 5) / 20));
    // 2^20 / (1e7 + 1) rounds to 0, and the weight is held at 1 so that the patch still votes.
    expect(coherenceWeight(1e7, 1)).toBe(1);
    expect(coherenceWeight(2 ** 20 - 1, 1)).toBe(1);
    expect(coherenceWeight(2 ** 20 - 2, 1)).toBe(1);
    expect(coherenceWeight(2 ** 19, 1)).toBe(1);
    expect(coherenceWeight(2 ** 19 - 1, 1)).toBe(2);
  });
});

// ---- the oracle --------------------------------------------------------------------------------------------------

describe('exhaustiveNnf', () => {
  it('finds the unique best source of every target, as an independent brute force does', () => {
    const random = rng(12);
    for (let trial = 0; trial < 12; trial++) {
      const width = 9 + Math.floor(random() * 6);
      const height = 9 + Math.floor(random() * 6);
      const r = 1 + Math.floor(random() * 2);
      const hx = 3 + Math.floor(random() * 3);
      const hy = 3 + Math.floor(random() * 3);
      const level = levelOf(width, height, noisePixel(trial * 31), inRect(hx, hy, 3, 2), r, {
        knownOnly: trial % 2 === 0,
        excluded: trial % 3 === 0 ? (x, y) => x === 0 || y === height - 1 : undefined,
      });
      const oracle = exhaustiveNnf(level, r);
      expect(level.targetList.length).toBeGreaterThan(0);
      for (const c of level.targetList) {
        const cx = c % width;
        const cy = (c - cx) / width;
        const best = naiveBest(level, r, cx, cy);
        expect(oracle.cost[c]).toBe(best.cost);
        expect(cx + oracle.offX[c]! + (cy + oracle.offY[c]!) * width).toBe(best.source);
      }
    }
  });

  it('breaks an exact tie by the lowest source index', () => {
    // A flat image: every valid source costs 0, so the winner is the first valid centre in raster order.
    const level = levelOf(10, 10, () => [5, 5, 5, 5], inRect(4, 4, 2, 2), 1);
    const oracle = exhaustiveNnf(level, 1);
    for (const c of level.targetList) {
      expect(sourceOf(level, oracle, c)).toEqual({
        x: level.validList[0]! % 10,
        y: Math.floor(level.validList[0]! / 10),
      });
      expect(oracle.cost[c]).toBe(0);
    }
    expect(level.validList[0]).toBe(1 * 10 + 1);
  });
});

// ---- the search ---------------------------------------------------------------------------------------------------

describe('searchPass', () => {
  const r = 2;
  const texture = (seed: number) => levelOf(40, 40, noisePixel(seed), inRect(17, 17, 5, 5), r, { knownOnly: true });

  it('starts from valid sources, and a pass never makes a target worse or names an invalid source', () => {
    for (let trial = 0; trial < 4; trial++) {
      const level = texture(trial);
      let current = initialNnf(level, r, trial, 0);
      let spare = newNnf(level.width * level.height);
      for (const c of level.targetList) {
        const source = sourceOf(level, current, c);
        expect(level.valid[source.y * level.width + source.x]).toBe(1);
        expect(current.cost[c]).toBe(bruteCost(level, r, c % 40, Math.floor(c / 40), source.x, source.y));
      }
      for (let pass = 0; pass < 6; pass++) {
        searchPass(level, r, current, spare, trial, 0, 0, pass);
        for (const c of level.targetList) {
          expect(spare.cost[c]!).toBeLessThanOrEqual(current.cost[c]!);
          const source = sourceOf(level, spare, c);
          expect(level.valid[source.y * level.width + source.x]).toBe(1);
          expect(spare.cost[c]).toBe(bruteCost(level, r, c % 40, Math.floor(c / 40), source.x, source.y));
        }
        [current, spare] = [spare, current];
      }
    }
  });

  it('does not depend on the order in which the targets are visited (a tile can be searched on its own)', () => {
    const level = texture(5);
    const reversed: PatchLevel = { ...level, targetList: Int32Array.from(level.targetList).reverse() };
    let a = initialNnf(level, r, 5, 0);
    let b = initialNnf(reversed, r, 5, 0);
    let spareA = newNnf(1600);
    let spareB = newNnf(1600);
    for (let pass = 0; pass < 4; pass++) {
      searchPass(level, r, a, spareA, 5, 0, 0, pass);
      searchPass(reversed, r, b, spareB, 5, 0, 0, pass);
      [a, spareA] = [spareA, a];
      [b, spareB] = [spareB, b];
      for (const c of level.targetList) {
        expect([a.offX[c], a.offY[c], a.cost[c]]).toEqual([b.offX[c], b.offY[c], b.cost[c]]);
      }
    }
  });

  it('is ping-pong: a pass reads only the previous field, never its own writes', () => {
    const level = texture(6);
    const prev = initialNnf(level, r, 6, 0);
    const frozen = {
      offX: Int32Array.from(prev.offX),
      offY: Int32Array.from(prev.offY),
      cost: Int32Array.from(prev.cost),
    };
    const next = newNnf(1600);
    searchPass(level, r, prev, next, 6, 0, 0, 0);
    expect([...prev.offX]).toEqual([...frozen.offX]);
    expect([...prev.offY]).toEqual([...frozen.offY]);
    expect([...prev.cost]).toEqual([...frozen.cost]);
    // Writing into the previous buffer itself would let a target read a neighbour's new value: it must differ.
    const inPlace = {
      offX: Int32Array.from(prev.offX),
      offY: Int32Array.from(prev.offY),
      cost: Int32Array.from(prev.cost),
    };
    searchPass(level, r, inPlace, inPlace, 6, 0, 0, 0);
    expect([...inPlace.cost]).not.toEqual([...next.cost]);
  });

  it("copies a neighbour's offset (it does not add the displacement), at distance 1 and at the pass's jump distance", () => {
    // The right half of the image repeats the left half, so offset (-30, 0) matches exactly for every target of a
    // hole in the right half.
    const width = 60;
    const left = noisePixel(77);
    const level = levelOf(width, 30, (x, y) => left(x % 30, y), inRect(40, 12, 6, 6), 3, { knownOnly: true });
    const truth = { x: -30, y: 0 };
    const centre = 14 * width + 42;
    const current = initialNnf(level, 3, 1, 0);
    current.offX[centre] = truth.x;
    current.offY[centre] = truth.y;
    current.cost[centre] = 0;
    expect(patchCost(level, 3, 42, 14, 42 - 30, 14, Infinity)).toBe(0);
    for (const pass of [0, 1, 2, 3]) {
      const next = newNnf(width * 30);
      const jump = jumpDistance(pass);
      searchPass(level, 3, current, next, 1, 0, 0, pass);
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
        [jump, 0],
        [-jump, 0],
        [0, jump],
        [0, -jump],
      ] as const) {
        const n = (14 + dy) * width + 42 + dx;
        if (level.target[n] !== 1) continue;
        expect([next.offX[n], next.offY[n], next.cost[n]]).toEqual([truth.x, truth.y, 0]);
      }
      // Adding the neighbour's displacement as well would aim at a patch that is not the match.
      expect(patchCost(level, 3, 43, 14, 43 + 1 - 30, 14, Infinity)).toBeGreaterThan(0);
    }
    expect([jumpDistance(0), jumpDistance(1), jumpDistance(2), jumpDistance(3), jumpDistance(4)]).toEqual([
      2, 4, 8, 16, 2,
    ]);
  });

  it('propagates one rigid offset over the whole hole and ends at the exact optimum', () => {
    const width = 60;
    const left = noisePixel(78);
    const level = levelOf(width, 30, (x, y) => left(x % 30, y), inRect(40, 12, 6, 6), 3, { knownOnly: true });
    const oracle = exhaustiveNnf(level, 3);
    let current = initialNnf(level, 3, 2, 0);
    let spare = newNnf(width * 30);
    for (let pass = 0; pass < 16; pass++) {
      searchPass(level, 3, current, spare, 2, 0, 0, pass);
      [current, spare] = [spare, current];
    }
    for (const c of level.targetList) {
      expect([oracle.offX[c], oracle.offY[c], oracle.cost[c]]).toEqual([-30, 0, 0]);
      expect([current.offX[c], current.offY[c], current.cost[c]]).toEqual([-30, 0, 0]);
    }
  });

  it('gets close to the oracle on a texture with no structure to propagate', () => {
    // iid noise has nothing to continue, so the search is judged on the cost it reaches, not on the offsets.
    let found = 0;
    let total = 0;
    let costRatioSum = 0;
    for (let trial = 0; trial < 4; trial++) {
      const level = texture(100 + trial);
      const oracle = exhaustiveNnf(level, r);
      let current = initialNnf(level, r, trial, 0);
      let spare = newNnf(1600);
      const first = sumCost(level, current);
      for (let pass = 0; pass < 8; pass++) {
        searchPass(level, r, current, spare, trial, 0, 0, pass);
        [current, spare] = [spare, current];
      }
      const costs = sumCost(level, current);
      expect(costs).toBeGreaterThanOrEqual(sumCost(level, oracle));
      expect(costs).toBeLessThan(first / 5);
      costRatioSum += costs / sumCost(level, oracle);
      for (const c of level.targetList) {
        total++;
        if (current.cost[c] === oracle.cost[c]) found++;
      }
    }
    expect(found / total).toBeGreaterThan(0.35);
    expect(costRatioSum / 4).toBeLessThan(3);
  });
});

describe('refreshCosts', () => {
  it('recomputes every target cost against the current estimate and leaves the offsets alone', () => {
    const r = 2;
    const level = levelOf(30, 30, noisePixel(21), inRect(12, 12, 4, 4), r);
    const nnf = initialNnf(level, r, 3, 0);
    const offsets = [Int32Array.from(nnf.offX), Int32Array.from(nnf.offY)];
    const stale = Int32Array.from(nnf.cost);
    for (const c of level.targetList) {
      const cx = c % 30;
      const cy = (c - cx) / 30;
      expect(nnf.cost[c]).toBe(bruteCost(level, r, cx, cy, cx + nnf.offX[c]!, cy + nnf.offY[c]!));
    }
    // The estimate is replaced, as a vote does: every defect pixel becomes a new colour.
    for (let i = 0; i < 900; i++) if (level.defect[i] === 1) level.image.set([200, 10, 90, 255], i * 4);
    refreshCosts(level, r, nnf);
    expect([...nnf.offX]).toEqual([...offsets[0]!]);
    expect([...nnf.offY]).toEqual([...offsets[1]!]);
    let changed = 0;
    for (const c of level.targetList) {
      const cx = c % 30;
      const cy = (c - cx) / 30;
      expect(nnf.cost[c]).toBe(bruteCost(level, r, cx, cy, cx + nnf.offX[c]!, cy + nnf.offY[c]!));
      if (nnf.cost[c] !== stale[c]) changed++;
    }
    expect(changed).toBeGreaterThan(level.targetList.length / 2);
    // Pixels that are not targets are not written.
    for (let i = 0; i < 900; i++) if (level.target[i] === 0) expect(nnf.cost[i]).toBe(0);
  });
});

// ---- pyramid: prolongation ---------------------------------------------------------------------------------------

describe('prolongation', () => {
  it('doubles the offsets of the level above, and the four fine pixels of a coarse one keep the same offset', () => {
    const r = 1;
    const fine = levelOf(20, 20, noisePixel(9), inRect(8, 8, 3, 3), r);
    const coarse = restrictLevel(fine);
    finishLevel(coarse, r);
    // A coarse NNF that names a valid coarse source for every coarse target: pick the same offset for all.
    const coarseNnf = newNnf(coarse.width * coarse.height);
    for (const c of coarse.targetList) {
      coarseNnf.offX[c] = -4;
      coarseNnf.offY[c] = -3;
    }
    const nnf = prolongNnf(coarse, coarseNnf, fine, r, 1, 0);
    let kept = 0;
    for (const c of fine.targetList) {
      const source = sourceOf(fine, nnf, c);
      expect(fine.valid[source.y * 20 + source.x]).toBe(1);
      if (nnf.offX[c] === -8 && nnf.offY[c] === -6) kept++;
      expect(nnf.cost[c]).toBe(bruteCost(fine, r, c % 20, Math.floor(c / 20), source.x, source.y));
    }
    expect(kept).toBeGreaterThan(0);
    // Every target whose doubled offset is a valid source took it, siblings of one coarse pixel alike.
    for (const c of fine.targetList) {
      const cx = c % 20;
      const cy = (c - cx) / 20;
      const qx = cx - 8;
      const qy = cy - 6;
      const valid = qx >= 0 && qx < 20 && qy >= 0 && qy < 20 && fine.valid[qy * 20 + qx] === 1;
      expect(nnf.offX[c] === -8 && nnf.offY[c] === -6).toBe(valid);
    }
  });

  it('replaces a doubled offset that is not a valid source by a seeded valid one, the same every time', () => {
    const r = 1;
    const fine = levelOf(16, 16, noisePixel(10), inRect(6, 6, 3, 3), r);
    const coarse = restrictLevel(fine);
    finishLevel(coarse, r);
    const coarseNnf = newNnf(coarse.width * coarse.height);
    for (const c of coarse.targetList) {
      coarseNnf.offX[c] = 100; // far outside
      coarseNnf.offY[c] = 0;
    }
    const a = prolongNnf(coarse, coarseNnf, fine, r, 3, 0);
    const b = prolongNnf(coarse, coarseNnf, fine, r, 3, 0);
    const other = prolongNnf(coarse, coarseNnf, fine, r, 4, 0);
    expect([...a.offX]).toEqual([...b.offX]);
    expect([...a.offY]).toEqual([...b.offY]);
    let differs = false;
    for (const c of fine.targetList) {
      const source = sourceOf(fine, a, c);
      expect(fine.valid[source.y * 16 + source.x]).toBe(1);
      if (a.offX[c] !== other.offX[c] || a.offY[c] !== other.offY[c]) differs = true;
    }
    expect(differs).toBe(true);
  });

  it('copies the estimate of a coarse pixel to the defect pixels it covers, and to nothing else', () => {
    const fine = levelOf(8, 8, (x, y) => [x, y, 7, 255], inRect(2, 2, 3, 3), 1);
    const coarse = restrictLevel(fine);
    for (let i = 0; i < coarse.width * coarse.height; i++) coarse.image.set([100 + i, 50, 25, 255], i * 4);
    const before = Uint8Array.from(fine.image);
    prolongEstimate(coarse, fine);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const f = y * 8 + x;
        const k = (y >> 1) * 4 + (x >> 1);
        const expected = fine.defect[f] === 1 ? [100 + k, 50, 25, 255] : [...before.subarray(f * 4, f * 4 + 4)];
        expect([...fine.image.subarray(f * 4, f * 4 + 4)]).toEqual(expected);
      }
    }
  });
});

// ---- voting -------------------------------------------------------------------------------------------------------

describe('votePatches', () => {
  it('writes the integer weighted mean of the patches that cover each defect pixel, and nothing else', () => {
    // 5x5, r = 1, one defect pixel (2, 2): its nine covering patches are the targets (1..3, 1..3).
    const level = levelOf(
      5,
      5,
      (x, y) => (x === 2 && y === 2 ? [0, 0, 0, 255] : [x * 20 + 10, y * 20 + 10, 90, 255]),
      (x, y) => x === 2 && y === 2,
      1,
      { knownOnly: true }
    );
    expect(level.targetList.length).toBe(9);
    // Point every target at a source whose own centre pixel is known and different, with chosen costs.
    const nnf = newNnf(25);
    const sources = [0, 1, 2, 3, 4, 10, 11, 12, 13];
    level.targetList.forEach((c, k) => {
      const q = [6, 7, 8, 11, 13, 16, 17, 18, 8][k]!;
      nnf.offX[c] = (q % 5) - (c % 5);
      nnf.offY[c] = Math.floor(q / 5) - Math.floor(c / 5);
      nnf.cost[c] = sources[k]! * 1000;
    });
    // The pixel (2, 2) is covered by patch c at displacement d = (2, 2) - c, so it takes image[(2,2) + offset(c)].
    const support = (c: number) => comparableSupport(level, 1, c % 5, Math.floor(c / 5));
    const errors = level.targetList.map((c) => meanErrorOf(nnf.cost[c]!, support(c)));
    const sorted = [...errors].sort((a, b) => a - b);
    const tau = Math.max(1, sorted[Math.floor(0.75 * (sorted.length - 1))]!);
    const weights = errors.map((m) => coherenceWeight(m, tau));
    const known = Uint8Array.from(level.image);
    const total = votePatches(level, 1, nnf);
    expect(total).toBe(errors.reduce((a, b) => a + b, 0));
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      let weight = 0;
      level.targetList.forEach((c, k) => {
        const p = 2 * 5 + 2 + nnf.offY[c]! * 5 + nnf.offX[c]!;
        sum += weights[k]! * known[p * 4 + ch]!;
        weight += weights[k]!;
      });
      expect(level.image[(2 * 5 + 2) * 4 + ch]).toBe(Math.floor((2 * sum + weight) / (2 * weight)));
    }
    for (let i = 0; i < 25; i++) {
      if (i === 12) continue;
      expect([...level.image.subarray(i * 4, i * 4 + 4)]).toEqual([...known.subarray(i * 4, i * 4 + 4)]);
    }
  });

  it('a patch with a lower error pulls the colour harder than one with a higher error', () => {
    const level = levelOf(
      7,
      7,
      (x) => (x < 3 ? [0, 0, 0, 255] : x < 5 ? [200, 200, 200, 255] : [60, 60, 60, 255]),
      (x, y) => x === 3 && y === 3,
      1,
      { knownOnly: true }
    );
    const nnf = newNnf(49);
    // Every target points at a black source (x = 1) or a white one (x = 4), the white ones with high error.
    for (const c of level.targetList) {
      const black = c % 2 === 0;
      nnf.offX[c] = (black ? 1 : 4) - (c % 7);
      nnf.offY[c] = 0;
      nnf.cost[c] = black ? 10 : 200000;
    }
    votePatches(level, 1, nnf);
    const out = level.image[(3 * 7 + 3) * 4]!;
    expect(out).toBeLessThan(100); // the low-error (black) patches dominate
    expect(out).toBeGreaterThan(0);
  });

  it('with no error anywhere all patches weigh the same: a plain rounded mean', () => {
    // Red is 10, 30, 50, 70, 90 along a row. The nine patches point at the pixels (0..4, 2) except the defect itself.
    const level = levelOf(
      5,
      5,
      (x) => [x * 20 + 10, 0, 0, 255],
      (x, y) => x === 2 && y === 2,
      1,
      { knownOnly: true }
    );
    const nnf = newNnf(25);
    const shifts = [-2, -1, 1, 2, -2, -1, 1, 2, 2];
    level.targetList.forEach((c, k) => {
      nnf.offX[c] = shifts[k]!;
      nnf.cost[c] = 0;
    });
    expect(votePatches(level, 1, nnf)).toBe(0);
    // The nine sources hold 10, 30, 70, 90, 10, 30, 70, 90, 90: mean 54.4.
    expect(level.image[(2 * 5 + 2) * 4]).toBe(54);
  });

  it('colours a defect pixel even when every patch that covers it is far worse than the typical one', () => {
    // A 7x7 hole in the corner of a 12x12 level. Its 64 target patches are all exact except the four that cover the
    // corner pixel (0, 0), whose error is huge; the 75th percentile is then 0, so tau is 1 and those four weights
    // would round to 0 and leave the pixel with the colour it had.
    const level = levelOf(
      12,
      12,
      (x, y) => (x < 7 && y < 7 ? [1, 2, 3, 4] : [x * 20, y * 20, 50, 255]),
      (x, y) => x < 7 && y < 7,
      1
    );
    const nnf = newNnf(144);
    const corner = new Set([0, 1, 12, 13]);
    expect(level.targetList.length).toBe(64);
    for (const c of level.targetList) {
      nnf.offX[c] = 9 - (c % 12);
      nnf.offY[c] = 9 - Math.floor(c / 12);
      nnf.cost[c] = corner.has(c) ? 100000000 : 0;
    }
    votePatches(level, 1, nnf);
    // Every target points at the known patch centred on (9, 9), so pixel (0, 0) reads (9, 9), (8, 9), (9, 8) and
    // (8, 8) from the four patches at (0..1, 0..1), each weighing 1: red 170 and green 170 on average.
    expect([...level.image.subarray(0, 4)]).toEqual([170, 170, 50, 255]);
    // No defect pixel keeps the stale colour.
    for (let i = 0; i < 144; i++)
      if (level.defect[i] === 1) expect([...level.image.subarray(i * 4, i * 4 + 4)]).not.toEqual([1, 2, 3, 4]);
  });

  it('an exact half rounds up', () => {
    const level = levelOf(
      5,
      5,
      (x) => [x === 1 ? 1 : x === 3 ? 2 : 0, 0, 0, 255],
      (x, y) => x === 2 && y === 2,
      1,
      {
        knownOnly: true,
      }
    );
    const nnf = newNnf(25);
    level.targetList.forEach((c, k) => {
      nnf.offX[c] = k < 4 ? -1 : k < 8 ? 1 : 1;
      nnf.cost[c] = 0;
    });
    // Four patches read value 1 (column 1), five read value 2 (column 3): 14 / 9 = 1.56, rounds to 2.
    votePatches(level, 1, nnf);
    expect(level.image[(2 * 5 + 2) * 4]).toBe(2);
    const half = levelOf(
      5,
      5,
      (x) => [x === 1 ? 1 : x === 3 ? 2 : 0, 0, 0, 255],
      (x, y) => x === 2 && y === 2,
      1,
      {
        knownOnly: true,
      }
    );
    const nnfHalf = newNnf(25);
    half.targetList.forEach((c, k) => {
      nnfHalf.offX[c] = k < 6 ? -1 : 1;
      nnfHalf.cost[c] = 0;
    });
    // Six read 1 and three read 2: 12 / 9 = 1.33 rounds to 1.
    votePatches(half, 1, nnfHalf);
    expect(half.image[(2 * 5 + 2) * 4]).toBe(1);
  });
});

// ---- requests, refusals and the plan ------------------------------------------------------------------------------

/** A request from per-pixel functions, with the ground truth the window would have without the defect. */
function requestOf(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Pixel,
  isDefect: (x: number, y: number) => boolean,
  extra: Partial<PatchMatchRequest> = {}
): { request: PatchMatchRequest; truth: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(width * height * 4);
  const truth = new Uint8ClampedArray(width * height * 4);
  const defect = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      truth.set(p, (y * width + x) * 4);
      if (isDefect(x, y)) {
        defect[y * width + x] = 1;
        data.set([0, 0, 0, 255], (y * width + x) * 4);
      } else data.set(p, (y * width + x) * 4);
    }
  }
  return { request: { seed: 5, image: { width, height, data }, defect, ...extra }, truth };
}

const stripes = (_x: number, y: number): Pixel => {
  const v = Math.floor(y / 2) % 2 === 0 ? 220 : 40;
  return [v, v / 2, 100, 255];
};

function synthesized(result: PatchMatchResult): Extract<PatchMatchResult, { kind: 'synthesized' }> {
  if (result.kind !== 'synthesized') throw new Error(`refused: ${result.reason}: ${result.detail}`);
  return result;
}

/** A typed array whose indexed reads are reported, and whose methods still run against the real array. */
function watched<T extends Uint8Array | Uint8ClampedArray | Int32Array>(array: T, onRead: (index: number) => void): T {
  return new Proxy(array, {
    get(target, property) {
      if (typeof property === 'string' && /^\d+$/.test(property)) onRead(Number(property));
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('resolveSettings and the refusals', () => {
  const base = requestOf(20, 20, stripes, inRect(8, 8, 3, 3)).request;

  it('fills in the documented defaults', () => {
    const settings = resolveSettings(base);
    expect(settings).toEqual({
      seed: 5,
      roi: { x: 0, y: 0, width: 20, height: 20 },
      radius: PATCHMATCH_DEFAULT_RADIUS,
      iterations: PATCHMATCH_DEFAULT_ITERATIONS,
      rounds: PATCHMATCH_DEFAULT_ROUNDS,
      maxRoiPixels: PATCHMATCH_MAX_ROI_PIXELS,
    });
    expect([
      PATCHMATCH_DEFAULT_RADIUS,
      PATCHMATCH_DEFAULT_ITERATIONS,
      PATCHMATCH_DEFAULT_ROUNDS,
      PATCHMATCH_MAX_RADIUS,
    ]).toEqual([3, 4, 2, 8]);
    expect(PATCHMATCH_MAX_ROI_PIXELS).toBe(1 << 20);
    expect(PATCHMATCH_ALGORITHM).toBe('patchmatch-nnf-v1');
  });

  it.each([
    ['a fractional width', { image: { ...base.image, width: 20.5 } }],
    ['a zero height', { image: { ...base.image, height: 0 } }],
    ['a short image buffer', { image: { ...base.image, data: new Uint8ClampedArray(10) } }],
    ['a short defect mask', { defect: new Uint8Array(399) }],
    ['a long defect mask', { defect: new Uint8Array(401) }],
    ['a short exclusion mask', { excluded: new Uint8Array(399) }],
    ['a negative seed', { seed: -1 }],
    ['a fractional seed', { seed: 1.5 }],
    ['a seed past 2^32 - 1', { seed: 2 ** 32 }],
    ['a NaN seed', { seed: Number.NaN }],
    ['an ROI starting outside', { roi: { x: 20, y: 0, width: 1, height: 1 } }],
    ['an ROI with a negative origin', { roi: { x: -1, y: 0, width: 5, height: 5 } }],
    ['an ROI that runs off the right', { roi: { x: 10, y: 0, width: 11, height: 5 } }],
    ['an ROI that runs off the bottom', { roi: { x: 0, y: 10, width: 5, height: 11 } }],
    ['an empty ROI', { roi: { x: 0, y: 0, width: 0, height: 5 } }],
    ['an empty ROI height', { roi: { x: 0, y: 0, width: 5, height: 0 } }],
    ['a fractional ROI', { roi: { x: 0.5, y: 0, width: 5, height: 5 } }],
    ['radius 0', { radius: 0 }],
    ['a radius over the limit', { radius: PATCHMATCH_MAX_RADIUS + 1 }],
    ['a fractional radius', { radius: 2.5 }],
    ['0 passes', { iterations: 0 }],
    ['65 passes', { iterations: 65 }],
    ['0 rounds', { rounds: 0 }],
    ['9 rounds', { rounds: 9 }],
    ['a zero context limit', { maxRoiPixels: 0 }],
    ['a context limit over the maximum', { maxRoiPixels: PATCHMATCH_MAX_ROI_PIXELS + 1 }],
  ] as Array<[string, Partial<PatchMatchRequest>]>)('refuses %s as invalid before anything else', (_name, change) => {
    const request = { ...base, ...change };
    expect(typeof resolveSettings(request)).toBe('string');
    const result = synthesize(request);
    expect(result.kind).toBe('unsupported');
    if (result.kind === 'unsupported') expect(result.reason).toBe('invalid-request');
    expect(patchMatchKey(request)).toBeNull();
  });

  it('accepts the extremes it documents', () => {
    expect(typeof resolveSettings({ ...base, seed: 0 })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, seed: 2 ** 32 - 1 })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, radius: PATCHMATCH_MAX_RADIUS })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, radius: 1, iterations: 64, rounds: 8 })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, roi: { x: 19, y: 19, width: 1, height: 1 } })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, maxRoiPixels: PATCHMATCH_MAX_ROI_PIXELS })).not.toBe('string');
    expect(typeof resolveSettings({ ...base, maxRoiPixels: 1 })).not.toBe('string');
  });

  it('refuses a window over the limit before reading a single pixel', () => {
    let reads = 0;
    const data = watched(base.image.data as Uint8ClampedArray, () => reads++);
    const defect = watched(base.defect as Uint8Array, () => reads++);
    const result = synthesize({ ...base, image: { ...base.image, data }, defect, maxRoiPixels: 399 });
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'roi-too-large' });
    expect(reads).toBe(0);
    // One pixel more room, and the same window is accepted: the limit is on the window, inclusive.
    expect(synthesize({ ...base, maxRoiPixels: 400 }).kind).toBe('synthesized');
    // A window that is a part of a bigger image is measured by its own area.
    const part = synthesize({ ...base, roi: { x: 2, y: 2, width: 16, height: 16 }, maxRoiPixels: 255 });
    expect(part).toMatchObject({ kind: 'unsupported', reason: 'roi-too-large' });
    expect(synthesize({ ...base, roi: { x: 2, y: 2, width: 16, height: 16 }, maxRoiPixels: 256 }).kind).toBe(
      'synthesized'
    );
  });

  it('refuses a window with no defect, and one that is all defect', () => {
    const none = requestOf(20, 20, stripes, () => false).request;
    expect(synthesize(none)).toMatchObject({ kind: 'unsupported', reason: 'no-defect' });
    const all = requestOf(20, 20, stripes, () => true).request;
    expect(synthesize(all)).toMatchObject({ kind: 'unsupported', reason: 'no-source' });
    // A defect pixel outside the window does not count.
    const outside = requestOf(20, 20, stripes, inRect(0, 0, 2, 2)).request;
    expect(synthesize({ ...outside, roi: { x: 5, y: 5, width: 10, height: 10 } })).toMatchObject({
      reason: 'no-defect',
    });
    expect(synthesize({ ...outside, roi: { x: 0, y: 0, width: 10, height: 10 } }).kind).toBe('synthesized');
  });

  it('refuses when no patch avoids the defect and the exclusions, whatever the scale', () => {
    // Exclude everything except the defect's own surroundings: nothing at level 0 is a valid source.
    const request = requestOf(30, 30, stripes, inRect(13, 13, 4, 4), {
      excluded: Uint8Array.from({ length: 900 }, () => 1),
    }).request;
    expect(synthesize(request)).toMatchObject({ kind: 'unsupported', reason: 'no-source' });
    // The same window with a radius so large that no whole patch fits beside the defect.
    const small = requestOf(16, 16, stripes, inRect(6, 6, 4, 4), { radius: 8 }).request;
    expect(synthesize(small).kind).toBe('unsupported');
  });

  it('says hole-too-large when the defect fills the window so that some patch has nothing known to compare', () => {
    const request = requestOf(24, 24, stripes, inRect(1, 1, 22, 22)).request;
    const result = synthesize(request);
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'hole-too-large' });
    // A smaller hole in the same window is fine.
    expect(synthesize(requestOf(40, 40, stripes, inRect(16, 16, 8, 8)).request).kind).toBe('synthesized');
  });

  it('says hole-too-large (not no-source) when the context is only too small at the coarse scale that is needed', () => {
    // Hole 14 in a 40 window at radius 3: patches at the centre see nothing known until 1/4 scale, where the
    // window is 10 wide and holds no 7x7 patch that avoids the 4x4 hole.
    const result = synthesize(requestOf(40, 40, stripes, inRect(13, 13, 14, 14)).request);
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'hole-too-large' });
    const wide = synthesize(requestOf(96, 96, stripes, inRect(41, 41, 14, 14)).request);
    expect(wide.kind).toBe('synthesized');
  });
});

describe('planPatchMatch', () => {
  it('crops the window and builds the pyramid down to the first level where every target has something known', () => {
    const { request } = requestOf(40, 40, stripes, inRect(14, 14, 12, 12));
    const plan = planPatchMatch(request);
    if ('reason' in plan) throw new Error(plan.detail);
    expect(plan.levels.map((l) => [l.width, l.height])).toEqual([
      [40, 40],
      [20, 20],
    ]);
    expect(plan.defectCount).toBe(144);
    // The finest level has targets with nothing known to compare, the coarsest has none.
    expect(plan.levels[0]!.targetList.some((c) => plan.levels[0]!.knownSupport[c] === 0)).toBe(true);
    const coarsest = plan.levels[1]!;
    expect(coarsest.targetList.every((c) => coarsest.knownSupport[c]! > 0)).toBe(true);
    // Only the coarsest level compares known pixels alone.
    expect(plan.levels[0]!.comparable).toBeNull();
    expect(coarsest.comparable).not.toBeNull();
    for (let i = 0; i < coarsest.comparable!.length; i++)
      expect(coarsest.comparable![i]).toBe(coarsest.defect[i] === 0 ? 1 : 0);
  });

  it('is one level when the finest already has known pixels to compare everywhere', () => {
    const plan = planPatchMatch(requestOf(40, 40, stripes, inRect(18, 18, 3, 3)).request);
    if ('reason' in plan) throw new Error(plan.detail);
    expect(plan.levels.length).toBe(1);
    expect(plan.levels[0]!.comparable).not.toBeNull();
  });

  it('reads only the window, and ignores everything outside it', () => {
    const { request } = requestOf(60, 60, stripes, inRect(30, 30, 6, 6));
    const roi = { x: 20, y: 22, width: 30, height: 28 };
    const reads: number[] = [];
    const watchedRequest: PatchMatchRequest = {
      ...request,
      roi,
      image: {
        ...request.image,
        data: watched(request.image.data as Uint8ClampedArray, (i) => reads.push(Math.floor(i / 4))),
      },
      defect: watched(request.defect as Uint8Array, (i) => reads.push(i)),
    };
    const plan = planPatchMatch(watchedRequest);
    if ('reason' in plan) throw new Error(plan.detail);
    expect(reads.length).toBeGreaterThan(0);
    for (const index of reads) {
      const x = index % 60;
      const y = (index - x) / 60;
      expect(x >= roi.x && x < roi.x + roi.width && y >= roi.y && y < roi.y + roi.height).toBe(true);
    }
    expect([plan.levels[0]!.width, plan.levels[0]!.height]).toEqual([30, 28]);
  });

  it('carries the exclusions to every level: a source footprint never touches an excluded pixel', () => {
    const mask = new Uint8Array(40 * 40);
    mask[31 * 40 + 9] = 1;
    const { request } = requestOf(40, 40, stripes, inRect(14, 14, 12, 12), { excluded: mask });
    const plan = planPatchMatch(request);
    if ('reason' in plan) throw new Error(plan.detail);
    expect(plan.levels.length).toBe(2);
    const [fine, coarse] = plan.levels as [PatchLevel, PatchLevel];
    for (const level of plan.levels) {
      for (let y = 0; y < level.height; y++) {
        for (let x = 0; x < level.width; x++)
          expect(level.valid[y * level.width + x] === 1).toBe(bruteValid(level, 3, x, y));
      }
    }
    expect(fine.bad[31 * 40 + 9]).toBe(1);
    expect(fine.defect[31 * 40 + 9]).toBe(0);
    expect(fine.target[31 * 40 + 9]).toBe(0);
    // Centres 6..12 (within the radius 3 of column 9) cover it; 5 and 13 do not.
    for (let x = 4; x <= 14; x++) expect(fine.valid[31 * 40 + x]).toBe(x >= 6 && x <= 12 ? 0 : 1);
    // The excluded pixel lives in coarse pixel (4, 15), which is bad and not defect.
    expect(coarse.bad[15 * 20 + 4]).toBe(1);
    expect(coarse.defect[15 * 20 + 4]).toBe(0);
    for (let y = 12; y <= 18; y++) {
      for (let x = 1; x <= 7; x++) expect(coarse.valid[y * 20 + x]).toBe(0);
    }
  });
});

// ---- the whole search ---------------------------------------------------------------------------------------------

describe('synthesize', () => {
  const textured = () => requestOf(40, 40, stripes, inRect(14, 14, 12, 12));

  it('fills periodic structure exactly, and leaves every known pixel alone', () => {
    const { request, truth } = textured();
    const result = synthesized(synthesize(request));
    expect(result.pixels.length).toBe(40 * 40 * 4);
    expect([...result.pixels]).toEqual([...truth]);
    for (let i = 0; i < 1600; i++) {
      if (request.defect[i] === 0)
        expect([...result.pixels.subarray(i * 4, i * 4 + 4)]).toEqual([
          ...request.image.data.subarray(i * 4, i * 4 + 4),
        ]);
    }
    expect(result).toMatchObject({
      algorithm: 'patchmatch-nnf-v1',
      seed: 5,
      radius: 3,
      iterations: 4,
      rounds: 2,
      roi: { x: 0, y: 0, width: 40, height: 40 },
      levels: 2,
      defectCount: 144,
      meanError: 0,
    });
  });

  it('records what it was given, so a stored result can say how it was made', () => {
    const { request } = requestOf(40, 40, stripes, inRect(18, 18, 3, 3), {
      seed: 123456,
      radius: 2,
      iterations: 3,
      rounds: 1,
    });
    const result = synthesized(synthesize({ ...request, roi: { x: 4, y: 3, width: 33, height: 34 } }));
    expect(result).toMatchObject({
      seed: 123456,
      radius: 2,
      iterations: 3,
      rounds: 1,
      roi: { x: 4, y: 3, width: 33, height: 34 },
    });
    expect(result.pixels.length).toBe(33 * 34 * 4);
    expect(result.defectCount).toBe(9);
  });

  it('returns only the window, with the defect filled and the rest of the window as given', () => {
    const { request, truth } = requestOf(60, 50, stripes, inRect(30, 20, 5, 5));
    const roi = { x: 18, y: 6, width: 30, height: 36 };
    const result = synthesized(synthesize({ ...request, roi }));
    for (let y = 0; y < roi.height; y++) {
      for (let x = 0; x < roi.width; x++) {
        const from = ((roi.y + y) * 60 + roi.x + x) * 4;
        expect([...result.pixels.subarray((y * roi.width + x) * 4, (y * roi.width + x) * 4 + 4)]).toEqual([
          ...truth.subarray(from, from + 4),
        ]);
      }
    }
  });

  it('is deterministic and independent of how it is stepped, cancelled or when it ran', () => {
    const { request } = requestOf(48, 48, noisePixel(5), inRect(20, 20, 7, 7), { seed: 99 });
    const reference = synthesized(synthesize(request));
    expect([...synthesized(synthesize(request)).pixels]).toEqual([...reference.pixels]);
    for (const size of [1, 2, 3, 7, 1000]) {
      const job = new PatchMatchJob(request);
      let guard = 0;
      while (!job.step(size)) guard++;
      expect(guard).toBeLessThan(10000);
      expect([...synthesized(job.finish(job.key)!).pixels]).toEqual([...reference.pixels]);
    }
    // A job that is stopped and abandoned does not change what the next run of the same request gives.
    const abandoned = new PatchMatchJob(request);
    abandoned.step(3);
    abandoned.cancel();
    expect([...synthesized(synthesize(request)).pixels]).toEqual([...reference.pixels]);
  });

  it('depends on the seed, and every seed gives a valid fill of the same window', () => {
    const base = requestOf(48, 48, noisePixel(6), inRect(20, 20, 7, 7)).request;
    const a = synthesized(synthesize({ ...base, seed: 1 }));
    const b = synthesized(synthesize({ ...base, seed: 2 }));
    expect([...a.pixels]).not.toEqual([...b.pixels]);
    for (const result of [a, b]) {
      for (let i = 0; i < 48 * 48; i++) {
        if (base.defect[i] === 0)
          expect([...result.pixels.subarray(i * 4, i * 4 + 4)]).toEqual([
            ...base.image.data.subarray(i * 4, i * 4 + 4),
          ]);
      }
    }
  });
});

describe('PatchMatchJob', () => {
  const request = requestOf(40, 40, stripes, inRect(14, 14, 12, 12)).request;

  it('has a fixed number of units that follows from the plan, and stops being "done" only at the last', () => {
    const job = new PatchMatchJob(request);
    // 2 levels, 4 passes, 2 rounds: init + 4 search + vote, then prolong + (4 search + vote) + refresh + (4 search + vote).
    expect(job.unitCount).toBe(1 + 4 + 1 + 1 + (4 + 1) + 1 + (4 + 1));
    expect(job.done).toBe(false);
    for (let n = 1; n < job.unitCount; n++) expect(job.step(1)).toBe(false);
    expect(job.step(1)).toBe(true);
    expect(job.done).toBe(true);
    expect(job.step(5)).toBe(true);
  });

  it('counts a unit per search pass at any size, including a single level and a single round', () => {
    const single = new PatchMatchJob(
      requestOf(40, 40, stripes, inRect(18, 18, 3, 3), { iterations: 5, rounds: 1 }).request
    );
    expect(single.unitCount).toBe(1 + 5 + 1);
    const wide = new PatchMatchJob({ ...request, iterations: 2, rounds: 3 });
    expect(wide.unitCount).toBe(1 + 2 + 1 + 1 + 3 * (2 + 1) + 2);
    // A request that is refused has nothing to run, and is done at once.
    const refused = new PatchMatchJob({ ...request, radius: 0 });
    expect(refused.unitCount).toBe(0);
    expect(refused.done).toBe(true);
    expect(refused.step(3)).toBe(true);
    expect(refused.run()).toMatchObject({ kind: 'unsupported', reason: 'invalid-request' });
  });

  it('publishes only a finished, uncancelled job, and only for its own key', () => {
    const job = new PatchMatchJob(request);
    expect(job.key).not.toBeNull();
    expect(job.finish(job.key)).toBeNull(); // not finished
    job.step(1000);
    expect(job.finish(job.key)).not.toBeNull();
    expect(job.finish('stale')).toBeNull();
    expect(job.finish(null)).toBeNull();
    const cancelled = new PatchMatchJob(request);
    cancelled.step(2);
    cancelled.cancel();
    expect(cancelled.step(1000)).toBe(false);
    expect(cancelled.done).toBe(false);
    expect(cancelled.finish(cancelled.key)).toBeNull();
    const late = new PatchMatchJob(request);
    late.step(1000);
    late.cancel();
    expect(late.finish(late.key)).toBeNull();
  });

  it('a cancelled job does not advance, and run() of it throws instead of handing out unfinished pixels', () => {
    const job = new PatchMatchJob(request);
    job.cancel();
    expect(job.step(10)).toBe(false);
    expect(() => job.run()).toThrow('cancelled');
    expect(job.finish(job.key)).toBeNull();
    const midway = new PatchMatchJob(request);
    midway.step(4);
    midway.cancel();
    expect(() => midway.run()).toThrow('cancelled');
    // A refused request that is cancelled still reports its refusal as done, and has nothing to throw about.
    const refused = new PatchMatchJob({ ...request, radius: 0 });
    refused.cancel();
    expect(() => refused.run()).toThrow('cancelled');
  });

  it('gives a refused request as the result of finish only for a null key (it has nothing to publish)', () => {
    const job = new PatchMatchJob({ ...request, seed: -1 });
    expect(job.key).toBeNull();
    expect(job.finish(null)).toMatchObject({ kind: 'unsupported', reason: 'invalid-request' });
    expect(job.finish('x')).toBeNull();
  });
});

describe('patchMatchKey', () => {
  const { request } = requestOf(30, 30, noisePixel(9), inRect(12, 12, 4, 4));

  it('changes with the seed, every setting, the window, and every byte the search can read', () => {
    const key = patchMatchKey(request)!;
    expect(key.startsWith('patchmatch-nnf-v1:5:0:0:30:30:3:4:2:')).toBe(true);
    const seen = new Set([key]);
    const variants: PatchMatchRequest[] = [
      { ...request, seed: 6 },
      { ...request, radius: 2 },
      { ...request, iterations: 5 },
      { ...request, rounds: 3 },
      { ...request, roi: { x: 1, y: 0, width: 29, height: 30 } },
      { ...request, roi: { x: 0, y: 1, width: 30, height: 29 } },
      { ...request, roi: { x: 0, y: 0, width: 29, height: 30 } },
      { ...request, roi: { x: 0, y: 0, width: 30, height: 29 } },
      { ...request, excluded: new Uint8Array(900) },
    ];
    for (const variant of variants) seen.add(patchMatchKey(variant)!);
    const bytes = Uint8ClampedArray.from(request.image.data);
    bytes[(5 * 30 + 5) * 4 + 2] ^= 1;
    seen.add(patchMatchKey({ ...request, image: { ...request.image, data: bytes } })!);
    const defect = Uint8Array.from(request.defect);
    defect[5 * 30 + 5] = 1;
    seen.add(patchMatchKey({ ...request, defect })!);
    const excluded = new Uint8Array(900);
    excluded[7 * 30 + 7] = 1;
    seen.add(patchMatchKey({ ...request, excluded })!);
    expect(seen.size).toBe(1 + variants.length + 3);
  });

  it('does not change with bytes outside the window, nor with the defect or exclusion outside it', () => {
    const roi = { x: 5, y: 5, width: 20, height: 20 };
    const key = patchMatchKey({ ...request, roi })!;
    const bytes = Uint8ClampedArray.from(request.image.data);
    bytes[(1 * 30 + 1) * 4] ^= 255;
    bytes[(28 * 30 + 28) * 4 + 3] ^= 255;
    expect(patchMatchKey({ ...request, roi, image: { ...request.image, data: bytes } })).toBe(key);
    const defect = Uint8Array.from(request.defect);
    defect[1 * 30 + 1] = 1;
    expect(patchMatchKey({ ...request, roi, defect })).toBe(key);
    const excluded = new Uint8Array(900);
    excluded[1 * 30 + 1] = 1;
    // The presence of an exclusion mask is part of the key; its content outside the window is not.
    expect(patchMatchKey({ ...request, roi, excluded })).toBe(
      patchMatchKey({ ...request, roi, excluded: new Uint8Array(900) })
    );
  });

  it('is a stable string for the same request', () => {
    expect(patchMatchKey(request)).toBe(patchMatchKey({ ...request }));
    const parts = patchMatchKey(request)!.split(':');
    expect(parts.slice(0, 10)).toEqual(['patchmatch-nnf-v1', '5', '0', '0', '30', '30', '3', '4', '2', '0']);
    expect(parts[10]).toMatch(/^[0-9a-f]+$/);
    expect(parts.length).toBe(11);
  });

  it('keys a window over the limit by its settings alone, since the refusal does not depend on what it holds', () => {
    let reads = 0;
    const data = watched(request.image.data as Uint8ClampedArray, () => reads++);
    const defect = watched(request.defect as Uint8Array, () => reads++);
    const over = { ...request, image: { ...request.image, data }, defect, maxRoiPixels: 899 };
    const key = patchMatchKey(over)!;
    expect(reads).toBe(0);
    expect(key.split(':')[10]).toBe('-899');
    const other = Uint8ClampedArray.from(request.image.data);
    other[0] ^= 255;
    expect(patchMatchKey({ ...request, image: { ...request.image, data: other }, maxRoiPixels: 899 })).toBe(key);
    // One pixel of room more and the window is read and hashed.
    expect(patchMatchKey({ ...request, maxRoiPixels: 900 })!.split(':')[10]).toMatch(/^[0-9a-f]+$/);
    // The refusal names the limit, so two limits are two keys; the same limit is the same key whatever the window holds.
    expect(patchMatchKey({ ...request, maxRoiPixels: 898 })).not.toBe(key);
    expect(patchMatchKey({ ...request, maxRoiPixels: 898 })!.split(':')[10]).toBe('-898');
  });
});

// ---- the acceptance invariants, on every level ------------------------------------------------------------------

describe('every accepted source is in bounds and outside the dilated defect, on every level', () => {
  it('holds at every pass of every level of a full run, with exclusions', () => {
    const excluded = new Uint8Array(64 * 64);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) if (x < 6 || (x > 40 && y < 12)) excluded[y * 64 + x] = 1;
    const { request } = requestOf(64, 64, noisePixel(3), inRect(26, 26, 9, 9), { seed: 17, excluded });
    const plan = planPatchMatch(request);
    if ('reason' in plan) throw new Error(plan.detail);
    expect(plan.levels.length).toBeGreaterThan(1);
    const r = plan.settings.radius;
    // Replay the job's units by hand with the exported pieces, checking every field after every pass.
    const last = plan.levels.length - 1;
    let current = initialNnf(plan.levels[last]!, r, 17, last);
    let spare = newNnf(plan.levels[last]!.width * plan.levels[last]!.height);
    const check = (level: PatchLevel, nnf: Nnf) => {
      for (const c of level.targetList) {
        const s = sourceOf(level, nnf, c);
        expect(s.x).toBeGreaterThanOrEqual(r);
        expect(s.y).toBeGreaterThanOrEqual(r);
        expect(s.x).toBeLessThan(level.width - r);
        expect(s.y).toBeLessThan(level.height - r);
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) expect(level.bad[(s.y + dy) * level.width + s.x + dx]).toBe(0);
        }
      }
    };
    for (let l = last; l >= 0; l--) {
      const level = plan.levels[l]!;
      if (l < last) {
        const coarse = plan.levels[l + 1]!;
        prolongEstimate(coarse, level);
        current = prolongNnf(coarse, current, level, r, 17, l);
        spare = newNnf(level.width * level.height);
      }
      check(level, current);
      for (let pass = 0; pass < 4; pass++) {
        searchPass(level, r, current, spare, 17, l, 0, pass);
        [current, spare] = [spare, current];
        check(level, current);
      }
      votePatches(level, r, current);
    }
    // The job reaches the same pixels as this replay would (its last vote is the replay's last vote).
    expect(synthesized(synthesize(request)).pixels.length).toBe(64 * 64 * 4);
  });
});

describe('what a successful plan guarantees', () => {
  it('leaves valid sources and a known pixel to compare on every level, whatever the holes and exclusions', () => {
    const random = rng(2024);
    let planned = 0;
    let refused = 0;
    for (let trial = 0; trial < 60; trial++) {
      const width = 24 + Math.floor(random() * 40);
      const height = 24 + Math.floor(random() * 40);
      const defect = new Uint8Array(width * height);
      const excluded = new Uint8Array(width * height);
      for (let blob = 0; blob < 1 + Math.floor(random() * 3); blob++) {
        const w = 1 + Math.floor(random() * 12);
        const h = 1 + Math.floor(random() * 12);
        const x0 = Math.floor(random() * (width - w));
        const y0 = Math.floor(random() * (height - h));
        for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) defect[y * width + x] = 1;
      }
      for (let k = 0; k < Math.floor(random() * 6); k++) excluded[Math.floor(random() * width * height)] = 1;
      const request: PatchMatchRequest = {
        seed: trial,
        image: {
          width,
          height,
          data: Uint8ClampedArray.from({ length: width * height * 4 }, () => Math.floor(random() * 256)),
        },
        defect,
        excluded,
        radius: 1 + (trial % 3),
      };
      const plan = planPatchMatch(request);
      if ('reason' in plan) {
        refused++;
        expect(['no-source', 'hole-too-large', 'no-defect']).toContain(plan.reason);
        continue;
      }
      planned++;
      const r = plan.settings.radius;
      plan.levels.forEach((level, index) => {
        expect(level.validList.length).toBeGreaterThan(0);
        expect(level.targetList.length).toBeGreaterThan(0);
        for (let y = 0; y < level.height; y++) {
          for (let x = 0; x < level.width; x++)
            expect(level.valid[y * level.width + x] === 1).toBe(bruteValid(level, r, x, y));
        }
        if (index === plan.levels.length - 1)
          for (const c of level.targetList) expect(level.knownSupport[c]).toBeGreaterThan(0);
      });
      // The result of such a plan colours every defect pixel and keeps every other pixel as it was.
      const result = synthesized(synthesize(request));
      for (let i = 0; i < width * height; i++) {
        const out = [...result.pixels.subarray(i * 4, i * 4 + 4)];
        if (defect[i] === 0) expect(out).toEqual([...request.image.data.subarray(i * 4, i * 4 + 4)]);
      }
    }
    expect(planned).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(0);
  });

  it('never reads the bytes under a defect pixel: they may hold anything', () => {
    const { request } = requestOf(48, 48, tilePixel, inRect(20, 20, 8, 8), { seed: 31 });
    const garbage = Uint8ClampedArray.from(request.image.data);
    const random = rng(5);
    for (let i = 0; i < 48 * 48; i++)
      if (request.defect[i] === 1) for (let c = 0; c < 4; c++) garbage[i * 4 + c] = Math.floor(random() * 256);
    expect([...garbage]).not.toEqual([...request.image.data]);
    const a = synthesized(synthesize(request));
    const b = synthesized(synthesize({ ...request, image: { ...request.image, data: garbage } }));
    expect([...b.pixels]).toEqual([...a.pixels]);
    // Every defect pixel is written, with an opaque colour here (the image is opaque), never left as it was.
    for (let i = 0; i < 48 * 48; i++) if (request.defect[i] === 1) expect(a.pixels[i * 4 + 3]).toBe(255);
  });
});

describe('gaps found by mutation testing', () => {
  it('the first and last pixel of a level count as bad when they are defect or excluded', () => {
    // A source centred at (r, r) has the pixel (0, 0) in its footprint; one centred at (w - 1 - r, h - 1 - r) has the
    // last pixel in it.
    for (const kind of ['excluded', 'defect'] as const) {
      const first = levelOf(
        9,
        9,
        () => [0, 0, 0, 255],
        (x, y) => kind === 'defect' && x === 0 && y === 0,
        2,
        {
          excluded: (x, y) => kind === 'excluded' && x === 0 && y === 0,
        }
      );
      expect(first.bad[0]).toBe(1);
      expect(first.valid[2 * 9 + 2]).toBe(0);
      expect(first.valid[2 * 9 + 3]).toBe(1);
      const last = levelOf(
        9,
        9,
        () => [0, 0, 0, 255],
        (x, y) => kind === 'defect' && x === 8 && y === 8,
        2,
        {
          excluded: (x, y) => kind === 'excluded' && x === 8 && y === 8,
        }
      );
      expect(last.bad[80]).toBe(1);
      expect(last.valid[6 * 9 + 6]).toBe(0);
      expect(last.valid[6 * 9 + 5]).toBe(1);
    }
  });

  it('comparableSupport counts the comparable pixels of the clipped footprint, at every position', () => {
    const random = rng(61);
    for (let trial = 0; trial < 20; trial++) {
      const width = 1 + Math.floor(random() * 9);
      const height = 1 + Math.floor(random() * 9);
      const r = 1 + Math.floor(random() * 3);
      const level = levelOf(
        width,
        height,
        () => [0, 0, 0, 255],
        () => false,
        r
      );
      if (trial % 2 === 0)
        level.comparable = Uint8Array.from({ length: width * height }, () => (random() < 0.6 ? 1 : 0));
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let expected = 0;
          for (const p of bruteFootprint(level, r, x, y))
            if (level.comparable === null || level.comparable[p] !== 0) expected++;
          expect(comparableSupport(level, r, x, y)).toBe(expected);
        }
      }
    }
  });

  it('prolongation keeps a doubled offset only when it names a valid source inside the window, in every direction', () => {
    const random = rng(62);
    for (let trial = 0; trial < 12; trial++) {
      const r = 1 + (trial % 2);
      const side = 18 + 2 * trial;
      const excludedAt = (x: number, y: number) => (x * 7 + y * 13 + trial) % 41 === 0;
      const fine = levelOf(side, side + 3, noisePixel(trial), inRect(7, 8, 4, 3), r, { excluded: excludedAt });
      const coarse = restrictLevel(fine);
      finishLevel(coarse, r);
      const coarseNnf = newNnf(coarse.width * coarse.height);
      for (let i = 0; i < coarse.width * coarse.height; i++) {
        coarseNnf.offX[i] = Math.floor(random() * 2 * side) - side;
        coarseNnf.offY[i] = Math.floor(random() * 2 * side) - side;
      }
      // Offsets that land exactly one pixel outside, on each side, are the ones a wrapped index would mis-read.
      const first = fine.targetList[0]!;
      const k = (Math.floor(first / side) >> 1) * coarse.width + ((first % side) >> 1);
      coarseNnf.offX[k] = 0;
      coarseNnf.offY[k] = 0;
      const nnf = prolongNnf(coarse, coarseNnf, fine, r, trial, 0);
      let kept = 0;
      let replaced = 0;
      for (const c of fine.targetList) {
        const cx = c % side;
        const cy = (c - cx) / side;
        const kk = (cy >> 1) * coarse.width + (cx >> 1);
        const qx = cx + 2 * coarseNnf.offX[kk]!;
        const qy = cy + 2 * coarseNnf.offY[kk]!;
        const inside = qx >= 0 && qx < fine.width && qy >= 0 && qy < fine.height && bruteValid(fine, r, qx, qy);
        const source = sourceOf(fine, nnf, c);
        expect(bruteValid(fine, r, source.x, source.y)).toBe(true);
        if (inside) {
          expect(source).toEqual({ x: qx, y: qy });
          kept++;
        } else {
          replaced++;
        }
      }
      expect(kept + replaced).toBe(fine.targetList.length);
    }
  });

  it('a prolonged offset that is exactly one pixel outside the window is replaced, on each of the four sides', () => {
    const r = 1;
    const fine = levelOf(16, 16, noisePixel(77), inRect(6, 6, 4, 4), r);
    const coarse = restrictLevel(fine);
    finishLevel(coarse, r);
    // A fine target at (cx, cy), whose parent offset doubled reaches (qx, qy): choose the parent offset from it.
    const probes: Array<[number, number, number, number]> = [
      [6, 6, 16, 6], // qx = width, the first column outside
      [7, 7, -1, 7], // qx = -1
      [7, 7, 17, 7], // two columns outside, which wraps to a valid pixel of the next row
      [7, 7, -5, 7], // five columns outside on the left, which wraps to a valid pixel of the row above
      [6, 6, 6, 16], // qy = height
      [7, 7, 7, -1], // qy = -1
      [6, 6, 6, 40], // far below
      [7, 7, 7, -30], // far above
    ];
    for (const [cx, cy, qx, qy] of probes) {
      const c = cy * 16 + cx;
      if (fine.target[c] !== 1) continue;
      const coarseNnf = newNnf(coarse.width * coarse.height);
      const k = (cy >> 1) * coarse.width + (cx >> 1);
      // Doubling an even offset only: take the nearest even displacement to the wanted source.
      const wantX = qx - cx;
      const wantY = qy - cy;
      if (wantX % 2 !== 0 || wantY % 2 !== 0) continue;
      coarseNnf.offX[k] = wantX / 2;
      coarseNnf.offY[k] = wantY / 2;
      const nnf = prolongNnf(coarse, coarseNnf, fine, r, 9, 0);
      const source = sourceOf(fine, nnf, c);
      expect(source.x >= 0 && source.x < 16 && source.y >= 0 && source.y < 16).toBe(true);
      expect(fine.valid[source.y * 16 + source.x]).toBe(1);
      expect(source).not.toEqual({ x: qx, y: qy });
    }
  });

  it('reads, for one target, its own entry and those of the in-image target neighbours at 1 and at the jump distance, and nothing else', () => {
    // A band across the whole width makes targets at both edges of adjacent rows, where an index that wraps would land
    // on a target of the next or the previous row.
    const width = 24;
    const level = levelOf(width, 18, noisePixel(55), inRect(0, 7, width, 4), 1);
    const start = initialNnf(level, 1, 3, 0);
    let wrapped = 0;
    for (let pass = 0; pass < 4; pass++) {
      const jump = jumpDistance(pass);
      for (const c of level.targetList) {
        const read = new Set<number>();
        const prev: Nnf = {
          offX: watched(Int32Array.from(start.offX), (i) => read.add(i)),
          offY: Int32Array.from(start.offY),
          cost: Int32Array.from(start.cost),
        };
        const one: PatchLevel = { ...level, targetList: Int32Array.of(c) };
        searchPass(one, 1, prev, newNnf(width * 18), 9, 0, 0, pass);
        const cx = c % width;
        const cy = (c - cx) / width;
        const expected = new Set<number>([c]);
        for (const d of [1, jump]) {
          for (const [dx, dy] of [
            [-d, 0],
            [d, 0],
            [0, -d],
            [0, d],
          ] as const) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx >= 0 && nx < width && ny >= 0 && ny < 18 && level.target[ny * width + nx] === 1)
              expected.add(ny * width + nx);
            // The index a missing neighbour would have if rows wrapped: it must not be read when it is a target.
            const wrap = ny * width + nx;
            if ((nx < 0 || nx >= width) && wrap >= 0 && wrap < width * 18 && level.target[wrap] === 1) wrapped++;
          }
        }
        expect([...read].sort((a, b) => a - b)).toEqual([...expected].sort((a, b) => a - b));
      }
    }
    expect(wrapped).toBeGreaterThan(50);
  });

  it('a pass on a flat image takes the lowest source index among those it considers (the total order, on ties)', () => {
    const r = 1;
    const level = levelOf(24, 24, () => [9, 9, 9, 255], inRect(10, 10, 4, 4), r);
    const random = rng(63);
    for (let trial = 0; trial < 12; trial++) {
      const prev = newNnf(24 * 24);
      for (const c of level.targetList) {
        const q = level.validList[Math.floor(random() * level.validList.length)]!;
        prev.offX[c] = (q % 24) - (c % 24);
        prev.offY[c] = Math.floor(q / 24) - Math.floor(c / 24);
      }
      const next = newNnf(24 * 24);
      const pass = trial % 4;
      searchPass(level, r, prev, next, 100 + trial, 0, 0, pass);
      const jump = jumpDistance(pass);
      for (const c of level.targetList) {
        const cx = c % 24;
        const cy = (c - cx) / 24;
        let lowest = (cy + prev.offY[c]!) * 24 + cx + prev.offX[c]!;
        for (const d of [1, jump]) {
          for (const [dx, dy] of [
            [-d, 0],
            [d, 0],
            [0, -d],
            [0, d],
          ] as const) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || nx >= 24 || ny < 0 || ny >= 24) continue;
            const n = ny * 24 + nx;
            if (level.target[n] !== 1) continue;
            const qx = cx + prev.offX[n]!;
            const qy = cy + prev.offY[n]!;
            if (qx < 0 || qx >= 24 || qy < 0 || qy >= 24 || level.valid[qy * 24 + qx] !== 1) continue;
            lowest = Math.min(lowest, qy * 24 + qx);
          }
        }
        const source = sourceOf(level, next, c);
        expect(next.cost[c]).toBe(0);
        expect(source.y * 24 + source.x).toBeLessThanOrEqual(lowest);
      }
    }
  });
});

/** Independent reference for the vote: every patch, every pixel, the formulas of the contract written out. */
function naiveVote(level: PatchLevel, r: number, nnf: Nnf): Uint8Array {
  const { width, height } = level;
  const errors = level.targetList.map((c) => {
    const cx = c % width;
    const cy = (c - cx) / width;
    let support = 0;
    for (const p of bruteFootprint(level, r, cx, cy))
      if (level.comparable === null || level.comparable[p] !== 0) support++;
    return Math.floor((nnf.cost[c]! * 64) / support);
  });
  const sorted = [...errors].sort((a, b) => a - b);
  const tau = Math.max(1, sorted[Math.floor(0.75 * (sorted.length - 1))]!);
  const out = Uint8Array.from(level.image);
  for (let p = 0; p < width * height; p++) {
    if (level.defect[p] === 0) continue;
    const px = p % width;
    const py = (p - px) / width;
    let weight = 0;
    const sums = [0, 0, 0, 0];
    level.targetList.forEach((c, t) => {
      const cx = c % width;
      const cy = (c - cx) / width;
      if (Math.abs(px - cx) > r || Math.abs(py - cy) > r) return; // the pixel is not in this patch's footprint
      const w = Math.max(1, Math.floor((2 ** 20 * tau) / (tau + errors[t]!)));
      const q = (py + nnf.offY[c]!) * width + px + nnf.offX[c]!;
      weight += w;
      for (let ch = 0; ch < 4; ch++) sums[ch]! += w * level.image[q * 4 + ch]!;
    });
    for (let ch = 0; ch < 4; ch++) out[p * 4 + ch] = Math.floor((2 * sums[ch]! + weight) / (2 * weight));
  }
  return out;
}

describe('votePatches against an independent reference', () => {
  const holes: Array<[string, (x: number, y: number) => boolean]> = [
    ['an interior block', inRect(5, 4, 4, 3)],
    ['a block on the left edge', inRect(0, 5, 3, 4)],
    ['a block on the right edge', inRect(11, 3, 3, 4)],
    ['a band across the whole width', inRect(0, 6, 14, 2)],
    ['two blocks on adjacent rows at opposite edges', (x, y) => (x >= 11 && y < 2) || (x < 2 && y >= 2 && y < 4)],
    ['a band down the whole height', inRect(6, 0, 2, 14)],
  ];

  it.each(holes)('%s: every defect pixel gets the weighted mean the contract states', (_name, hole) => {
    const random = rng(64);
    for (let trial = 0; trial < 6; trial++) {
      const r = 1 + (trial % 2);
      const level = levelOf(14, 14, noisePixel(trial * 11), hole, r, { knownOnly: trial % 3 === 0 });
      if (
        level.validList.length === 0 ||
        level.targetList.some((c) => comparableSupport(level, r, c % 14, Math.floor(c / 14)) === 0)
      )
        continue;
      const nnf = newNnf(14 * 14);
      for (const c of level.targetList) {
        const q = level.validList[Math.floor(random() * level.validList.length)]!;
        nnf.offX[c] = (q % 14) - (c % 14);
        nnf.offY[c] = Math.floor(q / 14) - Math.floor(c / 14);
        nnf.cost[c] = Math.floor(random() * (random() < 0.3 ? 5000000 : 40000));
      }
      const expected = naiveVote(level, r, nnf);
      const known = Uint8Array.from(level.image);
      votePatches(level, r, nnf);
      expect([...level.image]).toEqual([...expected]);
      for (let i = 0; i < 196; i++) {
        if (level.defect[i] === 0)
          expect([...level.image.subarray(i * 4, i * 4 + 4)]).toEqual([...known.subarray(i * 4, i * 4 + 4)]);
      }
    }
  });

  it('weighs by the 75th percentile of the errors, by hand', () => {
    // A 7x7 level with the single defect pixel (3, 3) and r = 1: the nine patches centred on (2..4, 2..4) all cover it,
    // each with 8 comparable pixels (the defect is the ninth). A patch of cost k has the error 64 k / 8 = 8 k, so the
    // costs 0 (six patches), 12, 50 and 450 give the errors 0 x 6, 96, 400 and 3600. Sorted, the list has its 75th
    // percentile at index floor(0.75 x 8) = 6, so tau = 96 and the weights are 2^20 (six times), 2^20 x 96 / 192 =
    // 524288, floor(2^20 x 96 / 496) = 202950 and floor(2^20 x 96 / 3696) = 27235.
    const level = levelOf(
      7,
      7,
      (x, y) => [x * 30, y * 30, 7, 255],
      (x, y) => x === 3 && y === 3,
      1
    );
    level.comparable = Uint8Array.from(level.defect, (d) => (d === 0 ? 1 : 0));
    const nnf = newNnf(49);
    const centres = [2, 3, 4].flatMap((y) => [2, 3, 4].map((x) => y * 7 + x));
    expect([...level.targetList]).toEqual(centres);
    const costs = [0, 0, 0, 0, 0, 0, 12, 50, 450];
    // The sources are known patches whose centres are 8, 12, 36, 40, 10, 22, 38, 26 and 40.
    const sources = [8, 12, 36, 40, 10, 22, 38, 26, 40];
    centres.forEach((c, k) => {
      nnf.cost[c] = costs[k]!;
      nnf.offX[c] = (sources[k]! % 7) - (c % 7);
      nnf.offY[c] = Math.floor(sources[k]! / 7) - Math.floor(c / 7);
    });
    const before = Uint8Array.from(level.image);
    votePatches(level, 1, nnf);
    const weights = [1048576, 1048576, 1048576, 1048576, 1048576, 1048576, 524288, 202950, 27235];
    // The patch centred on c reads the pixel (3, 3) + (source - c), a known one.
    const red = (k: number) => before[(3 * 7 + 3 + (sources[k]! - centres[k]!)) * 4]!;
    const mean = (w: number[]) => {
      const total = w.reduce((a, b) => a + b, 0);
      return Math.floor((2 * w.reduce((a, wk, k) => a + wk * red(k), 0) + total) / (2 * total));
    };
    expect(level.image[(3 * 7 + 3) * 4]).toBe(mean(weights));
    // Other choices of tau (the largest error, the median, the smallest) would give different colours.
    const withTau = (tau: number) =>
      mean([0, 0, 0, 0, 0, 0, 96, 400, 3600].map((m) => Math.max(1, Math.floor((2 ** 20 * tau) / (tau + m)))));
    for (const tau of [3600, 400, 1]) expect(withTau(tau)).not.toBe(level.image[(3 * 7 + 3) * 4]);
  });
});

const PINNED_KEY = 'patchmatch-nnf-v1:5:2:3:5:4:3:4:2:1:c54fe9af';
const PINNED_FULL_KEY = 'patchmatch-nnf-v1:5:0:0:10:9:3:4:2:1:7847192a';

describe('patchMatchKey is sensitive to exactly the window', () => {
  const width = 10;
  const height = 9;
  const roi = { x: 2, y: 3, width: 5, height: 4 };
  const { request: base } = requestOf(width, height, noisePixel(3), inRect(3, 4, 2, 2), {
    excluded: new Uint8Array(width * height),
  });
  const key = patchMatchKey({ ...base, roi })!;

  it('changes with every byte inside the window and with none outside, including the ring just around it', () => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inside = x >= roi.x && x < roi.x + roi.width && y >= roi.y && y < roi.y + roi.height;
        const i = y * width + x;
        for (let c = 0; c < 4; c++) {
          const data = Uint8ClampedArray.from(base.image.data);
          data[i * 4 + c] ^= 0x55;
          expect(patchMatchKey({ ...base, roi, image: { ...base.image, data } }) !== key).toBe(inside);
        }
        const defect = Uint8Array.from(base.defect);
        defect[i] = defect[i] === 0 ? 1 : 0;
        expect(patchMatchKey({ ...base, roi, defect }) !== key).toBe(inside);
        const excluded = Uint8Array.from(base.excluded!);
        excluded[i] = 1;
        expect(patchMatchKey({ ...base, roi, excluded }) !== key).toBe(inside);
      }
    }
  });

  it('is a pinned string, so a change of the hash is a visible change of every stored key', () => {
    expect(key).toBe(PINNED_KEY);
    expect(patchMatchKey(base)).toBe(PINNED_FULL_KEY);
  });
});

describe('PatchMatchJob stepping', () => {
  const request = requestOf(40, 40, stripes, inRect(14, 14, 12, 12)).request;
  const callsToFinish = (size: number): number => {
    const job = new PatchMatchJob(request);
    let calls = 0;
    while (!job.step(size)) calls++;
    return calls + 1;
  };

  it('runs at least one unit however small the budget, and a fractional budget is rounded down', () => {
    const units = new PatchMatchJob(request).unitCount;
    expect(callsToFinish(1)).toBe(units);
    expect(callsToFinish(0)).toBe(units);
    expect(callsToFinish(-3)).toBe(units);
    expect(callsToFinish(0.5)).toBe(units);
    expect(callsToFinish(1.5)).toBe(units);
    expect(callsToFinish(2)).toBe(Math.ceil(units / 2));
    expect(callsToFinish(2.9)).toBe(Math.ceil(units / 2));
    expect(callsToFinish(3)).toBe(Math.ceil(units / 3));
    const lone = new PatchMatchJob(request);
    expect(lone.done).toBe(false);
    lone.step(0);
    expect(lone.done).toBe(false);
  });

  it('a cancelled job never reports itself finished, refused or not', () => {
    const refused = new PatchMatchJob({ ...request, radius: 0 });
    expect(refused.step(1)).toBe(true);
    refused.cancel();
    expect(refused.step(1)).toBe(false);
    const running = new PatchMatchJob(request);
    running.cancel();
    expect(running.step(1000)).toBe(false);
  });

  it("reports the mean error of the finest level's targets, rounded down, and the pixels of a replay of its units", () => {
    const single = {
      ...requestOf(48, 48, noisePixel(8), inRect(18, 18, 7, 7), { seed: 41 }).request,
      rounds: 1,
      iterations: 3,
    };
    const plan = planPatchMatch(single);
    if ('reason' in plan) throw new Error(plan.detail);
    const r = plan.settings.radius;
    const last = plan.levels.length - 1;
    expect(last).toBeGreaterThan(0);
    let current = initialNnf(plan.levels[last]!, r, 41, last);
    let spare = newNnf(plan.levels[last]!.width * plan.levels[last]!.height);
    let total = 0;
    for (let l = last; l >= 0; l--) {
      const level = plan.levels[l]!;
      if (l < last) {
        prolongEstimate(plan.levels[l + 1]!, level);
        current = prolongNnf(plan.levels[l + 1]!, current, level, r, 41, l);
        spare = newNnf(level.width * level.height);
      }
      for (let pass = 0; pass < 3; pass++) {
        searchPass(level, r, current, spare, 41, l, 0, pass);
        [current, spare] = [spare, current];
      }
      total = votePatches(level, r, current);
    }
    const result = synthesized(synthesize(single));
    expect(result.meanError).toBe(Math.floor(total / plan.levels[0]!.targetList.length));
    expect(total % plan.levels[0]!.targetList.length).not.toBe(0);
    for (let i = 0; i < 48 * 48; i++)
      expect([...result.pixels.subarray(i * 4, i * 4 + 4)]).toEqual([
        ...plan.levels[0]!.image.subarray(i * 4, i * 4 + 4),
      ]);
  });
});

describe('patchMatchWorkspaceBytes against an independent count', () => {
  const expected = (width: number, height: number): number => {
    const sizes: number[] = [];
    let w = width;
    let h = height;
    for (;;) {
      sizes.push(w * h);
      if ((w <= 1 && h <= 1) || sizes.length === 12) break;
      w = Math.ceil(w / 2);
      h = Math.ceil(h / 2);
    }
    const finest = sizes[0]!;
    const next = sizes.length > 1 ? sizes[1]! : 0;
    return sizes.reduce((a, n) => a + 21 * n, 0) + 24 * (finest + next) + 48 * finest;
  };

  it.each([
    [1, 1],
    [1, 2],
    [2, 1],
    [3, 5],
    [8, 8],
    [37, 19],
    [64, 64],
    [1, 1 << 20],
    [1 << 20, 1],
    [1024, 1024],
  ])('%d by %d', (width, height) => {
    expect(patchMatchWorkspaceBytes(width, height)).toBe(expected(width, height));
  });
});

// ---- frozen results -----------------------------------------------------------------------------------------------

/** FNV-1a over the bytes, written out here so that the expected values do not come from the module. */
function fnvBytes(bytes: ArrayLike<number>): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

describe('frozen results of patchmatch-nnf-v1', () => {
  // The algorithm is integer arithmetic over a counter hash, so these values are the same on every engine. A change
  // of any of them is a change of the algorithm: it needs a new `PATCHMATCH_ALGORITHM` name, and every stored result
  // that names the old one stays valid because it holds its pixels, not the means to recompute them.
  const blobs =
    (...rects: Array<[number, number, number, number]>) =>
    (x: number, y: number) =>
      rects.some(([x0, y0, w, h]) => x >= x0 && x < x0 + w && y >= y0 && y < y0 + h);
  const maskOf = (width: number, height: number, fn: (x: number, y: number) => boolean) =>
    Uint8Array.from({ length: width * height }, (_, i) => (fn(i % width, Math.floor(i / width)) ? 1 : 0));

  const cases: Array<{
    name: string;
    request: () => PatchMatchRequest;
    hash: string;
    levels: number;
    meanError: number;
  }> = [
    {
      name: 'noise with holes on the left and top edges and an exclusion block',
      request: () =>
        requestOf(64, 64, noisePixel(3), blobs([0, 20, 9, 12], [30, 0, 10, 7]), {
          seed: 17,
          excluded: maskOf(64, 64, inRect(45, 40, 12, 10)),
        }).request,
      hash: '99720eeb',
      levels: 2,
      meanError: 153159,
    },
    {
      name: 'noise with holes in the right and bottom corners',
      request: () =>
        requestOf(48, 48, noisePixel(9), blobs([40, 36, 8, 8], [38, 0, 10, 5]), { seed: 4294967295, radius: 2 })
          .request,
      hash: '10943862',
      levels: 3,
      meanError: 215822,
    },
    {
      name: 'a band across the whole width of a noise image',
      request: () =>
        requestOf(40, 40, noisePixel(5), inRect(0, 17, 40, 5), { seed: 0, iterations: 3, rounds: 3 }).request,
      hash: '9f259b39',
      levels: 1,
      meanError: 444900,
    },
    {
      name: 'a small hole in noise, one level',
      request: () => requestOf(40, 40, noisePixel(6), inRect(18, 19, 3, 3), { seed: 99, radius: 2 }).request,
      hash: 'c122cc30',
      levels: 1,
      meanError: 435718,
    },
    {
      name: 'a window inside a larger image',
      request: () => ({
        ...requestOf(80, 70, noisePixel(7), inRect(40, 30, 6, 9), { seed: 12345 }).request,
        roi: { x: 20, y: 10, width: 50, height: 52 },
      }),
      hash: '149eead6',
      levels: 1,
      meanError: 369798,
    },
  ];

  it.each(cases)('$name', ({ request, hash, levels, meanError }) => {
    const result = synthesized(synthesize(request()));
    expect({ hash: fnvBytes(result.pixels), levels: result.levels, meanError: result.meanError }).toEqual({
      hash,
      levels,
      meanError,
    });
  });
});

// ---- quality against the baselines -------------------------------------------------------------------------------

type Fixture = {
  name: string;
  width: number;
  height: number;
  pixel: (x: number, y: number) => Pixel;
  hole: (x: number, y: number) => boolean;
};

const tileRandom = rng(11);
const tile = Array.from({ length: 64 }, (): Pixel => [
  Math.floor(tileRandom() * 256),
  Math.floor(tileRandom() * 256),
  Math.floor(tileRandom() * 256),
  255,
]);
const tilePixel = (x: number, y: number): Pixel => tile[(y % 8) * 8 + (x % 8)]!;

const FIXTURES: Fixture[] = [
  { name: 'stripes', width: 40, height: 40, pixel: stripes, hole: inRect(14, 14, 12, 12) },
  {
    name: 'checker',
    width: 48,
    height: 48,
    pixel: (x, y) => {
      const v = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 1 ? 30 : 230;
      return [v, 255 - v, 90, 255];
    },
    hole: inRect(18, 18, 12, 12),
  },
  { name: 'tile', width: 96, height: 96, pixel: tilePixel, hole: inRect(41, 41, 14, 14) },
  { name: 'tile-spot', width: 64, height: 64, pixel: tilePixel, hole: inRect(30, 30, 3, 3) },
  {
    name: 'ramp-bars',
    width: 96,
    height: 96,
    pixel: (x, y) => [Math.floor(x * 3) % 256, y % 16 < 8 ? 200 : 60, 120, 255],
    hole: inRect(39, 39, 18, 18),
  },
  {
    name: 'tile-noisy',
    width: 96,
    height: 96,
    pixel: (x, y) => {
      const r = rng(x * 131 + y * 7919 + 5)();
      const t = tilePixel(x, y);
      return [0, 1, 2].map((c) => Math.max(0, Math.min(255, t[c]! + Math.floor((r - 0.5) * 12)))).concat(255) as Pixel;
    },
    hole: inRect(41, 41, 14, 14),
  },
  {
    name: 'diagonal-edge',
    width: 96,
    height: 96,
    pixel: (x, y) => (x + y < 96 ? [200, 60, 60, 255] : [40, 90, 200, 255]),
    hole: inRect(38, 38, 20, 20),
  },
];

function errorInDefect(
  pixels: ArrayLike<number>,
  truth: ArrayLike<number>,
  defect: Uint8Array
): { mae: number; wrong: number } {
  let sum = 0;
  let count = 0;
  let wrong = 0;
  for (let i = 0; i < defect.length; i++) {
    if (defect[i] === 0) continue;
    count++;
    let off = false;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(pixels[i * 4 + c]! - truth[i * 4 + c]!);
      sum += d;
      if (d > 8) off = true;
    }
    if (off) wrong++;
  }
  return { mae: sum / (3 * count), wrong: wrong / count };
}

/** Each defect pixel takes the colour of the nearest known pixel (ties by lower index): the "proximity" baseline. */
function nearestFill(image: Uint8ClampedArray, defect: Uint8Array, width: number): Uint8ClampedArray {
  const out = Uint8ClampedArray.from(image);
  const known: number[] = [];
  for (let i = 0; i < defect.length; i++) if (defect[i] === 0) known.push(i);
  for (let i = 0; i < defect.length; i++) {
    if (defect[i] === 0) continue;
    const x = i % width;
    const y = (i - x) / width;
    let best = Infinity;
    let from = -1;
    for (const j of known) {
      const jx = j % width;
      const d = (jx - x) ** 2 + ((j - jx) / width - y) ** 2;
      if (d < best) {
        best = d;
        from = j;
      }
    }
    out.set(image.subarray(from * 4, from * 4 + 4), i * 4);
  }
  return out;
}

function meanFill(image: Uint8ClampedArray, defect: Uint8Array): Uint8ClampedArray {
  const out = Uint8ClampedArray.from(image);
  const sum = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < defect.length; i++) {
    if (defect[i] !== 0) continue;
    n++;
    for (let c = 0; c < 3; c++) sum[c]! += image[i * 4 + c]!;
  }
  for (let i = 0; i < defect.length; i++)
    if (defect[i] !== 0) for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(sum[c]! / n);
  return out;
}

describe('quality fixtures against the proximity and mean baselines', () => {
  const run = (fixture: Fixture) => {
    const { request, truth } = requestOf(fixture.width, fixture.height, fixture.pixel, fixture.hole);
    const result = synthesized(synthesize(request));
    return {
      request,
      truth,
      patchmatch: errorInDefect(result.pixels, truth, request.defect),
      nearest: errorInDefect(
        nearestFill(request.image.data as Uint8ClampedArray, request.defect, fixture.width),
        truth,
        request.defect
      ),
      mean: errorInDefect(meanFill(request.image.data as Uint8ClampedArray, request.defect), truth, request.defect),
    };
  };
  const byName = (name: string) => FIXTURES.find((f) => f.name === name)!;

  it.each(['stripes', 'checker', 'tile', 'tile-spot', 'ramp-bars'])(
    '%s: repeated structure is filled exactly where the baselines are far off',
    (name) => {
      const { patchmatch, nearest, mean } = run(byName(name));
      expect(patchmatch).toEqual({ mae: 0, wrong: 0 });
      expect(nearest.mae).toBeGreaterThan(15);
      expect(nearest.wrong).toBeGreaterThan(0.3);
      expect(mean.mae).toBeGreaterThan(30);
      expect(mean.wrong).toBe(1);
    }
  );

  it('tile-noisy: a noisy repeat is filled within the noise (about a third of a grey level a pixel)', () => {
    const { patchmatch, nearest, mean } = run(byName('tile-noisy'));
    expect(patchmatch.mae).toBeLessThan(1);
    expect(patchmatch.wrong).toBeLessThan(0.02);
    expect(nearest.mae).toBeGreaterThan(50);
    expect(mean.mae).toBeGreaterThan(50);
  });

  it("diagonal-edge: continues a straight edge through the hole, but a flat edge is the proximity fill's own case", () => {
    const { patchmatch, nearest, mean } = run(byName('diagonal-edge'));
    expect(patchmatch.mae).toBeLessThan(8);
    expect(patchmatch.wrong).toBeLessThan(0.1);
    expect(mean.mae).toBeGreaterThan(40);
    // No universal claim: here the nearest-pixel fill is exact and this search is not.
    expect(nearest.mae).toBe(0);
    expect(patchmatch.mae).toBeGreaterThan(nearest.mae);
  });
});

// ---- resources ----------------------------------------------------------------------------------------------------

describe('patchMatchWorkspaceBytes', () => {
  it('grows with the window, in proportion to its area, before anything is allocated', () => {
    const small = patchMatchWorkspaceBytes(64, 64);
    const big = patchMatchWorkspaceBytes(128, 128);
    expect(big / small).toBeGreaterThan(3.8);
    expect(big / small).toBeLessThan(4.2);
    expect(patchMatchWorkspaceBytes(1, 1)).toBeGreaterThan(0);
    // The maximum window, one megapixel, is bounded by the formula the card asks to be checked before search.
    const biggest = patchMatchWorkspaceBytes(1024, 1024);
    expect(biggest).toBeGreaterThan(100 * 1024 * 1024);
    expect(biggest).toBeLessThan(160 * 1024 * 1024);
  });

  it('bounds the typed arrays a plan really holds, and is not many times larger than them', () => {
    for (const [width, height, side] of [
      [64, 64, 12],
      [96, 80, 20],
      [200, 150, 40],
    ] as const) {
      const { request } = requestOf(
        width,
        height,
        stripes,
        inRect(Math.floor((width - side) / 2), Math.floor((height - side) / 2), side, side)
      );
      const plan = planPatchMatch(request);
      if ('reason' in plan) throw new Error(plan.detail);
      let held = 0;
      for (const level of plan.levels) {
        for (const array of [
          level.image,
          level.defect,
          level.bad,
          level.valid,
          level.validList,
          level.target,
          level.targetList,
          level.knownSupport,
          level.comparable,
        ]) {
          held += array?.byteLength ?? 0;
        }
      }
      const finest = plan.levels[0]!;
      const nnf = newNnf(finest.width * finest.height);
      expect(nnf.offX.byteLength + nnf.offY.byteLength + nnf.cost.byteLength).toBe(12 * finest.width * finest.height);
      const estimate = patchMatchWorkspaceBytes(width, height);
      expect(held).toBeLessThanOrEqual(estimate);
      expect(estimate).toBeLessThan(held * 6);
    }
  });

  it('is an exact count of the per-pixel arrays: 21 bytes a pixel on the finest level and a quarter of that on each coarser', () => {
    // 8x8: levels 8x8, 4x4, 2x2, 1x1 at 21 bytes (image 4, masks 5, support 4, lists 8), NNF pairs for the two finest
    // levels at 24, and the vote buffers of the finest at 48.
    const pixels = 64 + 16 + 4 + 1;
    expect(patchMatchWorkspaceBytes(8, 8)).toBe(pixels * 21 + 24 * (64 + 16) + 48 * 64);
  });
});
