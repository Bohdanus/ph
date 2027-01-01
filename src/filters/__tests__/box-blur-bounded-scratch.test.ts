import { describe, expect, it } from 'vitest';

import { BOX_BLUR_MAX_RADIUS, boxBlur, type BoxBlurImage } from '../box-blur.ts';

/**
 * PEWORK-378: Box Blur keeps its integer pixel oracle but must not hold 32 bytes of horizontal
 * intermediates per source pixel. Memory and work are asserted deterministically (typed-array
 * constructor spy, source read counter) -- never by wall-clock time or a huge fixture.
 */

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number, alphaZeroShare = 0.2): BoxBlurImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = Math.floor(next() * 256);
    data[i * 4 + 1] = Math.floor(next() * 256);
    data[i * 4 + 2] = Math.floor(next() * 256);
    data[i * 4 + 3] = next() < alphaZeroShare ? 0 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

const randomMask = (n: number, seed: number): Uint8Array => {
  const next = rng(seed);
  return new Uint8Array(n).map(() => [0, 128, 255, Math.floor(next() * 256)][Math.floor(next() * 4)]);
};

/** Literal 2D definition: gather the clamped (2r+1)^2 window per pixel, no sliding sums. */
const oracle = (image: BoxBlurImage, r: number, mask?: Uint8Array | Uint8ClampedArray): Uint8ClampedArray => {
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data.length);
  const n = (2 * r + 1) ** 2;
  const clamp = (v: number, max: number) => Math.min(max - 1, Math.max(0, v));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sa = 0;
      const sc = [0, 0, 0];
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const i = (clamp(y + dy, height) * width + clamp(x + dx, width)) * 4;
          const a = data[i + 3];
          sa += a;
          for (let c = 0; c < 3; c++) sc[c] += data[i + c] * a;
        }
      }
      const o = (y * width + x) * 4;
      const filtered = [
        ...sc.map((s, c) => (sa === 0 ? data[o + c] : Math.floor((s + Math.floor(sa / 2)) / sa))),
        Math.floor((sa + Math.floor(n / 2)) / n),
      ];
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 4; c++) out[o + c] = Math.floor((data[o + c] * (255 - m) + filtered[c] * m + 127) / 255);
    }
  }
  return out;
};

/** The pre-PEWORK-378 algorithm: full-image Float64 horizontal intermediates (32 bytes/pixel). */
const legacyBoxBlur = (image: BoxBlurImage, radius: number, mask?: Uint8Array): Uint8ClampedArray => {
  const { width, height, data } = image;
  const windowArea = (2 * radius + 1) ** 2;
  const rowA = new Float64Array(width * height);
  const rowC = new Float64Array(width * height * 3);
  const cl = (v: number, max: number) => (v < 0 ? 0 : v >= max ? max - 1 : v);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dx = -radius; dx <= radius; dx++) {
        const i = (y * width + cl(x + dx, width)) * 4;
        const al = data[i + 3];
        a += al;
        r += data[i] * al;
        g += data[i + 1] * al;
        b += data[i + 2] * al;
      }
      const p = y * width + x;
      rowA[p] = a;
      rowC[p * 3] = r;
      rowC[p * 3 + 1] = g;
      rowC[p * 3 + 2] = b;
    }
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const p = cl(y + dy, height) * width + x;
        a += rowA[p];
        r += rowC[p * 3];
        g += rowC[p * 3 + 1];
        b += rowC[p * 3 + 2];
      }
      const o = (y * width + x) * 4;
      const half = Math.floor(a / 2);
      const f = [
        a === 0 ? data[o] : Math.floor((r + half) / a),
        a === 0 ? data[o + 1] : Math.floor((g + half) / a),
        a === 0 ? data[o + 2] : Math.floor((b + half) / a),
        Math.floor((a + Math.floor(windowArea / 2)) / windowArea),
      ];
      const m = mask === undefined ? 255 : mask[y * width + x];
      for (let c = 0; c < 4; c++) out[o + c] = Math.floor((data[o + c] * (255 - m) + f[c] * m + 127) / 255);
    }
  }
  return out;
};

