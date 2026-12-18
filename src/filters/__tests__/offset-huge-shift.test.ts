import { describe, expect, it } from 'vitest';
import { offset, type OffsetImage, type OffsetMode } from '../offset';

const row = (width: number) => ({
  width,
  height: 1,
  data: new Uint8ClampedArray(Array.from({ length: width }, (_, i) => [i * 10 + 1, 0, 0, 255]).flat()),
});

const sourceIndexes = (data: Uint8ClampedArray, width: number): number[] =>
  Array.from({ length: width }, (_, x) => (data[x * 4]! - 1) / 10);

const expectedWrap = (width: number, dx: number): number[] =>
  Array.from({ length: width }, (_, x) =>
    Number((((BigInt(x) - BigInt(dx)) % BigInt(width)) + BigInt(width)) % BigInt(width))
  );

describe('offset wrap with shifts at the safe-integer limit', () => {
  it('wraps a huge negative dx exactly', () => {
    const dx = -Number.MAX_SAFE_INTEGER;
    expect(sourceIndexes(offset(row(3), dx, 0, 'wrap').data, 3)).toEqual(expectedWrap(3, dx));
  });

  it('wraps a huge positive dx exactly', () => {
    const dx = Number.MAX_SAFE_INTEGER;
    expect(sourceIndexes(offset(row(5), dx, 0, 'wrap').data, 5)).toEqual(expectedWrap(5, dx));
  });

  it('keeps the ordinary small shift unchanged', () => {
    expect(sourceIndexes(offset(row(4), 1, 0, 'wrap').data, 4)).toEqual([3, 0, 1, 2]);
  });
});

const MAX = Number.MAX_SAFE_INTEGER;
const MODES: OffsetMode[] = ['wrap', 'repeat', 'transparent'];

/** Every pixel has its own colour, so a wrong source pixel changes the bytes. */
const unique = (width: number, height: number): OffsetImage => ({
  width,
  height,
  data: new Uint8ClampedArray(
    Array.from({ length: width * height }, (_, i) => [i * 9 + 1, 250 - i * 5, i * 3 + 7, 255 - i]).flat()
  ),
});

const redIndexes = (image: OffsetImage): number[] =>
  Array.from(image.data)
    .filter((_, i) => i % 4 === 0)
    .map((v) => (v - 1) / 9);

/** One axis from exact BigInt arithmetic (Euclidean residue); -1 is a transparent pixel. */
const sourceAxis = (v: number, shift: number, size: number, mode: OffsetMode): number => {
  const n = BigInt(size);
  const src = BigInt(v) - BigInt(shift);
  if (src >= 0n && src < n) return Number(src);
  if (mode === 'wrap') return Number(((src % n) + n) % n);
  if (mode === 'repeat') return src < 0n ? 0 : size - 1;
  return -1;
};

const expectedBytes = (image: OffsetImage, dx: number, dy: number, mode: OffsetMode, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = sourceAxis(x, dx, width, mode);
      const sy = sourceAxis(y, dy, height, mode);
      const p = y * width + x;
      const m = mask ? mask[p]! : 255;
      for (let c = 0; c < 4; c++) {
        const shifted = sx < 0 || sy < 0 ? 0 : data[(sy * width + sx) * 4 + c]!;
        out.push(Math.floor((data[p * 4 + c]! * (255 - m) + shifted * m + 127) / 255));
      }
    }
  }
  return out;
};

