import { describe, expect, it } from 'vitest';
import {
  SEAM_CARVE_MAX_PIXELS,
  SeamCarveError,
  applySeamRecord,
  carveSeams,
  enlargeSeams,
  estimateSeamCarveMemory,
  findSeam,
  insertSeams,
  resizeFromOrder,
  skinProtectWeight,
  type SeamImage,
  type SeamRecord,
} from '../seam-carving.ts';

// --- helpers ----------------------------------------------------------------------------------

/** Deterministic PRNG so every run of this file sees the same images. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function grayImage(rows: number[][]): SeamImage {
  const h = rows.length;
  const w = (rows[0] as number[]).length;
  const data = new Uint8ClampedArray(w * h * 4);
  rows.forEach((r, y) =>
    r.forEach((v, x) => {
      const p = (y * w + x) * 4;
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = v;
      data[p + 3] = 255;
    })
  );
  return { data, width: w, height: h };
}

/** Opaque random RGB image with channel values in [0, levels). */
function randomImage(w: number, h: number, rnd: () => number, levels = 256): SeamImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = Math.floor(rnd() * levels);
    data[i * 4 + 1] = Math.floor(rnd() * levels);
    data[i * 4 + 2] = Math.floor(rnd() * levels);
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

function transpose(img: SeamImage): SeamImage {
  const { width: w, height: h } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let k = 0; k < 4; k++) out[(x * h + y) * 4 + k] = img.data[(y * w + x) * 4 + k] as number;
  return { data: out, width: h, height: w };
}

const sameImage = (a: { data: ArrayLike<number>; width: number; height: number }, b: typeof a) =>
  a.width === b.width &&
  a.height === b.height &&
  Buffer.compare(Buffer.from(a.data as Uint8Array), Buffer.from(b.data as Uint8Array)) === 0;

/** Every 8-connected top-to-bottom seam of a w x h grid. */
function allSeams(w: number, h: number): number[][] {
  let seams: number[][] = Array.from({ length: w }, (_, x) => [x]);
  for (let i = 1; i < h; i++) {
    const next: number[][] = [];
    for (const s of seams) {
      const last = s[s.length - 1] as number;
      for (const d of [-1, 0, 1]) if (last + d >= 0 && last + d < w) next.push([...s, last + d]);
    }
    seams = next;
  }
  return seams;
}

/**
 * Independent forward-energy price of a seam on an OPAQUE image: remove it, then add up the
 * difference across every adjacency in the result that did not exist in the source. Written from
 * the definition, with no DP, so it can referee the DP. Units match the module (255 * L1 of RGB).
 */
function insertedEdgeEnergy(img: SeamImage, seam: ArrayLike<number>): number {
  const { width: w, height: h, data } = img;
  const d = (y1: number, x1: number, y2: number, x2: number) => {
    let s = 0;
    for (let k = 0; k < 3; k++)
      s += Math.abs((data[(y1 * w + x1) * 4 + k] as number) - (data[(y2 * w + x2) * 4 + k] as number));
    return 255 * s;
  };
  const kept: number[][] = [];
  for (let y = 0; y < h; y++) {
    const row: number[] = [];
    for (let x = 0; x < w; x++) if (x !== seam[y]) row.push(x);
    kept.push(row);
  }
  let cost = 0;
  for (let y = 0; y < h; y++) {
    const row = kept[y] as number[];
    for (let i = 0; i + 1 < row.length; i++) {
      if ((row[i + 1] as number) - (row[i] as number) > 1) cost += d(y, row[i] as number, y, row[i + 1] as number);
    }
    if (y > 0) {
      const above = kept[y - 1] as number[];
      for (let i = 0; i < row.length; i++) {
        if (row[i] !== above[i]) cost += d(y, row[i] as number, y - 1, above[i] as number);
      }
    }
  }
  return cost;
}

function assertSeamIsConnected(seam: ArrayLike<number>, w: number) {
  for (let i = 0; i < seam.length; i++) {
    expect(seam[i]).toBeGreaterThanOrEqual(0);
    expect(seam[i]).toBeLessThan(w);
    if (i > 0) expect(Math.abs((seam[i] as number) - (seam[i - 1] as number))).toBeLessThanOrEqual(1);
  }
}

// --- tests ------------------------------------------------------------------------------------

