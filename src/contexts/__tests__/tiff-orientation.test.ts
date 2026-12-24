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

interface TiffOptions {
  bigEndian?: boolean;
  /** One strip per row (RowsPerStrip 1) instead of a single strip. */
  perRowStrips?: boolean;
}

/** The Orientation entry: `type` 1 BYTE, 3 SHORT, 4 LONG; `count` > 1 writes `value` as the raw 4-byte field (little-endian only). */
interface OrientationTag {
  type?: 1 | 3 | 4;
  count: number;
  value: number;
}

/**
 * An uncompressed RGBA (unassociated alpha) TIFF. Values that fit the 4-byte field are stored inline in the width of
 * their type, larger ones as an offset, as the format requires.
 */
function rgbaTiff(
  width: number,
  height: number,
  names: string[],
  orientation?: OrientationTag,
  { bigEndian = false, perRowStrips = false }: TiffOptions = {}
) {
  const u16 = (bytes: Uint8Array, offset: number, value: number) => {
    bytes[offset + (bigEndian ? 1 : 0)] = value & 0xff;
    bytes[offset + (bigEndian ? 0 : 1)] = (value >>> 8) & 0xff;
  };
  const u32 = (bytes: Uint8Array, offset: number, value: number) => {
    u16(bytes, offset + (bigEndian ? 2 : 0), value & 0xffff);
    u16(bytes, offset + (bigEndian ? 0 : 2), value >>> 16);
  };
  const strips = perRowStrips ? height : 1;
  const entryCount = orientation ? 11 : 10;
  const ifdSize = 2 + entryCount * 12 + 4;
  const bitsOffset = 8 + ifdSize;
  const offsetsArray = bitsOffset + 8;
  const countsArray = offsetsArray + (strips > 1 ? strips * 4 : 0);
  const dataOffset = countsArray + (strips > 1 ? strips * 4 : 0);
  const rowBytes = width * 4;
  const bytes = new Uint8Array(dataOffset + rowBytes * height);
  bytes.set(bigEndian ? [0x4d, 0x4d, 0, 42, 0, 0, 0, 8] : [0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  u16(bytes, 8, entryCount);
  // [tag, type (1 BYTE, 3 SHORT, 4 LONG), count, value or offset]; sorted by tag, as the format requires.
  const entries: Array<[number, number, number, number]> = [
    [256, 3, 1, width],
    [257, 3, 1, height],
    [258, 3, 4, bitsOffset],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, strips, strips > 1 ? offsetsArray : dataOffset],
    ...(orientation ? ([[274, orientation.type ?? 3, orientation.count, orientation.value]] as typeof entries) : []),
    [277, 3, 1, 4],
    [278, 3, 1, perRowStrips ? 1 : height],
    [279, 4, strips, strips > 1 ? countsArray : rowBytes * height],
    [338, 3, 1, 2],
  ];
  const typeSize: Record<number, number> = { 1: 1, 3: 2, 4: 4 };
  entries.forEach(([tag, type, count, value], index) => {
    const offset = 10 + index * 12;
    u16(bytes, offset, tag);
    u16(bytes, offset + 2, type);
    u32(bytes, offset + 4, count);
    const field = offset + 8;
    if (typeSize[type] * count > 4) u32(bytes, field, value);
    else if (count > 1)
      u32(bytes, field, value); // raw field, e.g. two SHORTs (little-endian tests only)
    else if (type === 1) bytes[field] = value;
    else if (type === 3) u16(bytes, field, value);
    else u32(bytes, field, value);
  });
  u32(bytes, 10 + entryCount * 12, 0);
  [8, 8, 8, 8].forEach((bits, index) => u16(bytes, bitsOffset + index * 2, bits));
  if (strips > 1) {
    for (let row = 0; row < strips; row += 1) {
      u32(bytes, offsetsArray + row * 4, dataOffset + row * rowBytes);
      u32(bytes, countsArray + row * 4, rowBytes);
    }
  }
  names.forEach((name, index) => bytes.set(PIXELS[name], dataOffset + index * 4));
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

describe('loadTiffFile orientation across file layouts', () => {
  const expected: Record<number, string[]> = {
    1: ['AB', 'CD', 'EF'],
    2: ['BA', 'DC', 'FE'],
    3: ['FE', 'DC', 'BA'],
    4: ['EF', 'CD', 'AB'],
    5: ['ACE', 'BDF'],
    6: ['ECA', 'FDB'],
    7: ['FDB', 'ECA'],
    8: ['BDF', 'ACE'],
  };

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('big-endian file, SHORT tag: orientation %i', async (value) => {
    const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, { count: 1, value }, { bigEndian: true }));
    expect(decoded.rows).toEqual(expected[value]);
  });

  it.each([
    ['little-endian BYTE', { type: 1 as const }, false],
    ['little-endian LONG', { type: 4 as const }, false],
    ['big-endian BYTE', { type: 1 as const }, true],
    ['big-endian LONG', { type: 4 as const }, true],
  ])('%s Orientation tag is read the same as SHORT', async (_name, { type }, bigEndian) => {
    for (const value of [3, 6, 8]) {
      const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, { type, count: 1, value }, { bigEndian }));
      expect(decoded.rows).toEqual(expected[value]);
    }
  });

  it.each([5, 6, 7, 8])('one strip per row (multi-strip), orientation %i', async (value) => {
    const decoded = await decodedGrid(rgbaTiff(WIDTH, HEIGHT, STORED, { count: 1, value }, { perRowStrips: true }));
    expect(decoded.rows).toEqual(expected[value]);
  });

  it('multi-strip and big-endian together still decode an untagged file in stored order', async () => {
    const decoded = await decodedGrid(
      rgbaTiff(WIDTH, HEIGHT, STORED, undefined, { bigEndian: true, perRowStrips: true })
    );
    expect(decoded).toEqual({ width: 2, height: 3, rows: ['AB', 'CD', 'EF'] });
  });

  // Single-row and single-column images: the quarter-turn values must still swap width and height.
  it.each([
    // [orientation, stored width, stored height, stored names, visual rows]
    [6, 3, 1, 'ABC', ['A', 'B', 'C']],
    [8, 3, 1, 'ABC', ['C', 'B', 'A']],
    [6, 1, 3, 'ACE', ['ECA']],
    [8, 1, 3, 'ACE', ['ACE']],
    [5, 1, 3, 'ACE', ['ACE']],
    [7, 3, 1, 'ABC', ['C', 'B', 'A']],
    [2, 1, 3, 'ACE', ['A', 'C', 'E']],
    [4, 3, 1, 'ABC', ['ABC']],
  ])('orientation %i on a stored %ix%i image (%s)', async (value, width, height, names, rows) => {
    const decoded = await decodedGrid(rgbaTiff(width, height, [...names], { count: 1, value }));
    expect(decoded.rows).toEqual(rows);
    expect({ width: decoded.width, height: decoded.height }).toEqual({ width: rows[0].length, height: rows.length });
  });
});
describe('loadTiffFile orientation when the platform wraps ImageData', () => {
  const wrapped: object[] = [];

  /** The browsers' ImageData constructor in miniature: views the array it is given, refuses a size that does not fit it. */
  class WrappingImageData {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      if (!(data instanceof Uint8ClampedArray) || data.length === 0 || data.length !== width * height * 4) {
        throw new RangeError('The array does not fit the size.');
      }
      this.data = data;
      this.width = width;
      this.height = height;
      wrapped.push(this);
    }
  }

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

  const decodeWrapped = async (blob: Blob) => {
    wrapped.length = 0;
    vi.stubGlobal('ImageData', WrappingImageData);
    const decoded = await decodedGrid(blob);
    return { decoded, put: putImageData.mock.calls[0] };
  };

  it('views only an unrotated raster in place; every quarter turn and mirror still gets its own oriented raster', async () => {
    for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const [width, height, rows] = expected[value];
      const { decoded, put } = await decodeWrapped(rgbaTiff(WIDTH, HEIGHT, STORED, { count: 1, value }));
      expect({ value, width: decoded.width, height: decoded.height, rows: decoded.rows }).toEqual({
        value,
        width,
        height,
        rows,
      });
      expect({ value, viewed: put[0] instanceof WrappingImageData, built: wrapped.length }).toEqual({
        value,
        viewed: value === 1,
        built: value === 1 ? 1 : 0,
      });
      expect(put.slice(1)).toEqual([0, 0]);
    }
  });

  it.each([
    ['no Orientation tag', undefined],
    ['zero', { count: 1, value: 0 }],
    ['nine', { count: 1, value: 9 }],
    ['65535', { count: 1, value: 65535 }],
    ['two values (6 and 6)', { count: 2, value: 6 | (6 << 16) }],
  ])('%s reads as the stored orientation and is viewed in place', async (_name, tag) => {
    const { decoded, put } = await decodeWrapped(rgbaTiff(WIDTH, HEIGHT, STORED, tag));
    expect(decoded).toEqual({ width: 2, height: 3, rows: ['AB', 'CD', 'EF'] });
    expect(put[0]).toBeInstanceOf(WrappingImageData);
    expect(wrapped).toHaveLength(1);
    expect(put.slice(1)).toEqual([0, 0]);
  });
});
