/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1115 (6c8189ab3) and PEWORK-1136 (4b6c1de09).
 *
 * Boundary pins the landed tests leave open. Mutants this kills (ids are the review's):
 *   PH10 grayscale refused, PH17 height ceiling +1, PH18 pixel ceiling > -> >=,
 *   PC02 negative-extent guard || -> &&, PC03 declared-bounds validateSize dropped,
 *   PC04 declared charge loses the 1px placeholder minimum (a zero-width, tall layer is charged its height).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd, validatePsdHeader } from '../psd-utils.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';

const decoder = vi.hoisted(() => ({
  readPsd: vi.fn(),
  getLayerImageData: vi.fn(),
  getCompositeImageData: vi.fn(),
}));
vi.mock('ag-psd', () => decoder);

function header(width = 1, height = 1, mode = 3) {
  const bytes = new ArrayBuffer(26);
  const view = new DataView(bytes);
  view.setUint32(0, 0x38425053);
  view.setUint16(4, 1);
  view.setUint32(14, height);
  view.setUint32(18, width);
  view.setUint16(22, 8);
  view.setUint16(24, mode);
  return bytes;
}

describe('validatePsdHeader: dimension and colour-mode boundaries', () => {
  it('accepts grayscale (mode 1) and RGB (mode 3), refuses bitmap, indexed, CMYK', () => {
    expect(validatePsdHeader(header(2, 3, 1))).toEqual({ width: 2, height: 3 });
    expect(validatePsdHeader(header(2, 3, 3))).toEqual({ width: 2, height: 3 });
    for (const mode of [0, 2, 4, 9]) {
      expect(() => validatePsdHeader(header(2, 3, mode)), `mode ${mode}`).toThrow(
        'Only RGB and grayscale PSD documents are supported'
      );
    }
  });

  it('accepts exactly 64 Mi pixels and refuses one more row', () => {
    expect(8192 * 8192).toBe(MAX_PSD_PIXELS);
    expect(validatePsdHeader(header(8192, 8192))).toEqual({ width: 8192, height: 8192 });
    expect(() => validatePsdHeader(header(8192, 8193))).toThrow('Unsupported PSD dimensions');
  });

  it('allows 30000 and refuses 30001 on either axis when the area is small', () => {
    expect(validatePsdHeader(header(1, 30000))).toEqual({ width: 1, height: 30000 });
    expect(validatePsdHeader(header(30000, 1))).toEqual({ width: 30000, height: 1 });
    expect(() => validatePsdHeader(header(1, 30001))).toThrow('Unsupported PSD dimensions');
    expect(() => validatePsdHeader(header(30001, 1))).toThrow('Unsupported PSD dimensions');
  });
});

describe('loadPsd layer charge: declared bounds', () => {
  let putImageData: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    decoder.getLayerImageData.mockReset();
    putImageData = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData: vi.fn(() => ({ data: { set: vi.fn() } })),
      putImageData,
    } as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => vi.restoreAllMocks());

  const layer = (left: number, top: number, right: number, bottom: number) => ({
    name: 'Layer',
    left,
    top,
    right,
    bottom,
  });
  const raster = (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(4) });

  it('refuses a layer whose right edge is left of its left edge, even when its height is fine', async () => {
    decoder.readPsd.mockReturnValue({ children: [layer(5, 0, 2, 3)] });
    await expect(loadPsd(header())).rejects.toThrow('Invalid PSD layer dimensions: Layer');
    expect(decoder.getLayerImageData).not.toHaveBeenCalled();
  });

  it('refuses a layer whose bottom edge is above its top edge, even when its width is fine', async () => {
    decoder.readPsd.mockReturnValue({ children: [layer(0, 5, 3, 2)] });
    await expect(loadPsd(header())).rejects.toThrow('Invalid PSD layer dimensions: Layer');
    expect(decoder.getLayerImageData).not.toHaveBeenCalled();
  });

  it('refuses an oversized declared layer before asking the decoder for its raster', async () => {
    decoder.readPsd.mockReturnValue({ children: [layer(0, 0, 30001, 1)] });
    await expect(loadPsd(header())).rejects.toThrow('Unsupported PSD dimensions');
    expect(decoder.getLayerImageData).not.toHaveBeenCalled();
  });

  it('charges a zero-width layer for the 1px placeholder minimum on the axis it does have', async () => {
    // document 1 + layer A (8192 x 8191) + an empty-width layer 8191 rows tall = exactly the budget
    const a = layer(0, 0, 8192, 8191);
    const emptyWidth = (rows: number) => layer(3, 0, 3, rows);
    expect(1 + 8192 * 8191 + 8191).toBe(MAX_PSD_PIXELS);

    decoder.readPsd.mockReturnValue({ children: [a, emptyWidth(8191)] });
    decoder.getLayerImageData.mockReturnValueOnce(raster(8192, 8191)).mockReturnValueOnce(undefined);
    await expect(loadPsd(header())).resolves.toMatchObject({ size: { width: 1, height: 1 } });

    decoder.getLayerImageData.mockReset();
    decoder.readPsd.mockReturnValue({ children: [a, emptyWidth(8192)] });
    decoder.getLayerImageData.mockReturnValueOnce(raster(8192, 8191)).mockReturnValueOnce(undefined);
    await expect(loadPsd(header())).rejects.toThrow('64 megapixel total raster budget');
  });
});
