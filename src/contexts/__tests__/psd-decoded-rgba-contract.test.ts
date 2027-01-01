import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd } from '../psd-utils.ts';

const decoder = vi.hoisted(() => ({
  readPsd: vi.fn(),
  getLayerImageData: vi.fn(),
  getCompositeImageData: vi.fn(),
}));
vi.mock('ag-psd', () => decoder);

/** A 2x1, 8-bit RGB PSD header: exactly 8 decoded RGBA bytes per layer or composite. */
function header(width = 2, height = 1) {
  const bytes = new ArrayBuffer(26);
  const view = new DataView(bytes);
  view.setUint32(0, 0x38425053);
  view.setUint16(4, 1);
  view.setUint32(14, height);
  view.setUint32(18, width);
  view.setUint16(22, 8);
  view.setUint16(24, 3);
  return bytes;
}

const leaf = (width = 2, height = 1) => ({ name: 'Layer', left: 0, top: 0, right: width, bottom: height });
const rgba = (width: number, height: number, data: unknown) => ({ width, height, data });
const bytes = (length: number) => new Uint8ClampedArray(length).fill(9);

let createImageData: ReturnType<typeof vi.fn>;
let putImageData: ReturnType<typeof vi.fn>;
let setPixels: ReturnType<typeof vi.fn>;
let canvasWidth: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  decoder.readPsd.mockReset();
  decoder.getLayerImageData.mockReset();
  decoder.getCompositeImageData.mockReset();
  setPixels = vi.fn();
  createImageData = vi.fn(() => ({ data: { set: setPixels } }));
  putImageData = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData,
    putImageData,
  } as unknown as CanvasRenderingContext2D);
  canvasWidth = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
});

describe.each(['layer', 'composite'] as const)('decoded %s observation consistency', (kind) => {
  afterEach(() => vi.unstubAllGlobals());

  function decode(image: { width: number; height: number; data: Uint8ClampedArray }) {
    decoder.readPsd.mockReturnValue({ children: kind === 'layer' ? [leaf()] : [] });
    (kind === 'layer' ? decoder.getLayerImageData : decoder.getCompositeImageData).mockReturnValue(image);
  }

  it('uploads the exact byte view it validates, even when the getter changes', async () => {
    const checked = bytes(8);
    const later = bytes(4);
    const read = vi.fn().mockReturnValueOnce(checked).mockReturnValue(later);
    decode({
      width: 2,
      height: 1,
      get data() {
        return read();
      },
    });

    await loadPsd(header());

    expect(setPixels).toHaveBeenCalledExactlyOnceWith(checked);
    expect(read).toHaveBeenCalledOnce();
  });

  it('uses the checked bytes in the zero-copy upload path', async () => {
    const checked = new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 128]);
    const read = vi.fn().mockReturnValueOnce(checked).mockReturnValue(bytes(4));
    class ViewImageData {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    }
    vi.stubGlobal('ImageData', ViewImageData);
    decode({
      width: 2,
      height: 1,
      get data() {
        return read();
      },
    });

    await loadPsd(header());

    expect(createImageData).not.toHaveBeenCalled();
    expect(putImageData).toHaveBeenCalledOnce();
    const uploaded = putImageData.mock.calls[0][0] as ViewImageData;
    expect(uploaded.data.buffer).toBe(checked.buffer);
    expect(Array.from(uploaded.data)).toEqual(Array.from(checked));
    expect([uploaded.width, uploaded.height]).toEqual([2, 1]);
    expect(read).toHaveBeenCalledOnce();
  });

  it('allocates and uploads using the exact dimensions it validates', async () => {
    const width = vi.fn().mockReturnValueOnce(2).mockReturnValue(3);
    decode({
      get width() {
        return width();
      },
      height: 1,
      data: bytes(8),
    });

    await loadPsd(header());

    expect(canvasWidth).toHaveBeenCalledExactlyOnceWith(2);
    expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(width).toHaveBeenCalledOnce();
  });
});
afterEach(() => vi.restoreAllMocks());

/**
 * ag-psd returns exactly `width * height * 4` one-byte samples for the 8-bit files `loadPsd` admits. These tests
 * inject decoder results that break that contract; they do not claim that a real PSD can produce them. The
 * canvas context is a mock. The checks observe canvas creation, sizing and pixel writes separately.
 */
