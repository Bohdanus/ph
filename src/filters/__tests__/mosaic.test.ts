import { describe, expect, it } from 'vitest';
import { MOSAIC_MIN_CELL } from '../mosaic.ts';
import { MOSAIC_MAX_CELL, mosaic, type MosaicImage } from '../mosaic.ts';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number): MosaicImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = Math.floor(next() * 256);
    data[i * 4 + 1] = Math.floor(next() * 256);
    data[i * 4 + 2] = Math.floor(next() * 256);
    data[i * 4 + 3] = next() < 0.2 ? 0 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

/** Brute force from the card: for each pixel, find its cell and average that cell directly. */
const oracle = (image: MosaicImage, cell: number, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const x0 = x - (x % cell);
      const y0 = y - (y % cell);
      let n = 0;
      let sa = 0;
      const sc = [0, 0, 0];
      for (let yy = y0; yy < Math.min(height, y0 + cell); yy++) {
        for (let xx = x0; xx < Math.min(width, x0 + cell); xx++) {
          const i = (yy * width + xx) * 4;
          n++;
          sa += data[i + 3];
          for (let c = 0; c < 3; c++) sc[c] += data[i + c] * data[i + 3];
        }
      }
      const o = (y * width + x) * 4;
      const filtered = [
        ...sc.map((s, c) => (sa === 0 ? data[o + c] : Math.floor((s + Math.floor(sa / 2)) / sa))),
        Math.floor((sa + Math.floor(n / 2)) / n),
      ];
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 4; c++) out.push(Math.floor((data[o + c] * (255 - m) + filtered[c] * m + 127) / 255));
    }
  }
  return out;
};

/** Exact formula from the docstring: SA=sum(alpha), n=pixels, alpha=floor((SA+floor(n/2))/n), colour=floor((SC+floor(SA/2))/SA) or src when SA=0. */
const exactFormula = (data: Uint8ClampedArray, width: number, height: number, cell: number): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(data.length);
  for (let cy = 0; cy < height; cy += cell) {
    const yEnd = Math.min(height, cy + cell);
    for (let cx = 0; cx < width; cx += cell) {
      const xEnd = Math.min(width, cx + cell);
      const n = (yEnd - cy) * (xEnd - cx);
      let sa = 0;
      let sr = 0,
        sg = 0,
        sb = 0;
      for (let y = cy; y < yEnd; y++) {
        for (let x = cx; x < xEnd; x++) {
          const i = (y * width + x) * 4;
          const a = data[i + 3];
          sa += a;
          sr += data[i] * a;
          sg += data[i + 1] * a;
          sb += data[i + 2] * a;
        }
      }
      const alpha = Math.floor((sa + Math.floor(n / 2)) / n);
      const half = Math.floor(sa / 2);
      const avg = [
        sa === 0 ? 0 : Math.floor((sr + half) / sa),
        sa === 0 ? 0 : Math.floor((sg + half) / sa),
        sa === 0 ? 0 : Math.floor((sb + half) / sa),
        alpha,
      ];
      for (let y = cy; y < yEnd; y++) {
        for (let x = cx; x < xEnd; x++) {
          const p = y * width + x;
          const o = p * 4;
          for (let c = 0; c < 4; c++) {
            const filtered = c < 3 && sa === 0 ? data[o + c] : avg[c];
            out[o + c] = filtered;
          }
        }
      }
    }
  }
  return out;
};

