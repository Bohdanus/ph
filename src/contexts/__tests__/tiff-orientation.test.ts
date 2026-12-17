import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadTiffFile } from '../tiff-utils.ts';

/**
 * TIFF Orientation (tag 274) through the real `utif` decoder and real bytes: no mock of the codec.
 *
 * The stored image is 2 wide and 3 tall, six distinct RGBA pixels A..F with different alphas:
 *
 *     A B
 *     C D
 *     E F
 *
 * Each expected grid below is written out by hand from the TIFF 6.0 definition of the eight values (where the stored
 * row 0 and column 0 sit in the visual image), not computed with the mapping the decoder uses.
 */

const PIXELS: Record<string, number[]> = {
  A: [10, 20, 200, 255],
  B: [40, 70, 190, 220],
  C: [70, 120, 180, 190],
  D: [100, 170, 170, 160],
  E: [130, 220, 160, 130],
  F: [160, 30, 150, 100],
};
const STORED = ['A', 'B', 'C', 'D', 'E', 'F'];
const [WIDTH, HEIGHT] = [2, 3];

function u16(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function u32(bytes: Uint8Array, offset: number, value: number) {
  u16(bytes, offset, value & 0xffff);
  u16(bytes, offset + 2, value >>> 16);
}

/** A little-endian, uncompressed, one-strip RGBA (unassociated alpha) TIFF. `orientation` is the raw 4-byte value field. */
function rgbaTiff(width: number, height: number, names: string[], orientation?: { count: number; value: number }) {
  const entryCount = orientation ? 11 : 10;
  const ifdSize = 2 + entryCount * 12 + 4;
  const bitsOffset = 8 + ifdSize;
  const stripOffset = bitsOffset + 8;
  const stripLength = width * height * 4;
  const bytes = new Uint8Array(stripOffset + stripLength);
  bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  u16(bytes, 8, entryCount);
  // [tag, type (3 SHORT, 4 LONG), count, value field]; sorted by tag, as the format requires.
  const entries: Array<[number, number, number, number]> = [
    [256, 3, 1, width],
    [257, 3, 1, height],
    [258, 3, 4, bitsOffset],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, stripOffset],
    ...(orientation
      ? ([[274, 3, orientation.count, orientation.value]] as Array<[number, number, number, number]>)
      : []),
    [277, 3, 1, 4],
    [278, 3, 1, height],
    [279, 4, 1, stripLength],
    [338, 3, 1, 2],
  ];
  entries.forEach(([tag, type, count, value], index) => {
    const offset = 10 + index * 12;
    u16(bytes, offset, tag);
    u16(bytes, offset + 2, type);
    u32(bytes, offset + 4, count);
    u32(bytes, offset + 8, value);
  });
  u32(bytes, 10 + entryCount * 12, 0);
  [8, 8, 8, 8].forEach((bits, index) => u16(bytes, bitsOffset + index * 2, bits));
  names.forEach((name, index) => bytes.set(PIXELS[name], stripOffset + index * 4));
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'image/tiff' });
}

let imageStub: HTMLImageElement | null = null;
let putImageData: ReturnType<typeof vi.fn<(imageData: ImageData) => void>>;

class ImageStub {
  onload: HTMLImageElement['onload'] = null;
  onerror: HTMLImageElement['onerror'] = null;
  src = '';
  constructor() {
    imageStub = this as unknown as HTMLImageElement;
  }
}

function installImageHarness() {
  imageStub = null;
  putImageData = vi.fn<(imageData: ImageData) => void>();
  vi.stubGlobal('Image', ImageStub);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    }),
    putImageData,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    setTimeout(() => callback(new Blob(['decoded'], { type: 'image/png' })), 0);
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
}

/** The raster `loadTiffFile` hands to the canvas, as rows of pixel names (a pixel that is none of A..F reads '?'). */
async function decodedGrid(blob: Blob) {
  installImageHarness();
  const pending = loadTiffFile(blob);
  await vi.waitFor(() => expect(imageStub).not.toBeNull());
  imageStub!.onload!.call(imageStub!, new Event('load'));
  await expect(pending).resolves.toBe(imageStub);
  const { width, height, data } = putImageData.mock.calls[0][0];
  const name = (pixel: number[]) =>
    Object.entries(PIXELS).find(([, value]) => value.every((channel, index) => channel === pixel[index]))?.[0] ?? '?';
  const rows: string[][] = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(
      Array.from({ length: width }, (_, x) =>
        name(Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 4)))
      )
    );
  }
  return { width, height, rows: rows.map((row) => row.join('')) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('loadTiffFile honours the Orientation tag', () => {
  // value -> [visual width, visual height, rows]
  const expected: Record<number, [number, number, string[]]> = {
    1: [2, 3, ['AB', 'CD', 'EF']],
    2: [2, 3, ['BA', 'DC', 'FE']],
    3: [2, 3, ['FE', 'DC', 'BA']],
    4: [2, 3, ['EF', 'CD', 'AB']],
    5: [3, 2, ['ACE', 'BDF']],
    6: [3, 2, ['ECA', 'FDB']],
    7: [3, 2, ['FDB', 'ECA']],
    8: [3, 2, ['BDF', 'ACE']],
  };

  it.each(Object.keys(expected).map(Number))('orientation %i', async (value) => {
    const [width, height, rows] = expected[value];
    const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, { count: 1, value }));
    expect({ width: decoded.width, height: decoded.height, rows: decoded.rows }).toEqual({ width, height, rows });
  });

  it('keeps each pixel whole: all four channels, straight alpha included, travel together', async () => {
    const { width, rows } = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, { count: 1, value: 6 }));
    // A '?' would mean a pixel whose channels were mixed with a neighbour's or whose alpha was premultiplied.
    expect(rows.join('')).not.toContain('?');
    expect(width).toBe(3);
  });

  it('a file with no Orientation tag decodes exactly as before: stored size, stored order', async () => {
    const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED));
    expect(decoded).toEqual({ width: 2, height: 3, rows: ['AB', 'CD', 'EF'] });
  });

  it.each([
    ['zero', { count: 1, value: 0 }],
    ['nine', { count: 1, value: 9 }],
    ['65535', { count: 1, value: 65535 }],
    ['two values (6 and 6)', { count: 2, value: 6 | (6 << 16) }],
  ])(
    'an unusable Orientation (%s) reads as the stored orientation instead of refusing the file',
    async (_name, tag) => {
      const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, tag));
      expect(decoded).toEqual({ width: 2, height: 3, rows: ['AB', 'CD', 'EF'] });
    }
  );
});
