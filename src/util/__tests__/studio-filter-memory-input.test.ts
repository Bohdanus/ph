import { describe, expect, it } from 'vitest';

import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  STUDIO_FILTER_MAX_TILE_SIZE,
  SURFACE_BLUR_MAX_RADIUS,
  dustAndScratches,
  medianFilter,
  studioFilterWorkingSetBytes,
  surfaceBlur,
  type StudioFilterKind,
  type StudioFilterMemory,
  type StudioFilterMemoryInput,
} from '../studio-filters.ts';

/**
 * PEWORK-362: `studioFilterWorkingSetBytes` is the documented memory model of the three Studio filters. It used to do
 * unchecked arithmetic on whatever it was given: a negative width gave a negative charge, NaN gave NaN, a product past
 * 2^53 was silently imprecise, and a kind it did not know fell into the median branch. It now accepts exactly the
 * domain the filters themselves accept (kind, radius per kind, tile size), plus non-negative SAFE integer dimensions,
 * does every multiplication and sum in checked arithmetic, and throws RangeError otherwise. A valid input's figures are
 * unchanged, which the verbatim legacy copy below proves.
 */

const KINDS: readonly StudioFilterKind[] = ['median', 'surface-blur', 'dust-and-scratches'];
const MAX_RADIUS: Record<StudioFilterKind, number> = {
  median: MEDIAN_MAX_RADIUS,
  'surface-blur': SURFACE_BLUR_MAX_RADIUS,
  'dust-and-scratches': DUST_AND_SCRATCHES_MAX_RADIUS,
};

/** The estimator exactly as it was before this ticket, for the differential test. */
const legacyWorkingSetBytes = (kind: StudioFilterKind, input: StudioFilterMemoryInput): StudioFilterMemory => {
  const { width, height, radius, tileSize } = input;
  const imageBytes = 4 * width * height;
  let scratch = 0;
  if (kind === 'surface-blur') {
    scratch += (2 * radius + 1) ** 2 * 16 + 256 * 8;
  } else {
    scratch += 4 * 256 * 4 + (2 * radius + 1) * 4;
  }
  if (tileSize !== undefined) {
    const padW = Math.min(tileSize, width) + 2 * radius;
    const padH = Math.min(tileSize, height) + 2 * radius;
    scratch += 2 * 4 * padW * padH;
  }
  return {
    inputBytes: imageBytes,
    outputBytes: imageBytes,
    scratchBytes: scratch,
    totalBytes: 2 * imageBytes + scratch,
  };
};

const estimate = (kind: unknown, input: unknown): StudioFilterMemory =>
  studioFilterWorkingSetBytes(kind as StudioFilterKind, input as StudioFilterMemoryInput);

const VALID = { width: 10, height: 10, radius: 2 };

