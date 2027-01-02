import { afterEach, describe, expect, it } from 'vitest';

import { type MinMaxImage, type MinMaxKind, minMaxFilter } from '../min-max.ts';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

/** Distinct colour channels, a mix of opaque, translucent and fully transparent (vivid hidden RGB) pixels. */
const mixedImage = (width: number, height: number, seed: number): MinMaxImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = Math.floor(next() * 256);
    data[i * 4 + 1] = Math.floor(next() * 256);
    data[i * 4 + 2] = Math.floor(next() * 256);
    const roll = next();
    data[i * 4 + 3] = roll < 0.35 ? 0 : roll < 0.6 ? 255 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

/** Literal oracle: gather every clamped window sample and pick directly, then blend with the mask. */
const oracle = (image: MinMaxImage, r: number, kind: MinMaxKind, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const pick = kind === 'minimum' ? Math.min : Math.max;
  const clamp = (v: number, n: number) => Math.min(n - 1, Math.max(0, v));
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const colour: number[][] = [[], [], []];
      const alpha: number[] = [];
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const q = clamp(y + dy, height) * width + clamp(x + dx, width);
          alpha.push(data[q * 4 + 3]);
          if (data[q * 4 + 3] > 0) for (let c = 0; c < 3; c++) colour[c].push(data[q * 4 + c]);
        }
      }
      const m = mask === undefined ? 255 : mask[p];
      for (let c = 0; c < 4; c++) {
        const own = data[p * 4 + c];
        const values = c === 3 ? alpha : colour[c];
        const filtered = values.length === 0 ? own : pick(...values);
        out.push(Math.floor((own * (255 - m) + filtered * m + 127) / 255));
      }
    }
  }
  return out;
};

const constantMask = (n: number, value: number) => new Uint8Array(n).fill(value);
const gradientMask = (n: number) => Uint8Array.from({ length: n }, (_, i) => [0, 128, 255, 77, 200][i % 5]);

describe('minMaxFilter matches the literal oracle byte for byte', () => {
  const sizes: ReadonlyArray<readonly [number, number]> = [
    [1, 1],
    [1, 6],
    [7, 1],
    [2, 2],
    [5, 4],
    [6, 6],
    [9, 13],
  ];
  const radii = [1, 2, 3, 12];

  for (const kind of ['minimum', 'maximum'] as const) {
    for (const [w, h] of sizes) {
      it(`${kind} ${w}x${h}, radii ${radii.join('/')}, no mask and masks 0/128/255/mixed`, () => {
        const image = mixedImage(w, h, w * 131 + h * 17 + (kind === 'minimum' ? 1 : 2));
        const before = Uint8ClampedArray.from(image.data);
        const masks: Array<Uint8Array | undefined> = [
          undefined,
          constantMask(w * h, 0),
          constantMask(w * h, 128),
          constantMask(w * h, 255),
          gradientMask(w * h),
        ];
        for (const r of radii) {
          for (const mask of masks) {
            const maskBefore = mask?.slice();
            const got = minMaxFilter(image, r, kind, mask);
            expect(got.data).not.toBe(image.data);
            expect(Array.from(got.data), `r=${r} mask=${mask === undefined ? 'none' : mask[0]}`).toEqual(
              oracle(image, r, kind, mask)
            );
            expect(mask).toEqual(maskBefore);
          }
        }
        expect(image.data).toEqual(before);
      });
    }
  }

  it('radius far beyond a tiny image (100) stays exact', () => {
    for (const kind of ['minimum', 'maximum'] as const) {
      const image = mixedImage(3, 2, 99);
      const mask = gradientMask(6);
      expect(Array.from(minMaxFilter(image, 100, kind, mask).data)).toEqual(oracle(image, 100, kind, mask));
    }
  });

  it('hidden RGB beside opaque pixels uses the ORIGINAL alpha for the sentinel, with a partial mask', () => {
    // Row: opaque, transparent (vivid hidden colour), opaque, transparent. Mask 128 mixes alpha.
    const data = new Uint8ClampedArray([10, 20, 30, 255, 250, 240, 230, 0, 100, 110, 120, 255, 5, 6, 7, 0]);
    const image = { width: 4, height: 1, data };
    for (const kind of ['minimum', 'maximum'] as const) {
      for (const m of [0, 128, 255]) {
        const mask = constantMask(4, m);
        expect(Array.from(minMaxFilter(image, 1, kind, mask).data)).toEqual(oracle(image, 1, kind, mask));
      }
    }
  });

  it('an opaque neighbour at the extreme value (255 for minimum, 0 for maximum) still beats the transparent own colour', () => {
    const cases = [
      { kind: 'minimum' as const, data: [10, 20, 30, 0, 255, 255, 255, 255], expectedFirst: [255, 255, 255, 0] },
      { kind: 'maximum' as const, data: [200, 210, 220, 0, 0, 0, 0, 255], expectedFirst: [0, 0, 0, 255] },
    ];
    for (const { kind, data, expectedFirst } of cases) {
      const image = { width: 2, height: 1, data: new Uint8ClampedArray(data) };
      const got = minMaxFilter(image, 1, kind);
      expect(Array.from(got.data.slice(0, 4))).toEqual(expectedFirst);
      expect(Array.from(got.data)).toEqual(oracle(image, 1, kind));
    }
  });

  it('a fully transparent image keeps every colour at any mask', () => {
    const image = { width: 3, height: 3, data: new Uint8ClampedArray(36).map((_, i) => (i % 4 === 3 ? 0 : i * 7)) };
    for (const kind of ['minimum', 'maximum'] as const) {
      expect(Array.from(minMaxFilter(image, 2, kind).data)).toEqual(oracle(image, 2, kind));
    }
  });

  it('empty frames return an empty result', () => {
    for (const [w, h] of [
      [0, 0],
      [0, 5],
      [5, 0],
    ] as const) {
      const got = minMaxFilter({ width: w, height: h, data: new Uint8ClampedArray(0) }, 1, 'minimum');
      expect(got.data.length).toBe(0);
    }
  });
});