describe('mosaic', () => {
  it.each([
    [10, 7, 3], // partial cells on both edges
    [8, 8, 4], // exact grid
    [5, 9, 2],
    [3, 2, 7], // one partial cell holding the whole image
    [1, 1, 2],
    [17, 1, 5],
  ])('matches the brute-force oracle on a random %ix%i image, cell %i', (w, h, cell) => {
    for (const seed of [3, 8, 77]) {
      const image = randomImage(w, h, seed + cell);
      expect(Array.from(mosaic(image, cell).data)).toEqual(oracle(image, cell));
    }
  });

  it('matches the oracle with a fully random coverage mask, and mask 0 is a bit-exact copy', () => {
    const image = randomImage(40, 30, 2025);
    const next = rng(13);
    const mask = new Uint8Array(1200).map(() => Math.floor(next() * 256));
    expect(Array.from(mosaic(image, 6, mask).data)).toEqual(oracle(image, 6, mask));
    expect(Array.from(mosaic(image, 6, new Uint8Array(1200)).data)).toEqual(Array.from(image.data));
  });

  it('leaves a constant image unchanged', () => {
    const data = new Uint8ClampedArray(9 * 7 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([12, 200, 99, 140], i);
    for (const cell of [2, 4, MOSAIC_MAX_CELL]) {
      expect(Array.from(mosaic({ width: 9, height: 7, data }, cell).data)).toEqual(Array.from(data));
    }
  });

  it('fills each cell with one value, starting the grid at the top-left', () => {
    const image = randomImage(7, 5, 4);
    const out = mosaic(image, 3).data;
    const px = (x: number, y: number) => Array.from(out.slice((y * 7 + x) * 4, (y * 7 + x) * 4 + 4));
    expect(px(0, 0)).toEqual(px(2, 2));
    expect(px(6, 4)).toEqual(px(6, 3)); // the 1x2 corner cell
  });

  it('keeps each pixel colour in an all-transparent cell, and weights colour by alpha', () => {
    const data = new Uint8ClampedArray([10, 20, 30, 0, 40, 50, 60, 0, 255, 0, 0, 255, 0, 255, 0, 0]);
    expect(Array.from(mosaic({ width: 4, height: 1, data }, 2).data)).toEqual([
      10, 20, 30, 0, 40, 50, 60, 0, 255, 0, 0, 128, 255, 0, 0, 128,
    ]);
  });

  it('does not mutate its input', () => {
    const image = randomImage(5, 5, 9);
    const copy = Array.from(image.data);
    mosaic(image, 2, new Uint8Array(25).fill(100));
    expect(Array.from(image.data)).toEqual(copy);
  });

  it.each([1, 0, 2.5, MOSAIC_MAX_CELL + 1, Number.NaN])('throws RangeError for cell size %s', (cell) => {
    expect(() => mosaic(randomImage(2, 2, 1), cell)).toThrow(RangeError);
  });

  it('throws RangeError for a bad buffer or mask length', () => {
    expect(() => mosaic({ width: 2, height: 2, data: new Uint8ClampedArray(12) }, 2)).toThrow(RangeError);
    expect(() => mosaic(randomImage(2, 2, 1), 2, new Uint8Array(5))).toThrow(RangeError);
  });

  it('accepts MOSAIC_MIN_CELL (2) and rejects 1', () => {
    const img = randomImage(4, 4, 1);
    expect(() => mosaic(img, MOSAIC_MIN_CELL)).not.toThrow();
    expect(() => mosaic(img, 1)).toThrow(RangeError);
  });

  it('returns a fresh zero-length buffer for zero width or height', () => {
    const w0 = mosaic({ width: 0, height: 5, data: new Uint8ClampedArray(0) }, 2);
    expect(w0.width).toBe(0);
    expect(w0.height).toBe(5);
    expect(w0.data.length).toBe(0);
    expect(w0.data).not.toBe(new Uint8ClampedArray(0));

    const h0 = mosaic({ width: 5, height: 0, data: new Uint8ClampedArray(0) }, 2);
    expect(h0.width).toBe(5);
    expect(h0.height).toBe(0);
    expect(h0.data.length).toBe(0);
    expect(h0.data).not.toBe(new Uint8ClampedArray(0));

    const both0 = mosaic({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, 2);
    expect(both0.width).toBe(0);
    expect(both0.height).toBe(0);
    expect(both0.data.length).toBe(0);
  });

  it('throws RangeError for non-integer or negative width/height', () => {
    expect(() => mosaic({ width: 1.5, height: 2, data: new Uint8ClampedArray(12) }, 2)).toThrow(RangeError);
    expect(() => mosaic({ width: 2, height: -1, data: new Uint8ClampedArray(0) }, 2)).toThrow(RangeError);
    expect(() => mosaic({ width: -3, height: 2, data: new Uint8ClampedArray(0) }, 2)).toThrow(RangeError);
    expect(() => mosaic({ width: Number.NaN, height: 2, data: new Uint8ClampedArray(0) }, 2)).toThrow(RangeError);
  });

  it('throws RangeError for non-byte-array mask types', () => {
    const img = randomImage(2, 2, 1);
    expect(() => mosaic(img, 2, [] as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => mosaic(img, 2, new Float32Array(4) as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => mosaic(img, 2, new Int32Array(4) as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => mosaic(img, 2, new ArrayBuffer(4) as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => mosaic(img, 2, { length: 4, 0: 0, 1: 0, 2: 0, 3: 0 } as unknown as Uint8Array)).toThrow(RangeError);
  });

  it('verifies exact alpha/colour formula against docstring (no mask)', () => {
    const data = new Uint8ClampedArray([
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 128, 130, 140, 150, 64, 160, 170, 180, 0, 200,
      210, 220, 255, 230, 240, 250, 255, 255, 255, 255, 255,
    ]);
    const img = { width: 3, height: 3, data };
    const out = mosaic(img, 2).data;
    const expected = exactFormula(data, 3, 3, 2);
    expect(Array.from(out)).toEqual(Array.from(expected));
  });

  it('verifies exact formula with partial transparent cells (SA=0 path)', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([255, 0, 0, 0], i);
    for (let y = 2; y < 4; y++)
      for (let x = 2; x < 4; x++) {
        const o = (y * 4 + x) * 4;
        data.set([0, 0, 255, 255], o);
      }
    const img = { width: 4, height: 4, data };
    const out = mosaic(img, 2).data;
    const expected = exactFormula(data, 4, 4, 2);
    expect(Array.from(out)).toEqual(Array.from(expected));
  });
});