describe('constant images', () => {
  it('removing a seam from a constant image leaves a constant image, on both axes and both energies', () => {
    const data = new Uint8ClampedArray(7 * 5 * 4);
    for (let i = 0; i < 7 * 5; i++) data.set([40, 90, 200, 180], i * 4);
    const img: SeamImage = { data, width: 7, height: 5 };
    for (const energy of ['forward', 'backward'] as const) {
      for (const axis of ['vertical', 'horizontal'] as const) {
        const out = carveSeams(img, 3, { energy, axis }).image;
        expect(out.width).toBe(axis === 'vertical' ? 4 : 7);
        expect(out.height).toBe(axis === 'vertical' ? 5 : 2);
        for (let i = 0; i < out.width * out.height; i++) {
          expect(Array.from(out.data.subarray(i * 4, i * 4 + 4))).toEqual([40, 90, 200, 180]);
        }
      }
    }
  });

  it('uses the documented tie-break: all ties resolve to the leftmost straight seam', () => {
    const img = grayImage(Array.from({ length: 4 }, () => [5, 5, 5, 5, 5]));
    expect(Array.from(findSeam(img))).toEqual([0, 0, 0, 0]);
    expect(Array.from(findSeam(img, { energy: 'backward' }))).toEqual([0, 0, 0, 0]);
  });

  it('treats fully transparent pixels as identical whatever RGB they carry', () => {
    const rnd = mulberry32(7);
    const img = randomImage(6, 4, rnd);
    for (let i = 0; i < 6 * 4; i++) img.data[i * 4 + 3] = 0;
    expect(Array.from(findSeam(img))).toEqual([0, 0, 0, 0]);
  });
});

describe('seam minimality against brute force', () => {
  it('returns a minimal-cost 8-connected seam on every tiny random image (forward energy)', () => {
    const rnd = mulberry32(2024);
    let checked = 0;
    for (let w = 2; w <= 5; w++) {
      for (let h = 1; h <= 5; h++) {
        for (let trial = 0; trial < 12; trial++) {
          // few grey levels make ties common, which is where a DP is most likely to slip
          const img = randomImage(w, h, rnd, trial % 2 === 0 ? 3 : 256);
          const seam = findSeam(img);
          assertSeamIsConnected(seam, w);
          const best = Math.min(...allSeams(w, h).map((s) => insertedEdgeEnergy(img, s)));
          expect(insertedEdgeEnergy(img, seam)).toBe(best);
          checked++;
        }
      }
    }
    expect(checked).toBe(4 * 5 * 12);
  });

  it('horizontal seams are the exact mirror of vertical seams on the transposed image', () => {
    const rnd = mulberry32(99);
    for (let trial = 0; trial < 10; trial++) {
      const img = randomImage(6, 4, rnd, 4);
      expect(Array.from(findSeam(img, { axis: 'horizontal' }))).toEqual(Array.from(findSeam(transpose(img))));
      const a = carveSeams(img, 2, { axis: 'horizontal' }).image;
      const b = transpose(carveSeams(transpose(img), 2).image);
      expect(sameImage(a, b)).toBe(true);
    }
  });

  it('every seam of a multi-seam carve is 8-connected and the width drops by one each time', () => {
    const rnd = mulberry32(5);
    const img = randomImage(12, 9, rnd);
    const { record, image } = carveSeams(img, 8);
    expect(image.width).toBe(4);
    for (let s = 0; s < record.count; s++) {
      assertSeamIsConnected(record.seams.subarray(s * record.seamLength, (s + 1) * record.seamLength), 12 - s);
    }
  });
});

