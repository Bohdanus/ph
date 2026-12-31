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
