/**
 * Pixel-packing edge cases for `src/contexts/raster-utils.ts`. The sibling
 * `raster-utils.test.ts` is Gold and already covers every branch; what it does not exercise is
 * the *input* domain of `RgbaImageData`, whose declared type allows a plain `Uint8Array` as
 * well as a `Uint8ClampedArray`, nor a buffer whose length does not match `width * height * 4`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCanvasImageData, imageDataToImage } from '../raster-utils.ts';

let putImageDataCalls: { width: number; height: number; data: Uint8ClampedArray }[];
let dataUrls: string[];
let images: HTMLImageElement[];

beforeEach(() => {
  putImageDataCalls = [];
  dataUrls = [];
  images = [];
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    return {
      canvas: this,
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData: () => ({ width: this.width, height: this.height, data: new Uint8ClampedArray(0) }),
      putImageData(image: ImageData) {
        putImageDataCalls.push({
          width: image.width,
          height: image.height,
          data: new Uint8ClampedArray(image.data),
        });
      },
    } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (type?: string) {
    const url = `data:${type ?? ''};base64,raster`;
    dataUrls.push(url);
    return url;
  });
  vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
    this.onload = null;
    this.onerror = null;
    this.src = '';
    images.push(this);
    setTimeout(() => this.onload?.(new Event('load')), 0);
    return this;
  } as unknown as typeof Image);
});

// `src/test/setup.ts` re-installs its own `getContext` stub in a `beforeEach`, so restoring here
// is enough; re-stubbing the prototype afterwards would be operating on the unspied method.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('imageDataToImage input domain', () => {
  it('accepts a plain Uint8Array buffer, not only a clamped one', async () => {
    // `RgbaImageData.data` is declared as `Uint8Array | Uint8ClampedArray`, and the BMP/AVIF
    // decoders hand over the un-clamped form.
    const data = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 128]);

    const image = await imageDataToImage({ data, width: 2, height: 1 }, 'Failed to decode BMP image');

    expect(putImageDataCalls).toEqual([
      { width: 2, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 128]) },
    ]);
    expect(dataUrls).toEqual(['data:image/png;base64,raster']);
    expect(image).toBe(images[0]);
  });

  it('clamps out-of-range channel values through the canvas ImageData', async () => {
    const data = new Uint8ClampedArray([300, -20, 128, 255]);

    await imageDataToImage({ data, width: 1, height: 1 }, 'x');

    // The decoders can produce values outside 0..255; the canvas clamps rather than wrapping.
    expect([...putImageDataCalls[0].data]).toEqual([255, 0, 128, 255]);
  });

  it('throws synchronously when the buffer is longer than the declared image', () => {
    // `imageDataToImage` is a plain function, not a Promise constructor, so the RangeError from
    // `ImageData.data.set` escapes synchronously. Every production caller returns it from an
    // `async` function, so the throw still surfaces as a rejection there; this test pins the
    // difference so a future refactor to a lazy path is a deliberate change.
    const data = new Uint8ClampedArray(24);

    expect(() => imageDataToImage({ data, width: 1, height: 1 }, 'x')).toThrow(RangeError);
    expect(putImageDataCalls).toEqual([]);
  });

  it('accepts a buffer shorter than the declared image and leaves the remainder transparent', async () => {
    const data = new Uint8ClampedArray([9, 9, 9]);

    await imageDataToImage({ data, width: 1, height: 1 }, 'x');

    expect([...putImageDataCalls[0].data]).toEqual([9, 9, 9, 0]);
  });
});

/**
 * `ImageData` here is a stand-in, because jsdom has none: it keeps the view it is given, as the native constructor
 * does. What the real constructor accepts, and the image that results, is proved in `e2e/decoded-rgba-upload.spec.ts`.
 */