describe('decoded PSD pixel buffers (PEWORK-1151)', () => {
  describe('a leaf layer', () => {
    it.each([
      ['4 bytes (a short buffer that data.set would zero-fill)', bytes(4)],
      ['7 bytes (one sample short)', bytes(7)],
      ['9 bytes (one sample long)', bytes(9)],
      ['16-bit samples, 8 of them', new Uint16Array(8)],
      ['float samples, 8 of them', new Float32Array(8)],
      [
        'signed bytes with a spoofed unsigned tag',
        Object.defineProperty(new Int8Array(8), Symbol.toStringTag, { value: 'Uint8Array' }),
      ],
      ['a one-byte duck type', { length: 8, BYTES_PER_ELEMENT: 1 }],
      ['a byte view with a spoofed length', Object.defineProperty(bytes(7), 'length', { value: 8 })],
      ['a plain array of 8 numbers', [1, 2, 3, 4, 5, 6, 7, 8]],
    ])('refuses %s before allocating a canvas', async (_label, data) => {
      const createElement = vi.spyOn(document, 'createElement');
      decoder.readPsd.mockReturnValue({ children: [leaf()] });
      decoder.getLayerImageData.mockReturnValue(rgba(2, 1, data));

      await expect(loadPsd(header())).rejects.toThrow('Invalid decoded PSD pixels: layer "Layer"');

      expect(canvasWidth).not.toHaveBeenCalled();
      expect(createElement).not.toHaveBeenCalledWith('canvas');
      expect(createImageData).not.toHaveBeenCalled();
      expect(putImageData).not.toHaveBeenCalled();
    });

    it.each([
      ['a Uint8ClampedArray', bytes(8)],
      ['a Uint8Array', new Uint8Array(8).fill(9)],
      ['a Uint8Array from another realm', runInNewContext('new Uint8Array(8).fill(9)') as Uint8Array],
    ])('accepts %s of exactly width * height * 4 and copies it unchanged', async (_label, data) => {
      decoder.readPsd.mockReturnValue({ children: [leaf()] });
      decoder.getLayerImageData.mockReturnValue(rgba(2, 1, data));

      const result = await loadPsd(header());

      expect(Object.values(result.layers)).toHaveLength(1);
      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(setPixels).toHaveBeenCalledExactlyOnceWith(data);
      expect(putImageData).toHaveBeenCalledTimes(1);
    });

    it('stops at the first malformed layer: the valid one before it was allocated, the one after never is', async () => {
      decoder.readPsd.mockReturnValue({ children: [leaf(), leaf(), leaf()] });
      decoder.getLayerImageData
        .mockReturnValueOnce(rgba(2, 1, bytes(8)))
        .mockReturnValueOnce(rgba(2, 1, bytes(7)))
        .mockReturnValueOnce(rgba(2, 1, bytes(8)));

      await expect(loadPsd(header())).rejects.toThrow('Invalid decoded PSD pixels');

      expect(canvasWidth.mock.calls).toEqual([[2], [0]]);
      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(decoder.getLayerImageData).toHaveBeenCalledTimes(2);
    });

    it('reports the 64 megapixel budget before it ever looks at the buffer of an over-budget raster', async () => {
      const data = vi.fn(() => bytes(3));
      decoder.readPsd.mockReturnValue({ children: [leaf(1, 1)] });
      decoder.getLayerImageData.mockReturnValue({
        width: 8192,
        height: 8192,
        get data() {
          return data();
        },
      });

      await expect(loadPsd(header())).rejects.toThrow('budget');

      expect(data).not.toHaveBeenCalled();
      expect(canvasWidth).not.toHaveBeenCalled();
    });

    it('keeps the missing-preview placeholder: no decoded raster is a transparent 1x1 layer, not an error', async () => {
      decoder.readPsd.mockReturnValue({ children: [leaf()] });
      decoder.getLayerImageData.mockReturnValue(undefined);

      const result = await loadPsd(header());

      expect(Object.values(result.layers)[0]?.pos).toMatchObject({ width: 1, height: 1 });
      expect(result.warnings).toContain('"Layer": No raster preview; kept as a transparent 1x1 layer.');
      expect(createImageData).not.toHaveBeenCalled();
    });
  });

  describe('the flattened composite of a file with no leaf layers', () => {
    beforeEach(() => decoder.readPsd.mockReturnValue({ children: [] }));

    it.each([
      ['a composite of a different size than the document', rgba(1, 1, bytes(4))],
      ['a composite of the document width but a different height', rgba(2, 2, bytes(16))],
      ['a composite of the document height but a different width', rgba(3, 1, bytes(12))],
      ['a composite with the right size and a short buffer', rgba(2, 1, bytes(7))],
      ['a composite with the right size and a long buffer', rgba(2, 1, bytes(9))],
      ['a composite with 16-bit samples', rgba(2, 1, new Uint16Array(8))],
    ])('refuses %s before allocating a canvas', async (_label, image) => {
      const createElement = vi.spyOn(document, 'createElement');
      decoder.getCompositeImageData.mockReturnValue(image);

      await expect(loadPsd(header())).rejects.toThrow('Invalid decoded PSD pixels');

      expect(canvasWidth).not.toHaveBeenCalled();
      expect(createElement).not.toHaveBeenCalledWith('canvas');
      expect(createImageData).not.toHaveBeenCalled();
      expect(putImageData).not.toHaveBeenCalled();
    });

    it('imports an exact composite as a layer', async () => {
      const data = bytes(8);
      decoder.getCompositeImageData.mockReturnValue(rgba(2, 1, data));

      const result = await loadPsd(header());

      expect(Object.values(result.layers).map((layer) => layer.name)).toEqual(['Composite']);
      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(setPixels).toHaveBeenCalledExactlyOnceWith(data);
      expect(result.warnings).toContain('No leaf layers; imported the flattened composite image.');
    });

    it('keeps the no-composite behaviour: nothing decoded gives an empty document, with no canvas', async () => {
      decoder.getCompositeImageData.mockReturnValue(undefined);

      const result = await loadPsd(header());

      expect(result.layers).toEqual({});
      expect(canvasWidth).not.toHaveBeenCalled();
    });
  });
});