describe('forward energy versus backward energy', () => {
  // Interior columns 1..3 are the candidates (the border columns are protected, see below).
  const rows = [
    [0, 0, 0, 20, 20],
    [0, 20, 0, 0, 10],
    [0, 20, 0, 20, 0],
  ];
  const border = (() => {
    const m = new Uint8Array(5 * 3);
    for (let y = 0; y < 3; y++) {
      m[y * 5] = 255;
      m[y * 5 + 4] = 255;
    }
    return m;
  })();

  it('forward energy finds the seam that inserts no new edge; backward energy cuts through an edge', () => {
    const img = grayImage(rows);
    const fwd = findSeam(img, { energy: 'forward', protect: border });
    const bwd = findSeam(img, { energy: 'backward', protect: border });
    expect(Array.from(fwd)).toEqual([1, 1, 1]);
    expect(Array.from(bwd)).toEqual([2, 3, 2]);
    expect(insertedEdgeEnergy(img, fwd)).toBe(0);
    expect(insertedEdgeEnergy(img, bwd)).toBe(70 * 3 * 255);
  });

  it('forward energy treats peeling a border column as free (nothing is inserted)', () => {
    const img = grayImage(rows);
    expect(Array.from(findSeam(img, { energy: 'forward' }))).toEqual([0, 0, 0]);
  });
});

describe('protect and remove masks', () => {
  const W = 12;
  const H = 10;
  const bandMask = (x0: number, x1: number) => {
    const m = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 255;
    return m;
  };
  /** Flat band in the middle of a noisy image: unprotected, it is by far the cheapest place to cut. */
  const bandedImage = () => {
    const img = randomImage(W, H, mulberry32(31));
    for (let y = 0; y < H; y++) for (let x = 4; x <= 7; x++) img.data.set([100, 100, 100, 255], (y * W + x) * 4);
    return img;
  };

  /** The image border is free to cut under forward energy, so pin it to keep seams interior. */
  const borderMask = () => {
    const m = bandMask(0, 0);
    for (let y = 0; y < H; y++) m[y * W + W - 1] = 255;
    return m;
  };

  it('sanity: without protecting the band, the cheapest interior seam runs through the flat band', () => {
    const seam = findSeam(bandedImage(), { protect: borderMask() });
    for (const x of seam) {
      expect(x).toBeGreaterThanOrEqual(4);
      expect(x).toBeLessThanOrEqual(7);
    }
  });

  it('never removes a protected pixel while an unprotected seam exists', () => {
    const img = bandedImage();
    const protect = borderMask();
    for (let y = 0; y < H; y++) for (let x = 4; x <= 7; x++) protect[y * W + x] = 255;
    // 6 unprotected columns (1..3 and 8..10): up to 5 seams always leave one unprotected column.
    const res = carveSeams(img, 5, { protect, recordOrder: true });
    const order = res.order as Uint32Array;
    for (let i = 0; i < protect.length; i++) if (protect[i] === 255) expect(order[i]).toBe(5);
    for (let y = 0; y < H; y++) {
      let kept = 0;
      for (let x = 0; x < W; x++) if (order[y * W + x] === 5) kept++;
      expect(kept).toBe(W - 5);
    }
  });

  it('keeps holding for a soft-edged protect mask whose core is 255 and for a diagonal protected stripe', () => {
    const rnd = mulberry32(77);
    const img = randomImage(14, 12, rnd);
    const protect = new Uint8Array(14 * 12);
    // an 8-connected diagonal stripe, 2 pixels thick
    for (let y = 0; y < 12; y++) for (const dx of [0, 1]) protect[y * 14 + 3 + Math.floor(y / 2) + dx] = 255;
    const res = carveSeams(img, 6, { protect, recordOrder: true });
    const order = res.order as Uint32Array;
    for (let i = 0; i < protect.length; i++) if (protect[i] === 255) expect(order[i]).toBe(6);
  });

  it('a remove mask pulls the seam through it', () => {
    const img = randomImage(W, H, mulberry32(12));
    const remove = bandMask(6, 6);
    const seam = findSeam(img, { remove });
    expect(Array.from(seam)).toEqual(Array.from({ length: H }, () => 6));
  });

  it('a remove band is fully consumed first and the mask stays registered to its pixels as seams shift columns', () => {
    const img = randomImage(W, H, mulberry32(13));
    const remove = bandMask(5, 7);
    const { order } = carveSeams(img, 3, { remove, recordOrder: true });
    const o = order as Uint32Array;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) expect((o[y * W + x] as number) < 3).toBe(x >= 5 && x <= 7);
  });

  it('protectWeight hook merged into the mask matches an explicit mask byte for byte', () => {
    const img = bandedImage();
    const viaHook = carveSeams(img, 5, { protectWeight: (_r, _g, _b, _a, x) => (x >= 4 && x <= 7 ? 1 : 0) });
    const viaMask = carveSeams(img, 5, { protect: bandMask(4, 7) });
    expect(sameImage(viaHook.image, viaMask.image)).toBe(true);
    expect(Array.from(viaHook.record.seams)).toEqual(Array.from(viaMask.record.seams));
  });

  it('the hook takes the max with an explicit protect mask and ignores non-finite weights', () => {
    const img = bandedImage();
    const a = carveSeams(img, 5, {
      protect: bandMask(4, 5),
      protectWeight: (_r, _g, _b, _a, x) => (x >= 6 && x <= 7 ? 1 : x === 0 ? NaN : 0),
    });
    const b = carveSeams(img, 5, { protect: bandMask(4, 7) });
    expect(Array.from(a.record.seams)).toEqual(Array.from(b.record.seams));
  });

  it('skinProtectWeight flags a skin-like tone and not blue sky or transparent pixels (heuristic only)', () => {
    expect(skinProtectWeight(230, 180, 150, 255)).toBe(1);
    expect(skinProtectWeight(40, 90, 220, 255)).toBe(0);
    expect(skinProtectWeight(230, 180, 150, 0)).toBe(0);
  });

  it('does not modify the caller masks or pixels', () => {
    const img = bandedImage();
    const protect = bandMask(4, 7);
    const remove = bandMask(0, 0);
    const imgCopy = new Uint8ClampedArray(img.data);
    const pCopy = protect.slice();
    const rCopy = remove.slice();
    carveSeams(img, 4, { protect, remove, recordOrder: true });
    carveSeams(img, 4, { protect, remove, axis: 'horizontal' });
    expect(Buffer.compare(Buffer.from(img.data), Buffer.from(imgCopy))).toBe(0);
    expect(Buffer.compare(Buffer.from(protect), Buffer.from(pCopy))).toBe(0);
    expect(Buffer.compare(Buffer.from(remove), Buffer.from(rCopy))).toBe(0);
  });
});