const same = (actual: Uint8ClampedArray, expected: Uint8ClampedArray): void => {
  expect(actual.length).toBe(expected.length);
  expect(Array.from(actual)).toEqual(Array.from(expected));
};

// ---------------------------------------------------------------------------------------------
// Instrumentation
// ---------------------------------------------------------------------------------------------

const TYPED_ARRAY_NAMES = [
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
] as const;

interface Allocation {
  readonly type: string;
  readonly bytes: number;
}

/** Records every typed-array / ArrayBuffer constructed by `fn` (payload bytes, by constructor). */
const spyAllocations = <T>(fn: () => T): { result: T; allocations: Allocation[] } => {
  const allocations: Allocation[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>();
  const install = (name: string, bytesOf: (args: unknown[], bytesPerElement: number) => number, bpe: number) => {
    const original = g[name] as new (...args: unknown[]) => unknown;
    originals.set(name, original);
    g[name] = new Proxy(original, {
      construct(target, args, newTarget) {
        allocations.push({ type: name, bytes: bytesOf(args, bpe) });
        return Reflect.construct(target, args, newTarget);
      },
    });
  };
  for (const name of TYPED_ARRAY_NAMES) {
    const bpe = (g[name] as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
    install(
      name,
      (args, size) => {
        const first = args[0];
        if (typeof first === 'number') return first * size;
        if (first instanceof ArrayBuffer) return 0; // a view: the buffer itself is counted
        if (first !== null && typeof first === 'object') return ((first as { length?: number }).length ?? 0) * size;
        return 0;
      },
      bpe
    );
  }
  install('ArrayBuffer', (args) => (typeof args[0] === 'number' ? args[0] : 0), 1);
  try {
    return { result: fn(), allocations };
  } finally {
    for (const [name, original] of originals) g[name] = original;
  }
};

/** Payload bytes allocated by one blur call, split into the output buffer and everything else. */
const measure = (image: BoxBlurImage, radius: number, mask?: Uint8Array) => {
  const { result, allocations } = spyAllocations(() => boxBlur(image, radius, mask));
  const outputBytes = image.width * image.height * 4;
  const outputs = allocations.filter((a) => a.type === 'Uint8ClampedArray' && a.bytes === outputBytes);
  const total = allocations.reduce((sum, a) => sum + a.bytes, 0);
  return { result, allocations, outputCount: outputs.length, scratchBytes: total - outputBytes };
};

/** Source pixel bytes read (numeric index reads) while blurring: a deterministic work counter. */
const countSourceReads = (image: BoxBlurImage, radius: number, mask?: Uint8Array): number => {
  let reads = 0;
  const proxied = new Proxy(image.data, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  boxBlur({ width: image.width, height: image.height, data: proxied }, radius, mask);
  return reads;
};

/** All alpha >= 1 so no window needs the hidden-colour fallback. */
const opaqueish = (width: number, height: number, seed: number): BoxBlurImage => {
  const image = randomImage(width, height, seed, 0);
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = Math.max(1, image.data[i]);
  return image;
};

// ---------------------------------------------------------------------------------------------
// Integer pixel oracle
// ---------------------------------------------------------------------------------------------

describe('boxBlur bounded scratch: byte-exact pixel oracle', () => {
  const cases: Array<[number, number, number]> = [
    [1, 1, 1],
    [1, 1, 100],
    [1, 9, 1],
    [1, 9, 4],
    [9, 1, 4],
    [8, 1, 100],
    [2, 2, 1],
    [2, 2, 3],
    [3, 7, 1],
    [3, 7, 2],
    [7, 3, 2],
    [4, 6, 5],
    [5, 4, 9], // radius larger than both axes
    [6, 5, 10],
    [16, 9, 2],
    [13, 13, 3],
    [2, 31, 12], // narrow and tall
    [31, 2, 12], // wide and short
    [3, 17, 100], // radius 100 against a tall narrow image
  ];

  it.each(cases)('%ix%i radius %i equals the 2D oracle and the previous algorithm (no mask)', (w, h, r) => {
    for (const seed of [3, 11, 29]) {
      const image = randomImage(w, h, seed * 101 + w * 7 + h * 13 + r);
      const out = boxBlur(image, r).data;
      same(out, legacyBoxBlur(image, r));
      if (w * h * (2 * r + 1) ** 2 <= 400_000) same(out, oracle(image, r));
    }
  });

  it.each(cases)(
    '%ix%i radius %i equals the 2D oracle and the previous algorithm (masks 0/128/255/random)',
    (w, h, r) => {
      const image = randomImage(w, h, w * 17 + h * 5 + r);
      for (const mask of [
        new Uint8Array(w * h).fill(0),
        new Uint8Array(w * h).fill(128),
        new Uint8Array(w * h).fill(255),
        randomMask(w * h, 77 + r),
      ]) {
        const out = boxBlur(image, r, mask).data;
        same(out, legacyBoxBlur(image, r, mask));
        if (w * h * (2 * r + 1) ** 2 <= 400_000) same(out, oracle(image, r, mask));
      }
    }
  );

  it('fully opaque white 1x1 at the maximum radius: sums above signed int32 stay exact', () => {
    // total alpha 255 * 201^2 = 10_302_255; total colour*alpha 255 * 255 * 201^2 = 2_627_075_025 > 2^31.
    const white = { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) };
    expect(Array.from(boxBlur(white, BOX_BLUR_MAX_RADIUS).data)).toEqual([255, 255, 255, 255]);
    const white3 = { width: 3, height: 2, data: new Uint8ClampedArray(24).fill(255) };
    expect(Array.from(boxBlur(white3, BOX_BLUR_MAX_RADIUS).data)).toEqual(new Array(24).fill(255));
    // A non-trivial big-sum case: opaque colour 254 stays 254, not wrapped.
    const grey = { width: 2, height: 3, data: new Uint8ClampedArray(24).map((_, i) => (i % 4 === 3 ? 255 : 254)) };
    same(boxBlur(grey, BOX_BLUR_MAX_RADIUS).data, grey.data);
  });

  it('mostly transparent: alpha sum > 0 but output alpha rounds to 0 keeps the weighted colour', () => {
    // One alpha-1 pixel inside a transparent field with distinct hidden colours.
    for (const [w, h, r] of [
      [5, 1, 1],
      [1, 7, 2],
      [6, 6, 3],
      [3, 9, 100],
    ] as const) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) data.set([(i * 37) & 255, (i * 91) & 255, (i * 53 + 9) & 255, 0], i * 4);
      const hot = Math.floor((w * h) / 2);
      data.set([250, 10, 3, 1], hot * 4);
      const image = { width: w, height: h, data };
      const out = boxBlur(image, r).data;
      same(out, legacyBoxBlur(image, r));
      if (w * h * (2 * r + 1) ** 2 <= 400_000) same(out, oracle(image, r));
      // Alpha rounded to 0 everywhere, while the colour is the (only) contributing pixel's colour.
      expect(out[hot * 4 + 3]).toBe(0);
      expect(Array.from(out.slice(hot * 4, hot * 4 + 3))).toEqual([250, 10, 3]);
    }
  });

  it('a fully transparent image keeps every hidden colour', () => {
    const data = new Uint8ClampedArray(5 * 4 * 4).map((_, i) => (i % 4 === 3 ? 0 : (i * 7) & 255));
    const image = { width: 5, height: 4, data };
    same(boxBlur(image, 7).data, data);
  });

  it.each([Uint8Array, Uint8ClampedArray])(
    'preserves exact mask endpoints, fractional rounding and hidden colours (%s)',
    (Mask) => {
      const weights = [0, 1, 127, 128, 254, 255];
      const mask = new Mask(weights);
      const data = new Uint8ClampedArray([
        20, 200, 66, 0,
        250, 10, 3, 1,
        80, 52, 180, 0,
        135, 49, 201, 127,
        11, 241, 97, 255,
        222, 44, 99, 0,
      ]);
      const image = { width: 3, height: 2, data };
      const before = data.slice();
      for (const radius of [1, 4, BOX_BLUR_MAX_RADIUS]) {
        const result = boxBlur(image, radius, mask);
        same(result.data, oracle(image, radius, mask));
        expect(result.data.buffer).not.toBe(data.buffer);
        expect(result.data.buffer).not.toBe(mask.buffer);
        same(result.data.slice(0, 4), before.slice(0, 4));
        same(result.data.slice(20), boxBlur(image, radius).data.slice(20));
      }
      same(data, before);
      expect(Array.from(mask)).toEqual(weights);

      // Every window has alpha sum zero. In the next case the positive sum rounds to zero.
      for (let i = 3; i < data.length; i += 4) data[i] = 0;
      same(boxBlur(image, 1, mask).data, data);
      data[7] = 1;
      const blurred = boxBlur(image, 4);
      expect(blurred.data[7]).toBe(0);
      same(boxBlur(image, 4, mask).data, oracle(image, 4, mask));
    }
  );

  it('does not mutate source or mask even when they share the same backing', () => {
    const data = new Uint8ClampedArray([10, 255, 0, 1, 127, 128, 254, 255, 9, 2, 7, 0]);
    const image = { width: 3, height: 1, data };
    const mask = new Uint8Array(data.buffer, 4, 3);
    const before = data.slice();
    const result = boxBlur(image, 2, mask);
    same(result.data, oracle(image, 2, mask));
    expect(result.data.buffer).not.toBe(data.buffer);
    same(data, before);
    expect(Array.from(mask)).toEqual([127, 128, 254]);
  });

  it('rejects the same inputs as before', () => {
    expect(() => boxBlur(randomImage(2, 2, 1), 0)).toThrow(RangeError);
    expect(() => boxBlur(randomImage(2, 2, 1), BOX_BLUR_MAX_RADIUS + 1)).toThrow(RangeError);
    expect(() => boxBlur({ width: 2, height: 2, data: new Uint8ClampedArray(15) }, 1)).toThrow(RangeError);
    expect(boxBlur({ width: 4, height: 0, data: new Uint8ClampedArray(0) }, 3).data.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Bounded scratch (allocation payload)
// ---------------------------------------------------------------------------------------------

/** Three interleaved (alpha, R, G, B) Float64 rows: column sums plus entering and leaving rows. */
const SCRATCH_BYTES_PER_COLUMN = 3 * 4 * 8;

describe('boxBlur bounded scratch: allocation payload', () => {
  it('allocates exactly one output buffer and scratch bounded by the width alone', () => {
    for (const [w, h, r] of [
      [1, 1, 100],
      [1, 40, 5],
      [40, 1, 5],
      [17, 33, 4],
      [64, 64, 1],
      [64, 64, 100],
      [3, 300, 100],
    ] as const) {
      const { result, outputCount, scratchBytes } = measure(randomImage(w, h, 5), r);
      expect(result.data.length).toBe(w * h * 4);
      expect(outputCount).toBe(1);
      expect(scratchBytes).toBeLessThanOrEqual(SCRATCH_BYTES_PER_COLUMN * w);
      expect(scratchBytes).toBeGreaterThan(0);
    }
  });

  it('scratch does not grow with image height or radius', () => {
    const base = measure(randomImage(24, 4, 9), 2).scratchBytes;
    for (const h of [1, 4, 25, 400]) {
      for (const r of [1, 2, 7, 100]) {
        expect(measure(randomImage(24, h, 9), r).scratchBytes).toBe(base);
      }
    }
  });

  it('scratch grows linearly with width only', () => {
    const per = (w: number) => measure(randomImage(w, 9, 1), 3).scratchBytes / w;
    expect(per(1)).toBe(per(50));
    expect(per(50)).toBe(per(333));
  });

  it('a tall image no longer pays 32 bytes per pixel (previous algorithm: 32*W*H)', () => {
    const w = 8;
    const h = 2000;
    const { scratchBytes } = measure(randomImage(w, h, 2), 3);
    const previous = 32 * w * h; // 512_000
    expect(scratchBytes).toBeLessThanOrEqual(SCRATCH_BYTES_PER_COLUMN * w);
    expect(scratchBytes * 100).toBeLessThan(previous);
  });

  it('every scratch allocation is a Float64Array of whole rows', () => {
    const { allocations } = measure(randomImage(10, 10, 4), 3);
    for (const a of allocations) {
      if (a.type === 'Uint8ClampedArray' && a.bytes === 400) continue;
      expect(a.type).toBe('Float64Array');
      expect(a.bytes).toBeLessThanOrEqual(4 * 10 * 8);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Deterministic work counts
// ---------------------------------------------------------------------------------------------

describe('boxBlur bounded scratch: work counts', () => {
  const rowGenerations = (h: number, r: number) => Math.min(r, h - 1) + 1 + 2 * (h - 1);
  const readsPerRowGeneration = (w: number, r: number) => 4 * (Math.min(r, w - 1) + 1) + 8 * (w - 1);

  it.each([
    [1, 1, 1],
    [1, 12, 3],
    [12, 1, 3],
    [9, 7, 2],
    [9, 7, 100],
    [20, 30, 4],
    [6, 40, 100],
  ])('%ix%i radius %i: source reads = row generations x per-row reads for an unmasked opaque image', (w, h, r) => {
    const image = opaqueish(w, h, w + h + r);
    const baseReads = rowGenerations(h, r) * readsPerRowGeneration(w, r);
    expect(countSourceReads(image, r)).toBe(baseReads);
    expect(countSourceReads(image, r, new Uint8Array(w * h).fill(255))).toBe(baseReads);
    const mask = new Uint8Array(w * h).map((_, i) => (i % 3 === 0 ? 255 : i % 3 === 1 ? 0 : 128));
    const blendedPixels = mask.reduce((count, m) => count + (m === 255 ? 0 : 1), 0);
    expect(countSourceReads(image, r, mask)).toBe(baseReads + 4 * blendedPixels);
  });

  it('work is linear in H (each row is generated at most twice) and independent of radius past the image', () => {
    const w = 11;
    const small = countSourceReads(opaqueish(w, 5, 3), 100);
    expect(countSourceReads(opaqueish(w, 5, 3), 50)).toBe(small);
    expect(countSourceReads(opaqueish(w, 5, 3), 10)).toBe(small); // radius >= max(W-1, H-1)
    // Doubling H adds one row's worth of work per row, nothing multiplied by r.
    const reads = (h: number) => countSourceReads(opaqueish(w, h, 3), 60);
    const perRow = reads(201) - reads(200);
    expect(perRow).toBe(2 * readsPerRowGeneration(w, 60));
    expect(reads(400) - reads(200)).toBe(200 * perRow);
  });

  it('never approaches O(H*W*r): reads stay within a constant factor of W*H even at the maximum radius', () => {
    const w = 64;
    const h = 64;
    const reads = countSourceReads(opaqueish(w, h, 8), BOX_BLUR_MAX_RADIUS);
    // At most ~3H row generations of ~12W reads; the bound leaves headroom. A per-pixel (2r+1)^2 window would
    // read ~4*W*H*201 here.
    expect(reads).toBeLessThan(64 * w * h);
  });
});