/**
 * `ImageData` here is a stand-in, because jsdom has none: it keeps the view it is given, as the native constructor
 * does. What the real constructor accepts and uploads is proved in `e2e/decoded-rgba-upload.spec.ts`.
 */
describe('uploading validated pixels without a second RGBA copy (PEWORK-2089)', () => {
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
  type Put = { data: Uint8ClampedArray; width: number; height: number };

  /** The pixels 4 bytes into a larger buffer, with sentinels on both sides. */
  const subview = (Kind: typeof Uint8Array | typeof Uint8ClampedArray, buffer: ArrayBufferLike) => {
    const whole = new Uint8Array(buffer);
    whole.set([...sentinel, ...pixels, ...sentinel]);
    return { whole, data: new Kind(buffer as ArrayBuffer, 4, 8) };
  };

  const decodeAs = (place: 'leaf' | 'composite', data: unknown) => {
    decoder.readPsd.mockReturnValue({ children: place === 'leaf' ? [leaf()] : [] });
    decoder[place === 'leaf' ? 'getLayerImageData' : 'getCompositeImageData'].mockReturnValue(rgba(2, 1, data));
  };

  beforeEach(() => {
    constructed.mockReset();
    vi.stubGlobal('ImageData', ViewImageData);
    createImageData.mockImplementation((width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  describe.each(['leaf', 'composite'] as const)('a %s', (place) => {
    it.each([Uint8Array, Uint8ClampedArray])(
      'uploads the same byte range of a %o subview, allocating no second buffer',
      async (Kind) => {
        const { whole, data } = subview(Kind, new ArrayBuffer(16));
        decodeAs(place, data);

        await loadPsd(header());

        expect(createImageData).not.toHaveBeenCalled();
        expect(putImageData).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0);
        const put = putImageData.mock.calls[0][0] as Put;
        expect(put.data.buffer).toBe(whole.buffer);
        expect([put.data.byteOffset, put.data.byteLength, put.width, put.height]).toEqual([4, 8, 2, 1]);
        expect(Array.from(put.data)).toEqual(pixels);
        expect(Array.from(whole)).toEqual([...sentinel, ...pixels, ...sentinel]);
      }
    );

    const resizable = () => {
      const Resizable = ArrayBuffer as unknown as new (length: number, options: object) => ArrayBuffer;
      return subview(Uint8Array, new Resizable(16, { maxByteLength: 32 })).data;
    };

    it.each([
      ['a shared buffer', () => subview(Uint8Array, new SharedArrayBuffer(16)).data],
      ['a resizable buffer', resizable],
      ['a buffer of another realm', () => runInNewContext(`new Uint8Array([${pixels}])`) as Uint8Array],
    ])('copies a view of %s without offering it to the constructor', async (_label, make) => {
      decodeAs(place, make());

      await loadPsd(header());

      expect(constructed).not.toHaveBeenCalled();
      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(Array.from((putImageData.mock.calls[0][0] as Put).data)).toEqual(pixels);
    });

    it.each([
      ['there is no ImageData constructor', undefined],
      [
        'the constructor refuses the view',
        class {
          constructor() {
            throw new TypeError('refused');
          }
        },
      ],
    ])('copies an offset view when %s', async (_label, constructor) => {
      vi.stubGlobal('ImageData', constructor);
      const { whole, data } = subview(Uint8Array, new ArrayBuffer(16));
      decodeAs(place, data);

      await loadPsd(header());

      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      const put = putImageData.mock.calls[0][0] as Put;
      expect(put.data.buffer).not.toBe(whole.buffer);
      expect(Array.from(put.data)).toEqual(pixels);
    });

    it('does not retry a refused upload by copying, and retires the canvas', async () => {
      const failure = new Error('put refused');
      putImageData.mockImplementation(() => {
        throw failure;
      });
      decodeAs(place, subview(Uint8Array, new ArrayBuffer(16)).data);

      await expect(loadPsd(header())).rejects.toBe(failure);

      expect(putImageData).toHaveBeenCalledTimes(1);
      expect(createImageData).not.toHaveBeenCalled();
      expect(canvasWidth.mock.calls).toEqual([[2], [0]]);
    });
  });
});