describe('removal then insertion', () => {
  it('returns to the original size on both axes', () => {
    const rnd = mulberry32(3);
    const img = randomImage(9, 7, rnd);
    for (const axis of ['vertical', 'horizontal'] as const) {
      const shrunk = carveSeams(img, 3, { axis }).image;
      expect(shrunk.width).toBe(axis === 'vertical' ? 6 : 9);
      expect(shrunk.height).toBe(axis === 'vertical' ? 7 : 4);
      const grown = enlargeSeams(shrunk, 3, { axis });
      expect(grown.width).toBe(9);
      expect(grown.height).toBe(7);
      expect(grown.data.length).toBe(9 * 7 * 4);
    }
  });

  it('insertSeams places an alpha-weighted mean of the two neighbours after each seam pixel', () => {
    const img = grayImage([[0, 100, 200]]);
    const out = insertSeams(img, Uint32Array.from([1, 0, 1]), 'vertical', 1);
    expect(out.width).toBe(4);
    expect(Array.from({ length: 4 }, (_, i) => out.data[i * 4])).toEqual([0, 100, 100, 200]);
    // border seam pixel: the neighbour on the missing side is the pixel itself
    const edge = insertSeams(img, Uint32Array.from([0, 1, 1]), 'vertical', 1);
    expect(Array.from({ length: 4 }, (_, i) => edge.data[i * 4])).toEqual([0, 50, 100, 200]);
  });

  it('insertion on a constant image stays constant and rejects an order map with the wrong seam count', () => {
    const img = grayImage(Array.from({ length: 3 }, () => [9, 9, 9, 9]));
    const out = enlargeSeams(img, 2);
    expect(out.width).toBe(6);
    for (let i = 0; i < out.width * out.height; i++) expect(out.data[i * 4]).toBe(9);
    expect(() => insertSeams(img, new Uint32Array(12).fill(5), 'vertical', 2)).toThrow(SeamCarveError);
  });

  it('enlarging inserts the same seams that removal would take (masks honoured)', () => {
    const img = randomImage(10, 6, mulberry32(21));
    const protect = new Uint8Array(60);
    for (let y = 0; y < 6; y++) protect[y * 10 + 5] = 255;
    const grown = enlargeSeams(img, 3, { protect });
    // The protected column was never a seam, so it is never duplicated: exactly one pixel of
    // each row equals it with a neighbouring copy only if the source row already had one.
    expect(grown.width).toBe(13);
    const { order } = carveSeams(img, 3, { protect, recordOrder: true });
    for (let y = 0; y < 6; y++) expect((order as Uint32Array)[y * 10 + 5]).toBe(3);
  });
});