describe('studioFilterWorkingSetBytes: valid input is unchanged', () => {
  it('equals the previous implementation on a grid of valid inputs, kinds, boundary radii and tile sizes', () => {
    const sizes = [0, 1, 2, 3, 100, 255, 256, 257, 1000, 8192, 2 ** 20];
    const tiles = [undefined, 1, 2, 16, 255, 256, 257, STUDIO_FILTER_MAX_TILE_SIZE];
    let compared = 0;
    for (const kind of KINDS) {
      const max = MAX_RADIUS[kind];
      for (const radius of [0, 1, 2, max - 1, max]) {
        for (const width of sizes) {
          for (const height of sizes) {
            for (const tileSize of tiles) {
              const input = tileSize === undefined ? { width, height, radius } : { width, height, radius, tileSize };
              expect(studioFilterWorkingSetBytes(kind, input), `${kind} ${JSON.stringify(input)}`).toEqual(
                legacyWorkingSetBytes(kind, input)
              );
              compared++;
            }
          }
        }
      }
    }
    expect(compared).toBe(3 * 5 * 11 * 11 * 8);
  });

  it('small hand-calculated figures at the supported boundary radii of all three kinds, tile absent and present', () => {
    // Median / dust: 4 histograms x 256 x 4 B = 4096, plus (2r+1) x 4 B for the row table. Surface blur: (2r+1)^2 x 16 + 256 x 8.
    expect(estimate('median', { width: 1, height: 1, radius: 0 })).toEqual({
      inputBytes: 4,
      outputBytes: 4,
      scratchBytes: 4100,
      totalBytes: 4108,
    });
    expect(estimate('median', { width: 10, height: 10, radius: MEDIAN_MAX_RADIUS })).toEqual({
      inputBytes: 400,
      outputBytes: 400,
      scratchBytes: 4096 + 201 * 4,
      totalBytes: 800 + 4900,
    });
    expect(estimate('surface-blur', { width: 3, height: 2, radius: 0 })).toEqual({
      inputBytes: 24,
      outputBytes: 24,
      scratchBytes: 2064,
      totalBytes: 2112,
    });
    expect(estimate('surface-blur', { width: 10, height: 10, radius: SURFACE_BLUR_MAX_RADIUS })).toEqual({
      inputBytes: 400,
      outputBytes: 400,
      scratchBytes: 129 * 129 * 16 + 2048,
      totalBytes: 800 + 268304,
    });
    expect(estimate('dust-and-scratches', { width: 1, height: 1, radius: DUST_AND_SCRATCHES_MAX_RADIUS })).toEqual({
      inputBytes: 4,
      outputBytes: 4,
      scratchBytes: 4096 + 33 * 4,
      totalBytes: 8 + 4228,
    });
    expect(estimate('dust-and-scratches', { width: 5, height: 5, radius: 0 }).totalBytes).toBe(200 + 4100);
    // Tiled: plus two apron buffers of 4 x (min(tile, side) + 2r) per axis.
    expect(estimate('median', { width: 100, height: 50, radius: 0, tileSize: STUDIO_FILTER_MAX_TILE_SIZE })).toEqual({
      inputBytes: 20000,
      outputBytes: 20000,
      scratchBytes: 4100 + 8 * 100 * 50,
      totalBytes: 40000 + 44100,
    });
    expect(estimate('median', { width: 10, height: 10, radius: 2, tileSize: 1 })).toEqual({
      inputBytes: 400,
      outputBytes: 400,
      scratchBytes: 4096 + 5 * 4 + 8 * 5 * 5,
      totalBytes: 800 + 4316,
    });
    expect(estimate('surface-blur', { width: 6, height: 3, radius: 1, tileSize: 4 })).toEqual({
      inputBytes: 72,
      outputBytes: 72,
      scratchBytes: 9 * 16 + 2048 + 8 * 6 * 5,
      totalBytes: 144 + 2432,
    });
    expect(estimate('dust-and-scratches', { width: 100, height: 1, radius: 2, tileSize: 8 }).totalBytes).toBe(
      800 + 4596
    );
  });

  it('keeps the zero-area contract: no pixel bytes, the fixed scratch still charged, an apron of the empty axis only', () => {
    expect(estimate('median', { width: 0, height: 5, radius: 0 })).toEqual({
      inputBytes: 0,
      outputBytes: 0,
      scratchBytes: 4100,
      totalBytes: 4100,
    });
    expect(estimate('median', { width: 5, height: 0, radius: 0 })).toEqual({
      inputBytes: 0,
      outputBytes: 0,
      scratchBytes: 4100,
      totalBytes: 4100,
    });
    expect(estimate('median', { width: 0, height: 0, radius: 0, tileSize: 1 }).totalBytes).toBe(4100);
    // padW = min(16, 0) + 4 = 4, padH = min(16, 5) + 4 = 9: 8 x 4 x 9 = 288.
    expect(estimate('median', { width: 0, height: 5, radius: 2, tileSize: 16 })).toEqual({
      inputBytes: 0,
      outputBytes: 0,
      scratchBytes: 4096 + 20 + 288,
      totalBytes: 4404,
    });
  });

  it('negative zero is a zero axis and reports +0 bytes, not -0', () => {
    const result = estimate('median', { width: -0, height: 7, radius: 0 });
    expect(Object.is(result.inputBytes, 0)).toBe(true);
    expect(Object.is(result.outputBytes, 0)).toBe(true);
    expect(result.totalBytes).toBe(4100);
    expect(Object.is(estimate('surface-blur', { width: 7, height: -0, radius: 0 }).inputBytes, 0)).toBe(true);
  });

  it('tileSize undefined is the same as no tileSize', () => {
    for (const kind of KINDS) {
      expect(estimate(kind, { ...VALID, tileSize: undefined })).toEqual(estimate(kind, VALID));
    }
  });
});

