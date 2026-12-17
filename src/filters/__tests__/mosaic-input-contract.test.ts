import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { mosaic, type MosaicImage } from '../mosaic.ts';

const image = (width: number, height: number, bytes: number[]): MosaicImage => ({
  width,
  height,
  data: new Uint8ClampedArray(bytes),
});

const emptyImage = (width: number, height: number): MosaicImage => ({
  width,
  height,
  data: new Uint8ClampedArray(0),
});

afterEach(() => vi.restoreAllMocks());

describe('mosaic mask type contract', () => {
  const img = image(2, 1, [10, 20, 30, 255, 200, 100, 50, 255]);

  it('refuses a sparse array of the right length instead of blending NaN', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, ,] as unknown as Uint8Array;
    expect(sparse.length).toBe(2);
    expect(() => mosaic(img, 2, sparse)).toThrow(RangeError);
  });

  it.each([
    ['plain array', [255, 255]],
    ['array-like object', { length: 2, 0: 255, 1: 255 }],
    ['Uint16Array', new Uint16Array([255, 255])],
    ['Float32Array', new Float32Array([255, 255])],
    ['Int8Array', new Int8Array([127, 127])],
    ['DataView', new DataView(new ArrayBuffer(2))],
    ['spoofed tag', { length: 2, 0: 255, 1: 255, [Symbol.toStringTag]: 'Uint8Array' }],
    ['null', null],
    ['string', 'ÿÿ'],
  ])('refuses a %s mask', (_name, mask) => {
    expect(() => mosaic(img, 2, mask as unknown as Uint8Array)).toThrow(/mask must be Uint8Array or Uint8ClampedArray/);
  });

  it('accepts Uint8Array and Uint8ClampedArray masks with identical output', () => {
    const a = mosaic(img, 2, new Uint8Array([0, 255]));
    const b = mosaic(img, 2, new Uint8ClampedArray([0, 255]));
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    // pixel 0 untouched (m = 0), pixel 1 fully replaced by the cell average (m = 255)
    expect(Array.from(a.data)).toEqual([10, 20, 30, 255, 105, 60, 40, 255]);
  });

  it('accepts a Uint8Array subclass and an offset view', () => {
    class Mask extends Uint8Array {}
    const sub = mosaic(img, 2, new Mask([255, 255]));
    const view = mosaic(img, 2, new Uint8Array([9, 255, 255, 9]).subarray(1, 3));
    expect(Array.from(sub.data)).toEqual(Array.from(view.data));
  });

  it('accepts a byte mask created in another realm, where instanceof is false', () => {
    const foreign = runInNewContext('new Uint8Array([0, 255])') as Uint8Array;
    const foreignClamped = runInNewContext('new Uint8ClampedArray([0, 255])') as Uint8ClampedArray;
    expect(foreign instanceof Uint8Array).toBe(false);
    const expected = Array.from(mosaic(img, 2, new Uint8Array([0, 255])).data);
    expect(Array.from(mosaic(img, 2, foreign).data)).toEqual(expected);
    expect(Array.from(mosaic(img, 2, foreignClamped).data)).toEqual(expected);
  });

  it('refuses a foreign-realm non-byte typed array', () => {
    const foreign = runInNewContext('new Uint16Array([0, 255])') as unknown as Uint8Array;
    expect(() => mosaic(img, 2, foreign)).toThrow(/mask must be Uint8Array/);
  });

  it('still refuses a wrong mask length with the length message', () => {
    expect(() => mosaic(img, 2, new Uint8Array(3))).toThrow('mask length must equal width * height');
    expect(() => mosaic(img, 2, new Uint8Array(1))).toThrow('mask length must equal width * height');
  });

  it('checks the mask type before its length', () => {
    expect(() => mosaic(img, 2, [1, 2, 3] as unknown as Uint8Array)).toThrow(/mask must be Uint8Array/);
  });
});

describe('mosaic argument precedence is unchanged', () => {
  it('reports cellSize first, even when the image and mask are also bad', () => {
    const bad = { width: -1, height: 1, data: new Uint8ClampedArray(0) };
    expect(() => mosaic(bad, 1, [] as unknown as Uint8Array)).toThrow(/cellSize/);
    expect(() => mosaic(emptyImage(0, 4), 201, [] as unknown as Uint8Array)).toThrow(/cellSize/);
    expect(() => mosaic(emptyImage(0, 4), 2.5)).toThrow(/cellSize/);
  });

  it('reports image shape before the mask', () => {
    expect(() =>
      mosaic({ width: -1, height: 1, data: new Uint8ClampedArray(0) }, 2, [] as unknown as Uint8Array)
    ).toThrow(/non-negative integers/);
    expect(() => mosaic(image(1, 1, [0, 0, 0]), 2, [] as unknown as Uint8Array)).toThrow(/data length/);
  });
});