describe('imageDataToImage uploads without a second RGBA copy (PEWORK-2090)', () => {
  const pixels = [1, 2, 3, 255, 4, 5, 6, 128];
  const sentinel = [9, 9, 9, 9];
  const constructed = vi.fn();
  class ViewImageData {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      constructed();
      this.data = data;
      this.width = width;
      this.height = height;
    }
  }

  let puts: ImageData[];
  let canvases: HTMLCanvasElement[];
  const createImageData = vi.fn((width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  }));
  const putImageData = vi.fn((image: ImageData) => void puts.push(image));

  beforeEach(() => {
    puts = [];
    canvases = [];
    constructed.mockReset();
    createImageData.mockClear();
    putImageData.mockReset().mockImplementation((image) => void puts.push(image));
    vi.stubGlobal('ImageData', ViewImageData);
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
      canvases.push(this);
      return { createImageData, putImageData } as unknown as CanvasRenderingContext2D;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** The pixels 4 bytes into a larger buffer, with sentinels on both sides. */
  const subview = (Kind: typeof Uint8Array | typeof Uint8ClampedArray, buffer: ArrayBufferLike) => {
    const whole = new Uint8Array(buffer);
    whole.set([...sentinel, ...pixels, ...sentinel]);
    return { whole, data: new Kind(buffer as ArrayBuffer, 4, 8) };
  };
  const released = () => canvases.map(({ width, height }) => [width, height]);

  it.each([Uint8Array, Uint8ClampedArray])('hands over the same byte range of a %o subview', async (Kind) => {
    const { whole, data } = subview(Kind, new ArrayBuffer(16));

    const pending = imageDataToImage({ data, width: 2, height: 1 }, 'x');

    // Released before the load starts, as with a copied raster.
    expect(released()).toEqual([[0, 0]]);
    expect(createImageData).not.toHaveBeenCalled();
    expect(puts[0].data.buffer).toBe(whole.buffer);
    expect([puts[0].data.byteOffset, puts[0].data.byteLength, puts[0].width, puts[0].height]).toEqual([4, 8, 2, 1]);
    expect(Array.from(puts[0].data)).toEqual(pixels);
    expect(Array.from(whole)).toEqual([...sentinel, ...pixels, ...sentinel]);
    await expect(pending).resolves.toBe(images[0]);
  });

  it.each([
    ['there is no ImageData constructor', undefined, new ArrayBuffer(16)],
    [
      'the constructor refuses the view',
      class {
        constructor() {
          throw new TypeError('refused');
        }
      },
      new ArrayBuffer(16),
    ],
    ['the buffer is shared', ViewImageData, new SharedArrayBuffer(16)],
  ])('copies an offset view when %s', async (_label, constructor, buffer) => {
    vi.stubGlobal('ImageData', constructor);
    const { whole, data } = subview(Uint8Array, buffer);

    await imageDataToImage({ data, width: 2, height: 1 }, 'x');

    expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(puts[0].data.buffer).not.toBe(whole.buffer);
    expect(Array.from(puts[0].data)).toEqual(pixels);
  });

  it('keeps the zero-filled remainder of a short buffer rather than offering it to the constructor', async () => {
    await imageDataToImage({ data: new Uint8Array([9, 9, 9]), width: 1, height: 1 }, 'x');

    expect(constructed).not.toHaveBeenCalled();
    expect(Array.from(puts[0].data)).toEqual([9, 9, 9, 0]);
  });

  it('keeps the RangeError of a long buffer', () => {
    expect(() => imageDataToImage({ data: new Uint8Array(24), width: 1, height: 1 }, 'x')).toThrow(RangeError);

    expect(constructed).not.toHaveBeenCalled();
    expect(putImageData).not.toHaveBeenCalled();
    expect(released()).toEqual([[0, 0]]);
  });

  it.each(['putImageData', 'toDataURL'] as const)(
    'releases the canvas and starts no load or copy when %s fails',
    (step) => {
      const failure = new Error(step);
      const fail = () => {
        throw failure;
      };
      if (step === 'putImageData') putImageData.mockImplementation(fail);
      else vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(fail);
      const { data } = subview(Uint8Array, new ArrayBuffer(16));

      expect(() => imageDataToImage({ data, width: 2, height: 1 }, 'x')).toThrow(failure);

      expect(putImageData).toHaveBeenCalledTimes(1);
      expect(createImageData).not.toHaveBeenCalled();
      expect(released()).toEqual([[0, 0]]);
      expect(images).toEqual([]);
    }
  );
});

describe('getCanvasImageData argument forwarding', () => {
  it.each([
    ['a 1x1 canvas', 1, 1],
    ['a zero-width canvas', 0, 5],
    ['a large canvas', 640, 480],
  ])('reads %s from the origin', (_label, width, height) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const getImageData = vi.fn(() => ({ width, height, data: new Uint8ClampedArray(0) }));
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    const imageData = getCanvasImageData(canvas);

    expect(getImageData).toHaveBeenCalledExactlyOnceWith(0, 0, width, height);
    expect(imageData).toEqual({ width, height, data: new Uint8ClampedArray(0) });
  });
});