describe('minMaxFilter scratch contract (PEWORK-377)', () => {
  const names = [
    'Int8Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'Int16Array',
    'Uint16Array',
    'Int32Array',
    'Uint32Array',
    'Float32Array',
    'Float64Array',
  ] as const;
  const originals = new Map<string, unknown>();
  const g = globalThis as unknown as Record<string, unknown>;

  afterEach(() => {
    for (const [name, ctor] of originals) g[name] = ctor;
    originals.clear();
  });

  /** Run `fn` while recording the element count of every typed array constructed (by constructor name). */
  const recordAllocations = (fn: () => void): Array<{ type: string; length: number }> => {
    const log: Array<{ type: string; length: number }> = [];
    for (const name of names) {
      const Original = g[name] as new (...args: unknown[]) => { length: number };
      originals.set(name, Original);
      g[name] = class extends Original {
        constructor(...args: unknown[]) {
          super(...args);
          log.push({ type: name, length: this.length });
        }
      };
    }
    try {
      fn();
    } finally {
      for (const [name, ctor] of originals) g[name] = ctor;
      originals.clear();
    }
    return log;
  };

  // 7 x 5: N = 35, so the 4N intermediate would be 140 elements; sliding scratch is 9 / 7 / 11 / 15 elements, never 35 or 140.
  const width = 7;
  const height = 5;
  const n = width * height;

  for (const kind of ['minimum', 'maximum'] as const) {
    for (const withMask of [false, true]) {
      for (const radius of [1, 2]) {
        it(`${kind} r=${radius} ${withMask ? 'with' : 'without'} mask allocates no full-frame 4N intermediate`, () => {
          const image = mixedImage(width, height, 7);
          const mask = withMask ? gradientMask(n) : undefined;
          let result!: MinMaxImage;
          const log = recordAllocations(() => {
            result = minMaxFilter(image, radius, kind, mask);
          });
          expect(Array.from(result.data)).toEqual(oracle(image, radius, kind, mask));

          const int16 = log.filter((a) => a.type === 'Int16Array').map((a) => a.length);
          expect(int16).not.toContain(4 * n);

          // Exactly one 4N allocation of any type: the output itself.
          const big = log.filter((a) => a.length >= 4 * n);
          expect(big).toEqual([{ type: 'Uint8ClampedArray', length: 4 * n }]);

          // Exact Int16 payload: one N plane plus ext/prefix/suffix for the
          // two passes of each of the four channels.
          const rowPad = width + 2 * radius;
          const colPad = height + 2 * radius;
          const expected = [n];
          for (let c = 0; c < 4; c++) expected.push(rowPad, rowPad, rowPad, colPad, colPad, colPad);
          expect([...int16].sort((a, b) => a - b)).toEqual(expected.sort((a, b) => a - b));
          expect(int16.reduce((s, v) => s + v, 0)).toBe(n + 12 * rowPad + 12 * colPad);
        });
      }
    }
  }
});