describe('mosaic empty rasters', () => {
  /** Any arithmetic helper the grid walk uses throws, so a loop iteration fails the test at once. */
  const forbidIteration = () => {
    const boom = () => {
      throw new Error('grid walk was entered');
    };
    vi.spyOn(Math, 'min').mockImplementation(boom);
    vi.spyOn(Math, 'floor').mockImplementation(boom);
  };

  it('returns at once for width 0 with a huge height (no cell visited)', () => {
    const src = emptyImage(0, 2 ** 30);
    forbidIteration();
    const out = mosaic(src, 2);
    expect(out.width).toBe(0);
    expect(out.height).toBe(2 ** 30);
    expect(out.data.length).toBe(0);
  });

  it('returns at once for height 0 with a huge width (no cell visited)', () => {
    const src = emptyImage(2 ** 30, 0);
    forbidIteration();
    const out = mosaic(src, 2);
    expect(out.width).toBe(2 ** 30);
    expect(out.height).toBe(0);
    expect(out.data.length).toBe(0);
  });

  it('returns at once for a 0x0 image', () => {
    forbidIteration();
    const out = mosaic(emptyImage(0, 0), 200);
    expect(out).toEqual({ width: 0, height: 0, data: new Uint8ClampedArray(0) });
  });

  it('returns a new zero-length buffer, never the input buffer', () => {
    const shared = new ArrayBuffer(8);
    const src: MosaicImage = { width: 0, height: 3, data: new Uint8ClampedArray(shared, 4, 0) };
    const out = mosaic(src, 2);
    expect(out.data).not.toBe(src.data);
    expect(out.data.buffer).not.toBe(shared);
    expect(out.data.byteOffset).toBe(0);
    expect(out.data).toBeInstanceOf(Uint8ClampedArray);
    expect(mosaic(src, 2).data).not.toBe(out.data);
    expect(mosaic(src, 2).data.buffer).not.toBe(out.data.buffer);
  });

  it('still validates a mask on an empty raster', () => {
    const src = emptyImage(0, 5);
    expect(() => mosaic(src, 2, new Uint8Array(1))).toThrow('mask length must equal width * height');
    expect(() => mosaic(src, 2, [] as unknown as Uint8Array)).toThrow(/mask must be Uint8Array/);
    expect(() => mosaic(emptyImage(5, 0), 2, new Float32Array(0) as unknown as Uint8Array)).toThrow(/mask must be/);
    expect(mosaic(src, 2, new Uint8Array(0)).data.length).toBe(0);
    expect(mosaic(src, 2, new Uint8ClampedArray(0)).data.length).toBe(0);
  });

  it('still validates the data length on an empty raster', () => {
    expect(() => mosaic({ width: 0, height: 3, data: new Uint8ClampedArray(4) }, 2)).toThrow(/data length/);
  });
});