describe('studioFilterWorkingSetBytes: invalid input throws instead of returning a usable charge', () => {
  it('rejects a kind it does not know, including names that exist on every object, instead of using the median branch', () => {
    for (const kind of [
      'bogus',
      '',
      'Median',
      'surface_blur',
      'dust',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
      undefined,
      null,
      42,
      {},
      [],
      true,
    ]) {
      expect(() => estimate(kind, VALID), String(kind)).toThrow(RangeError);
    }
  });

  it('rejects an input that is not an object', () => {
    for (const input of [undefined, null, 5, 'abc', true]) {
      expect(() => estimate('median', input), String(input)).toThrow(RangeError);
    }
  });

  it.each(['width', 'height'] as const)(
    'rejects a %s that is negative, fractional, non-finite, unsafe or not a number',
    (axis) => {
      const bad = [
        -1,
        -100,
        -0.5,
        0.5,
        1.5,
        Number.NaN,
        Infinity,
        -Infinity,
        2 ** 53,
        Number.MAX_SAFE_INTEGER + 2,
        Number.MAX_VALUE,
        '100',
        null,
        undefined,
        true,
        5n,
        [],
        {},
      ];
      for (const kind of KINDS) {
        for (const value of bad) {
          expect(() => estimate(kind, { ...VALID, [axis]: value }), `${kind} ${axis}=${String(value)}`).toThrow(
            RangeError
          );
        }
      }
    }
  );

  it('an invalid axis is refused even when the other axis is zero, where the product alone would hide it', () => {
    for (const kind of KINDS) {
      for (const bad of [-1, 0.5, Number.NaN, Infinity, 2 ** 53, 2 ** 53 - 1 + 2, '5', null]) {
        expect(
          () => estimate(kind, { width: bad, height: 0, radius: 0 }),
          `${kind} width=${String(bad)}, height 0`
        ).toThrow(RangeError);
        expect(
          () => estimate(kind, { width: 0, height: bad, radius: 0 }),
          `${kind} width 0, height=${String(bad)}`
        ).toThrow(RangeError);
      }
    }
    // Both axes valid safe integers and one of them zero is the zero-area contract, however large the other axis is.
    expect(estimate('median', { width: 2 ** 53 - 1, height: 0, radius: 0 })).toEqual({
      inputBytes: 0,
      outputBytes: 0,
      scratchBytes: 4100,
      totalBytes: 4100,
    });
    expect(estimate('median', { width: 0, height: 2 ** 53 - 1, radius: 0 }).totalBytes).toBe(4100);
  });

  it('the example on the card: width -100 with radius 0 no longer yields a negative charge, and NaN no longer a NaN total', () => {
    expect(() => estimate('median', { width: -100, height: 100, radius: 0 })).toThrow(RangeError);
    expect(() => estimate('median', { width: Number.NaN, height: 100, radius: 0 })).toThrow(RangeError);
    expect(legacyWorkingSetBytes('median', { width: -100, height: 100, radius: 0 }).inputBytes).toBe(-40000); // what it used to say
    expect(legacyWorkingSetBytes('median', { width: Number.NaN, height: 100, radius: 0 }).totalBytes).toBeNaN();
  });

  it.each(KINDS)('rejects a %s radius outside 0..its cap, fractional, non-finite or not a number', (kind) => {
    const max = MAX_RADIUS[kind];
    for (const radius of [
      -1,
      max + 1,
      max + 100,
      0.5,
      1.5,
      Number.NaN,
      Infinity,
      -Infinity,
      '2',
      null,
      undefined,
      true,
      2n,
    ]) {
      expect(() => estimate(kind, { ...VALID, radius }), `${kind} radius=${String(radius)}`).toThrow(RangeError);
    }
    for (const radius of [0, 1, max - 1, max]) {
      expect(() => estimate(kind, { ...VALID, radius }), `${kind} radius=${radius}`).not.toThrow();
    }
  });

  it('each kind has its OWN radius cap: a radius valid for the median is refused for surface blur and for dust and scratches', () => {
    expect(() => estimate('median', { ...VALID, radius: 65 })).not.toThrow();
    expect(() => estimate('surface-blur', { ...VALID, radius: 65 })).toThrow(RangeError);
    expect(() => estimate('dust-and-scratches', { ...VALID, radius: 17 })).toThrow(RangeError);
    expect(() => estimate('surface-blur', { ...VALID, radius: 64 })).not.toThrow();
    expect(() => estimate('dust-and-scratches', { ...VALID, radius: 16 })).not.toThrow();
  });

  it('rejects a tileSize outside 1..the maximum, fractional, non-finite or not a number', () => {
    for (const kind of KINDS) {
      for (const tileSize of [
        0,
        -1,
        -16,
        STUDIO_FILTER_MAX_TILE_SIZE + 1,
        0.5,
        16.5,
        Number.NaN,
        Infinity,
        -Infinity,
        '16',
        null,
        true,
        16n,
      ]) {
        expect(() => estimate(kind, { ...VALID, tileSize }), `${kind} tileSize=${String(tileSize)}`).toThrow(
          RangeError
        );
      }
      for (const tileSize of [1, 2, 16, STUDIO_FILTER_MAX_TILE_SIZE]) {
        expect(() => estimate(kind, { ...VALID, tileSize }), `${kind} tileSize=${tileSize}`).not.toThrow();
      }
    }
  });
});