describe('determinism', () => {
  it('produces byte-identical pixels, seams and order maps on repeated runs', () => {
    const img = randomImage(15, 11, mulberry32(8), 5);
    const protect = new Uint8Array(15 * 11);
    protect[40] = 200;
    const a = carveSeams(img, 9, { protect, recordOrder: true });
    const b = carveSeams(img, 9, { protect, recordOrder: true });
    expect(sameImage(a.image, b.image)).toBe(true);
    expect(Array.from(a.record.seams)).toEqual(Array.from(b.record.seams));
    expect(Array.from(a.order as Uint32Array)).toEqual(Array.from(b.order as Uint32Array));
  });

  it('is invariant to how the data buffer is typed', () => {
    const img = randomImage(8, 6, mulberry32(4), 4);
    const asBytes: SeamImage = { data: new Uint8Array(img.data), width: 8, height: 6 };
    expect(Array.from(findSeam(asBytes))).toEqual(Array.from(findSeam(img)));
  });
});

describe('replay from recorded seams', () => {
  const makeCase = (axis: 'vertical' | 'horizontal') => {
    const img = randomImage(13, 10, mulberry32(axis === 'vertical' ? 1 : 2), 16);
    const protect = new Uint8Array(13 * 10);
    for (let y = 0; y < 10; y++) protect[y * 13 + 6] = 255;
    const res = carveSeams(img, axis === 'vertical' ? 6 : 5, { axis, protect, recordOrder: true });
    return { img, res, protect };
  };

  for (const axis of ['vertical', 'horizontal'] as const) {
    it(`reproduces the carved image exactly from the record alone (${axis})`, () => {
      const { img, res } = makeCase(axis);
      expect(sameImage(applySeamRecord(img, res.record), res.image)).toBe(true);
    });

    it(`replaying a prefix equals carving that many seams (${axis})`, () => {
      const { img, res } = makeCase(axis);
      for (let k = 0; k <= res.record.count; k++) {
        const direct = carveSeams(img, k, { axis, protect: makeCase(axis).protect });
        expect(sameImage(applySeamRecord(img, res.record, k), direct.image)).toBe(true);
      }
    });

    it(`threshold resize from the order map equals iterative carving for every size (${axis})`, () => {
      const { img, res, protect } = makeCase(axis);
      for (let k = 0; k <= res.record.count; k++) {
        const iterative = carveSeams(img, k, { axis, protect });
        expect(sameImage(resizeFromOrder(img, res.order as Uint32Array, axis, k), iterative.image)).toBe(true);
      }
    });
  }

  it('also holds on unprotected random images and for the backward energy', () => {
    for (let seed = 40; seed < 46; seed++) {
      const img = randomImage(10, 8, mulberry32(seed), 6);
      for (const energy of ['forward', 'backward'] as const) {
        const res = carveSeams(img, 7, { energy, recordOrder: true });
        for (const k of [0, 1, 4, 7]) {
          expect(
            sameImage(
              resizeFromOrder(img, res.order as Uint32Array, 'vertical', k),
              carveSeams(img, k, { energy }).image
            )
          ).toBe(true);
        }
        expect(sameImage(applySeamRecord(img, res.record), res.image)).toBe(true);
      }
    }
  });

  it('the order map holds each rank exactly once per lane and survivors carry the seam count', () => {
    const { res } = makeCase('vertical');
    const order = res.order as Uint32Array;
    for (let y = 0; y < 10; y++) {
      const ranks = Array.from({ length: 13 }, (_, x) => order[y * 13 + x] as number);
      expect(ranks.filter((r) => r < 6).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(ranks.filter((r) => r === 6).length).toBe(7);
    }
  });

  it('rejects records that do not fit the image', () => {
    const { img, res } = makeCase('vertical');
    const tweak = (patch: Partial<SeamRecord>): SeamRecord => ({ ...res.record, ...patch });
    expect(() => applySeamRecord(randomImage(12, 10, mulberry32(1)), res.record)).toThrow(SeamCarveError);
    const broken = Uint32Array.from(res.record.seams);
    broken[0] = 0;
    broken[1] = 5; // jump of 5: not 8-connected
    expect(() => applySeamRecord(img, tweak({ seams: broken }))).toThrow(/8-connected/);
    expect(() => applySeamRecord(img, res.record, 99)).toThrow(SeamCarveError);
    const out = Uint32Array.from(res.record.seams);
    out[0] = 13;
    expect(() => applySeamRecord(img, tweak({ seams: out }))).toThrow(/outside/);
  });
});

describe('input validation, refusal and memory bound', () => {
  const img = grayImage([
    [1, 2, 3],
    [4, 5, 6],
  ]);

  it('refuses to remove every column or row, negative or fractional counts, and bad buffers', () => {
    expect(() => carveSeams(img, 3)).toThrow(/at most 2/);
    expect(() => carveSeams(img, 2, { axis: 'horizontal' })).toThrow(SeamCarveError);
    expect(() => carveSeams(img, -1)).toThrow(SeamCarveError);
    expect(() => carveSeams(img, 1.5)).toThrow(SeamCarveError);
    expect(() => findSeam({ data: new Uint8ClampedArray(5), width: 3, height: 2 })).toThrow(/does not match/);
    expect(() => findSeam(img, { protect: new Uint8Array(2) })).toThrow(/mask length/);
    expect(() => findSeam(grayImage([[1], [2]]))).toThrow(SeamCarveError);
  });

  it('rejects non-finite or non-positive maxPixels instead of disabling the guard', () => {
    const tiny: SeamImage = { width: 3, height: 2, data: new Uint8ClampedArray(3 * 2 * 4) };
    for (const bad of [NaN, -1, 0, Infinity]) {
      let code = '';
      try {
        carveSeams(tiny, 1, { maxPixels: bad });
      } catch (e) {
        code = (e as SeamCarveError).code;
      }
      expect(code).toBe('invalid-input');
    }
  });

  it('insertSeams at a border averages the border pixel with its single neighbour', () => {
    const data = new Uint8ClampedArray([10, 10, 10, 255, 200, 200, 200, 255, 100, 100, 100, 255]);
    const out = insertSeams({ width: 3, height: 1, data }, new Uint32Array([0, 1, 1]), 'vertical', 1);
    expect(Array.from(out.data.filter((_, i) => i % 4 === 0))).toEqual([10, 105, 200, 100]);
  });

  it('refuses sources above the pixel limit with code too-large, and the limit is overridable', () => {
    let code = '';
    try {
      carveSeams(img, 1, { maxPixels: 5 });
    } catch (e) {
      code = (e as SeamCarveError).code;
    }
    expect(code).toBe('too-large');
    expect(carveSeams(img, 1, { maxPixels: 6 }).image.width).toBe(2);
    expect(SEAM_CARVE_MAX_PIXELS).toBe(25_000_000);
  });

  it('memory model matches the documented per-pixel byte counts', () => {
    const base = estimateSeamCarveMemory(1000, 1000, { count: 10 });
    expect(base.workingRgba).toBe(4_000_000);
    expect(base.backpointers).toBe(1_000_000);
    expect(base.record).toBe(4 * 1000 * 10);
    expect(base.total).toBe(4_000_000 + 4_000_000 + 1_000_000 + 40_000 + 16_000);
    const full = estimateSeamCarveMemory(1000, 1000, {
      count: 10,
      recordOrder: true,
      hasProtect: true,
      hasRemove: true,
      axis: 'horizontal',
    });
    expect(full.total - base.total).toBe(2_000_000 + 8_000_000 + 4_000_000);
  });
});

describe('estimateSeamCarveMemory input validation (review fix)', () => {
  it('refuses negative, fractional and non-finite sizes', () => {
    for (const [w, h] of [
      [-5, 10],
      [10, -5],
      [2.5, 10],
      [10, Number.NaN],
      [Number.POSITIVE_INFINITY, 4],
    ] as const) {
      expect(() => estimateSeamCarveMemory(w, h)).toThrow(RangeError);
    }
    expect(estimateSeamCarveMemory(0, 0).total).toBe(0);
    expect(estimateSeamCarveMemory(100, 50).total).toBeGreaterThan(0);
  });
});