describe('mosaic exact bytes on small rasters', () => {
  it('1x1 is a bit-exact copy, whatever the cell size, with and without a mask', () => {
    const src = image(1, 1, [12, 34, 56, 78]);
    for (const cell of [2, 3, 200]) {
      expect(Array.from(mosaic(src, cell).data)).toEqual([12, 34, 56, 78]);
      expect(Array.from(mosaic(src, cell, new Uint8Array([255])).data)).toEqual([12, 34, 56, 78]);
      expect(Array.from(mosaic(src, cell, new Uint8Array([0])).data)).toEqual([12, 34, 56, 78]);
    }
  });

  it('keeps the partial right/bottom cells and averages only the pixels they hold', () => {
    // 3x3, cell 2: cells are (0..1,0..1), (2,0..1), (0..1,2), (2,2)
    const px = (r: number, g: number, b: number, a: number) => [r, g, b, a];
    const src = image(3, 3, [
      ...px(0, 0, 0, 255),
      ...px(100, 100, 100, 255),
      ...px(10, 20, 30, 255),
      ...px(200, 200, 200, 255),
      ...px(50, 50, 50, 255),
      ...px(30, 40, 50, 255),
      ...px(1, 2, 3, 255),
      ...px(5, 6, 7, 255),
      ...px(9, 8, 7, 255),
    ]);
    const out = Array.from(mosaic(src, 2).data);
    const at = (x: number, y: number) => out.slice((y * 3 + x) * 4, (y * 3 + x) * 4 + 4);
    // top-left full cell: (0+100+200+50)/4 = 87.5 -> 88
    expect(at(0, 0)).toEqual([88, 88, 88, 255]);
    expect(at(1, 1)).toEqual([88, 88, 88, 255]);
    // right partial cell holds two pixels: (10,20,30) and (30,40,50) -> 20,30,40
    expect(at(2, 0)).toEqual([20, 30, 40, 255]);
    expect(at(2, 1)).toEqual([20, 30, 40, 255]);
    // bottom partial cell holds two pixels: (1,2,3) and (5,6,7) -> 3,4,5
    expect(at(0, 2)).toEqual([3, 4, 5, 255]);
    expect(at(1, 2)).toEqual([3, 4, 5, 255]);
    // corner partial cell is the lone pixel
    expect(at(2, 2)).toEqual([9, 8, 7, 255]);
  });

  it('weights colour by alpha and rounds alpha half up; hidden RGB stays for an all-transparent cell', () => {
    // 4x1, cell 2: left cell mixed alpha, right cell all transparent with different hidden RGB
    const src = image(4, 1, [
      200,
      0,
      0,
      255,
      0,
      100,
      0,
      1, // SA = 256, SC = (51000, 100, 0)
      11,
      22,
      33,
      0,
      44,
      55,
      66,
      0,
    ]);
    const out = Array.from(mosaic(src, 2).data);
    // alpha = floor((256 + 1) / 2) = 128; r = floor((51000 + 128) / 256) = 199; g = floor((100 + 128) / 256) = 0
    expect(out.slice(0, 4)).toEqual([199, 0, 0, 128]);
    expect(out.slice(4, 8)).toEqual([199, 0, 0, 128]);
    // all-transparent cell: each pixel keeps its own colour, alpha stays 0
    expect(out.slice(8, 12)).toEqual([11, 22, 33, 0]);
    expect(out.slice(12, 16)).toEqual([44, 55, 66, 0]);
  });

  it('blends 0, 128 and 255 coverage with the documented rounding', () => {
    // one 2x1 cell: average of (0,0,0,255) and (255,255,255,255) is 128 (127.5 rounds up)
    const src = image(2, 1, [0, 0, 0, 255, 255, 255, 255, 255]);
    const run = (m: number[]) => Array.from(mosaic(src, 2, new Uint8Array(m)).data);
    // m = 0 copy, m = 255 average
    expect(run([0, 0])).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    expect(run([255, 255])).toEqual([128, 128, 128, 255, 128, 128, 128, 255]);
    // m = 128: floor((src*127 + 128*128 + 127) / 255); src 0 -> floor(16511/255) = 64; src 255 -> floor(48896/255) = 191
    expect(run([128, 128])).toEqual([64, 64, 64, 255, 191, 191, 191, 255]);
    // per-pixel coverage is honoured independently
    expect(run([255, 0])).toEqual([128, 128, 128, 255, 255, 255, 255, 255]);
  });

  it('rounds the coverage blend to nearest at the exact +127 boundary', () => {
    // cell average of 0 and 255 is 128. At m = 1: pixel 0 is floor((0*254 + 128 + 127) / 255) = floor(255/255) = 1
    // (a +126 offset gives 0) and pixel 1 is floor((255*254 + 128 + 127) / 255) = 255 (+126 gives 254).
    const up = Array.from(mosaic(image(2, 1, [0, 0, 0, 255, 255, 255, 255, 255]), 2, new Uint8Array([1, 1])).data);
    expect(up).toEqual([1, 1, 1, 255, 255, 255, 255, 255]);
    // cell average of 0 and 254 is 127. At m = 1: pixel 0 is floor((0*254 + 127 + 127) / 255) = 0 (+128 gives 1)
    // and pixel 1 is floor((254*254 + 127 + 127) / 255) = 254.
    const down = Array.from(mosaic(image(2, 1, [0, 0, 0, 255, 254, 254, 254, 255]), 2, new Uint8Array([1, 1])).data);
    expect(down).toEqual([0, 0, 0, 255, 254, 254, 254, 255]);
  });

  it('keeps the coverage blend on the floor-with-+127 value for a mid coverage', () => {
    // cell average of 0 and 4 is 2 (alpha 255 stays exact); pixel 0 at m = 192 gives floor((0*63 + 2*192 + 127) / 255) = 2
    const src = image(2, 1, [0, 0, 0, 255, 4, 4, 4, 255]);
    const out = Array.from(mosaic(src, 2, new Uint8Array([192, 192])).data);
    // pixel 1: floor((4*63 + 2*192 + 127) / 255) = floor(763 / 255) = 2
    expect(out).toEqual([2, 2, 2, 255, 2, 2, 2, 255]);
  });

  it('rounds the averaged alpha half up (255 and 0 give 128, not 127)', () => {
    const src = image(2, 1, [80, 90, 100, 255, 1, 2, 3, 0]);
    const out = Array.from(mosaic(src, 2).data);
    // colour comes from the opaque pixel only: SC / SA = (80, 90, 100)
    expect(out).toEqual([80, 90, 100, 128, 80, 90, 100, 128]);
  });
});