describe('studioFilterWorkingSetBytes: checked arithmetic', () => {
  it('refuses a product that is no longer exact: finite, but past 2^53', () => {
    // 94906267^2 = 9007199515875289 > 2^53: the old code returned an imprecise (and unsafe) byte count for it.
    const side = 94906267;
    expect(
      Number.isSafeInteger(legacyWorkingSetBytes('median', { width: side, height: side, radius: 0 }).inputBytes)
    ).toBe(false);
    expect(() => estimate('median', { width: side, height: side, radius: 0 })).toThrow(
      /image bytes is not a safe integer/
    );
    expect(() => estimate('median', { width: 2 ** 50, height: 2 ** 50, radius: 0 })).toThrow(RangeError);
    expect(() => estimate('median', { width: 2 ** 53 - 1, height: 2 ** 53 - 1, radius: 0 })).toThrow(RangeError);
  });

  it('refuses when width x height is a safe integer but the bytes (4x) are not', () => {
    expect(() => estimate('median', { width: 2 ** 51, height: 2, radius: 0 })).toThrow(
      /image bytes is not a safe integer/
    ); // 2^52 pixels, 2^54 bytes
    expect(() => estimate('median', { width: 2 ** 26, height: 2 ** 26, radius: 0 })).toThrow(RangeError);
    expect(() => estimate('median', { width: 2 ** 53 - 1, height: 1, radius: 0 })).toThrow(RangeError);
  });

  it('is exact up to the last safe total and refuses the next: the doubled image plus scratch is checked too', () => {
    // median, radius 0, height 1: total = 8 x width + 4100. The largest width whose total is a safe integer:
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    const widthMax = (maxSafe - 4100n) / 8n;
    const atEdge = estimate('median', { width: Number(widthMax), height: 1, radius: 0 });
    expect(BigInt(atEdge.totalBytes)).toBe(8n * widthMax + 4100n);
    expect(BigInt(atEdge.inputBytes)).toBe(4n * widthMax);
    expect(atEdge.totalBytes <= Number.MAX_SAFE_INTEGER).toBe(true);
    expect(Number.isSafeInteger(atEdge.totalBytes)).toBe(true);
    // One more pixel: the image bytes are still a safe integer, the total is not.
    expect(Number.isSafeInteger(4 * (Number(widthMax) + 1))).toBe(true);
    // ... so it is the TOTAL that is reported, not the image bytes.
    expect(() => estimate('median', { width: Number(widthMax) + 1, height: 1, radius: 0 })).toThrow(
      /total bytes is not a safe integer/
    );
    // Doubling alone: 2^50 pixels is 2^52 bytes (safe), and twice that is 2^53 (not).
    expect(() => estimate('median', { width: 2 ** 50, height: 1, radius: 0 })).toThrow(RangeError);
    expect(() => estimate('median', { width: 2 ** 50 - 1000, height: 1, radius: 0 })).not.toThrow(); // 8 x (2^50 - 1000) + 4100 < 2^53
  });

  it('large valid figures are exact: compared with BigInt arithmetic on the formula', () => {
    const exact = (kind: StudioFilterKind, w: number, h: number, r: number, tile?: number) => {
      const image = 4n * BigInt(w) * BigInt(h);
      const side = BigInt(2 * r + 1);
      let scratch = kind === 'surface-blur' ? side * side * 16n + 256n * 8n : 4n * 256n * 4n + side * 4n;
      if (tile !== undefined) {
        const padW = BigInt(Math.min(tile, w)) + BigInt(2 * r);
        const padH = BigInt(Math.min(tile, h)) + BigInt(2 * r);
        scratch += 8n * padW * padH;
      }
      return { image, scratch, total: 2n * image + scratch };
    };
    for (const kind of KINDS) {
      for (const [w, h, r, tile] of [
        [2 ** 24, 2 ** 24, 3, undefined],
        [2 ** 24, 2 ** 24, MAX_RADIUS[kind], STUDIO_FILTER_MAX_TILE_SIZE],
        [123456789, 987, 5, 4096],
        [2 ** 29, 2 ** 20, 1, 256],
      ] as const) {
        const want = exact(kind, w, h, r, tile);
        const got = estimate(
          kind,
          tile === undefined ? { width: w, height: h, radius: r } : { width: w, height: h, radius: r, tileSize: tile }
        );
        expect(BigInt(got.inputBytes), `${kind} ${w}x${h}`).toBe(want.image);
        expect(BigInt(got.outputBytes)).toBe(want.image);
        expect(BigInt(got.scratchBytes)).toBe(want.scratch);
        expect(BigInt(got.totalBytes)).toBe(want.total);
      }
    }
  });
});

