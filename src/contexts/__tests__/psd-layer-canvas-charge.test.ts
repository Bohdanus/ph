import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd } from '../psd-utils.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';

const decoder = vi.hoisted(() => ({
  readPsd: vi.fn(),
  getLayerImageData: vi.fn(),
  getCompositeImageData: vi.fn(),
}));
vi.mock('ag-psd', () => decoder);

function header() {
  const bytes = new ArrayBuffer(26);
  const view = new DataView(bytes);
  view.setUint32(0, 0x38425053);
  view.setUint16(4, 1);
  view.setUint32(14, 1);
  view.setUint32(18, 1);
  view.setUint16(22, 8);
  view.setUint16(24, 3);
  return bytes;
}

function layer(width: number, height: number, left = 0, top = 0) {
  return { name: 'Layer', left, top, right: left + width, bottom: top + height };
}

function image(width: number, height: number, data = new Uint8ClampedArray([10, 20, 30, 255])) {
  return { width, height, data };
}

let createImageData: ReturnType<typeof vi.fn>;
let putImageData: ReturnType<typeof vi.fn>;
let setPixels: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  setPixels = vi.fn();
  createImageData = vi.fn(() => ({ data: { set: setPixels } }));
  putImageData = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData,
    putImageData,
  } as unknown as CanvasRenderingContext2D);
});
afterEach(() => vi.restoreAllMocks());

describe('decoded PSD layer canvas charge', () => {
  it('rejects an oversized decoded raster before allocating a canvas or reading pixels', async () => {
    const data = vi.fn(() => new Uint8ClampedArray());
    decoder.readPsd.mockReturnValue({ children: [layer(1, 1)] });
    decoder.getLayerImageData.mockReturnValue({
      width: 8193,
      height: 8192,
      get data() {
        return data();
      },
    });
    const width = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
    const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');

    await expect(loadPsd(header())).rejects.toThrow();
    expect(width).not.toHaveBeenCalled();
    expect(height).not.toHaveBeenCalled();
    expect(data).not.toHaveBeenCalled();
    expect(createImageData).not.toHaveBeenCalled();
  });

  it('charges decoded growth cumulatively before allocating the next canvas', async () => {
    const first = layer(1, 1);
    const second = layer(1, 1);
    decoder.readPsd.mockReturnValue({ children: [first, second] });
    decoder.getLayerImageData.mockReturnValueOnce(image(8192, 4095)).mockReturnValueOnce(image(8192, 4097));
    const width = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
    const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
    expect(8192 * (4095 + 4097)).toBe(MAX_PSD_PIXELS);

    await expect(loadPsd(header())).rejects.toThrow('budget');
    // Only the first canvas was ever sized (the second layer is refused first); the failed import then gives it back.
    expect(width.mock.calls).toEqual([[8192], [0]]);
    expect(height.mock.calls).toEqual([[4095], [0]]);
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(1);
  });

  it('accepts the exact cumulative boundary and retains larger declared charges', async () => {
    decoder.readPsd.mockReturnValue({ children: [layer(8192, 8191), layer(8191, 1)] });
    decoder.getLayerImageData.mockReturnValueOnce(image(8192, 8191)).mockReturnValueOnce(image(8191, 1));
    expect(1 + 8192 * 8191 + 8191).toBe(MAX_PSD_PIXELS);
    await expect(loadPsd(header())).resolves.toMatchObject({ size: { width: 1, height: 1 } });

    decoder.getLayerImageData.mockReset();
    decoder.readPsd.mockReturnValue({ children: [layer(8192, 8191), layer(8192, 1)] });
    decoder.getLayerImageData.mockReturnValueOnce(image(1, 1));
    await expect(loadPsd(header())).rejects.toThrow('budget');
    expect(decoder.getLayerImageData).toHaveBeenCalledTimes(1);
  });

  it('preserves ordinary offsets and the transparent empty placeholder', async () => {
    const normal = layer(2, 3, -4, 7);
    const empty = layer(0, 0, 8, 9);
    decoder.readPsd.mockReturnValue({ children: [normal, empty] });
    const raster = image(2, 3, new Uint8ClampedArray(24).fill(17));
    decoder.getLayerImageData.mockReturnValueOnce(raster).mockReturnValueOnce(undefined);

    const result = await loadPsd(header());
    const [a, b] = Object.values(result.layers);
    expect(a.pos).toEqual({ x: -4, y: 7, width: 2, height: 3 });
    expect(b.pos).toEqual({ x: 8, y: 9, width: 1, height: 1 });
    expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 3);
    expect(setPixels).toHaveBeenCalledExactlyOnceWith(raster.data);
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(result.warnings).toContain('"Layer": No raster preview; kept as a transparent 1x1 layer.');
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid decoded width %s before canvas allocation',
    async (width) => {
      decoder.readPsd.mockReturnValue({ children: [layer(1, 1)] });
      decoder.getLayerImageData.mockReturnValue(image(width, 1));
      const setWidth = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
      await expect(loadPsd(header())).rejects.toThrow();
      expect(setWidth).not.toHaveBeenCalled();
    }
  );
});