describe('offset with huge shifts on both axes', () => {
  const sizes: [number, number][] = [
    [1, 1],
    [3, 1],
    [1, 3],
    [4, 1],
    [1, 4],
    [5, 1],
    [1, 5],
    [3, 2],
    [2, 3],
    [4, 3],
  ];
  // MAX - 1 is a multiple of 3 and of 5, MAX - 3 a multiple of 4: whole-axis shifts that must act as 0.
  const shifts = [0, 1, -1, MAX, -MAX, MAX - 1, -(MAX - 1), MAX - 3, -(MAX - 3)];

  it.each(MODES)('matches the exact BigInt oracle in %s mode for every pair of shifts', (mode) => {
    for (const [width, height] of sizes) {
      const image = unique(width, height);
      for (const dx of shifts) {
        for (const dy of shifts) {
          expect(Array.from(offset(image, dx, dy, mode).data), `${width}x${height} ${dx},${dy}`).toEqual(
            expectedBytes(image, dx, dy, mode)
          );
        }
      }
    }
  });

  it('wraps a uniquely coloured 3x1 strip and its 1x3 transpose exactly at the safe-integer limit', () => {
    const strip = unique(3, 1);
    const column = unique(1, 3);
    expect(redIndexes(offset(strip, -MAX, 0, 'wrap'))).toEqual([1, 2, 0]);
    expect(redIndexes(offset(strip, MAX, 0, 'wrap'))).toEqual([2, 0, 1]);
    expect(redIndexes(offset(column, 0, -MAX, 'wrap'))).toEqual([1, 2, 0]);
    expect(redIndexes(offset(column, 0, MAX, 'wrap'))).toEqual([2, 0, 1]);
  });

  it('keeps the repeat and transparent semantics for huge shifts', () => {
    const strip = unique(3, 1);
    const column = unique(1, 3);
    expect(redIndexes(offset(strip, MAX, 0, 'repeat'))).toEqual([0, 0, 0]);
    expect(redIndexes(offset(strip, -MAX, 0, 'repeat'))).toEqual([2, 2, 2]);
    expect(redIndexes(offset(column, 0, MAX, 'repeat'))).toEqual([0, 0, 0]);
    expect(redIndexes(offset(column, 0, -MAX, 'repeat'))).toEqual([2, 2, 2]);
    for (const [dx, dy] of [
      [MAX, 0],
      [-MAX, 0],
      [0, MAX],
      [0, -MAX],
    ] as const) {
      expect(Array.from(offset(strip, dx, dy, 'transparent').data), `${dx},${dy}`).toEqual(new Array(12).fill(0));
    }
  });

  it('blends huge shifts with coverage 0, 128 and 255 and leaves the input unchanged', () => {
    const image = unique(4, 3);
    const before = Array.from(image.data);
    for (const coverage of [0, 128, 255]) {
      const mask = new Uint8Array(12).fill(coverage);
      for (const mode of MODES) {
        for (const [dx, dy] of [
          [MAX, -MAX],
          [-MAX, MAX],
          [-MAX, 0],
          [0, MAX],
        ] as const) {
          expect(Array.from(offset(image, dx, dy, mode, mask).data), `${coverage} ${mode} ${dx},${dy}`).toEqual(
            expectedBytes(image, dx, dy, mode, mask)
          );
        }
      }
    }
    expect(Array.from(offset(image, -MAX, MAX, 'wrap', new Uint8Array(12)).data)).toEqual(before);
    expect(Array.from(image.data)).toEqual(before);
  });

  it('handles a zero axis with huge shifts and still validates the mask', () => {
    for (const [width, height] of [
      [0, 0],
      [0, 3],
      [3, 0],
    ] as const) {
      const empty = { width, height, data: new Uint8ClampedArray(0) };
      for (const mode of MODES) {
        expect(offset(empty, MAX, -MAX, mode).data.length, `${width}x${height} ${mode}`).toBe(0);
        expect(offset(empty, -MAX, MAX, mode, new Uint8Array(0)).data.length).toBe(0);
        expect(() => offset(empty, MAX, -MAX, mode, new Uint8Array(1))).toThrow(RangeError);
      }
    }
  });

  it('accepts shifts of exactly plus and minus MAX_SAFE_INTEGER and refuses anything beyond', () => {
    const strip = unique(3, 1);
    expect(() => offset(strip, MAX, -MAX, 'wrap')).not.toThrow();
    expect(() => offset(strip, -MAX, MAX, 'wrap')).not.toThrow();
    for (const bad of [MAX + 1, -(MAX + 1), 2 ** 60, Number.POSITIVE_INFINITY]) {
      expect(() => offset(strip, bad, 0, 'wrap'), `dx ${bad}`).toThrow(RangeError);
      expect(() => offset(strip, 0, bad, 'wrap'), `dy ${bad}`).toThrow(RangeError);
    }
  });
});