describe('studioFilterWorkingSetBytes: the same domain as the filters themselves', () => {
  const accepts = (run: () => unknown): boolean => {
    try {
      run();
      return true;
    } catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  };
  const pixel = (width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(Math.max(0, width * height * 4)),
  });
  const runFilter = (kind: StudioFilterKind, image: ReturnType<typeof pixel>, radius: unknown, tileSize: unknown) => {
    const options = { radius, tileSize, threshold: 30 } as never;
    if (kind === 'median') return medianFilter(image, options);
    if (kind === 'surface-blur') return surfaceBlur(image, options);
    return dustAndScratches(image, options);
  };

  it('accepts and refuses the same radius as the real filter, for every kind, at both sides of its cap', () => {
    for (const kind of KINDS) {
      const max = MAX_RADIUS[kind];
      for (const radius of [0, 1, max - 1, max, max + 1, -1, 0.5, Number.NaN, Infinity, '2', null, undefined]) {
        const estimator = accepts(() => estimate(kind, { width: 1, height: 1, radius }));
        const real = accepts(() => runFilter(kind, pixel(1, 1), radius, undefined));
        expect(estimator, `${kind} radius=${String(radius)}`).toBe(real);
      }
    }
  });

  it('accepts and refuses the same tileSize as the real filter', () => {
    for (const kind of KINDS) {
      for (const tileSize of [
        undefined,
        1,
        2,
        STUDIO_FILTER_MAX_TILE_SIZE - 1,
        STUDIO_FILTER_MAX_TILE_SIZE,
        STUDIO_FILTER_MAX_TILE_SIZE + 1,
        0,
        -1,
        0.5,
        Number.NaN,
        Infinity,
        null,
        '16',
        true,
      ]) {
        const estimator = accepts(() => estimate(kind, { width: 1, height: 1, radius: 1, tileSize }));
        const real = accepts(() => runFilter(kind, pixel(1, 1), 1, tileSize));
        expect(estimator, `${kind} tileSize=${String(tileSize)}`).toBe(real);
      }
    }
  });

  it('accepts and refuses the same dimensions as the real filter, apart from sizes too large to allocate at all', () => {
    for (const kind of KINDS) {
      for (const [width, height] of [
        [0, 0],
        [0, 5],
        [5, 0],
        [1, 1],
        [3, 2],
        [-1, 1],
        [1, -1],
        [0.5, 2],
        [2, 0.5],
        [Number.NaN, 1],
        [1, Number.NaN],
        [Infinity, 1],
      ] as const) {
        const estimator = accepts(() => estimate(kind, { width, height, radius: 1 }));
        // The real filter checks the dimensions against `data.length`; a negative or fractional one fails before that.
        const real = accepts(() =>
          runFilter(
            kind,
            {
              width,
              height,
              data: new Uint8ClampedArray(
                Number.isInteger(width) && Number.isInteger(height) && width >= 0 && height >= 0
                  ? width * height * 4
                  : 0
              ),
            },
            1,
            undefined
          )
        );
        expect(estimator, `${kind} ${width}x${height}`).toBe(real);
      }
    }
  });
});

describe('studioFilterWorkingSetBytes: against what the filters actually allocate', () => {
  const TYPED = [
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

  /** The bytes of every typed array a call constructs (by length or by copy), cumulative, not the peak. */
  const allocatedBytes = (run: () => void): number => {
    const scope = globalThis as unknown as Record<string, unknown>;
    const originals = new Map<string, unknown>();
    let bytes = 0;
    for (const name of TYPED) {
      const Original = scope[name] as new (...args: unknown[]) => ArrayBufferView;
      originals.set(name, Original);
      scope[name] = class extends Original {
        constructor(...args: unknown[]) {
          super(...args);
          if (!(args[0] instanceof ArrayBuffer)) bytes += this.byteLength;
        }
      };
    }
    try {
      run();
    } finally {
      for (const [name, original] of originals) scope[name] = original;
    }
    return bytes;
  };

  const image = (width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4).map((_, i) => (i * 37) % 256),
  });
  const call =
    (kind: StudioFilterKind, source: ReturnType<typeof image>, radius: number, tileSize: number | undefined) => () => {
      if (kind === 'median') medianFilter(source, { radius, tileSize });
      else if (kind === 'surface-blur') surfaceBlur(source, { radius, threshold: 30, tileSize });
      else dustAndScratches(source, { radius, threshold: 30, tileSize });
    };

  it('an untiled call allocates exactly the output plus the estimated scratch, byte for byte, for every kind and the cap radius', () => {
    for (const kind of KINDS) {
      for (const radius of [1, 3, MAX_RADIUS[kind]]) {
        for (const [width, height] of [
          [20, 12],
          [9, 31],
        ] as const) {
          const source = image(width, height);
          const est = studioFilterWorkingSetBytes(kind, { width, height, radius });
          expect(allocatedBytes(call(kind, source, radius, undefined)), `${kind} r${radius} ${width}x${height}`).toBe(
            est.outputBytes + est.scratchBytes
          );
        }
      }
    }
  });

  it('a tile at least as big as the image is one pass: the same exact match, apron included', () => {
    for (const kind of KINDS) {
      for (const radius of [1, 3]) {
        const source = image(20, 12);
        const est = studioFilterWorkingSetBytes(kind, { width: 20, height: 12, radius, tileSize: 64 });
        expect(allocatedBytes(call(kind, source, radius, 64))).toBe(est.outputBytes + est.scratchBytes);
      }
    }
  });

  it('a smaller tile re-allocates the kernel scratch per tile and keeps the apron: peak = one kernel + the apron, as modelled', () => {
    // The estimate is the PEAK working set: one tile's kernel scratch (dropped after the tile) plus the two apron buffers.
    // Cumulative allocation = output + apron + (number of tiles) x kernel scratch, with the tile count counted here
    // independently of the estimator.
    for (const kind of KINDS) {
      for (const radius of [1, 3]) {
        for (const tileSize of [5, 7, 12]) {
          for (const [width, height] of [
            [20, 12],
            [9, 31],
          ] as const) {
            const source = image(width, height);
            const untiled = studioFilterWorkingSetBytes(kind, { width, height, radius });
            const tiled = studioFilterWorkingSetBytes(kind, { width, height, radius, tileSize });
            const apron = tiled.scratchBytes - untiled.scratchBytes;
            const tiles = Math.ceil(width / tileSize) * Math.ceil(height / tileSize);
            expect(
              allocatedBytes(call(kind, source, radius, tileSize)),
              `${kind} r${radius} tile${tileSize} ${width}x${height}`
            ).toBe(untiled.outputBytes + apron + tiles * untiled.scratchBytes);
          }
        }
      }
    }
  });

  it('radius 0 is the identity copy: it allocates no scratch, so the estimate is a safe upper bound', () => {
    for (const kind of KINDS) {
      const source = image(20, 12);
      const est = studioFilterWorkingSetBytes(kind, { width: 20, height: 12, radius: 0 });
      const actual = allocatedBytes(call(kind, source, 0, undefined));
      expect(actual).toBeLessThanOrEqual(est.outputBytes + est.scratchBytes);
      expect(actual).toBeGreaterThanOrEqual(est.outputBytes);
    }
  });
});
