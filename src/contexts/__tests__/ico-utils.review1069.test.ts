/**
 * WHERE: src/contexts/__tests__/ico-utils.review1069.test.ts (new file; pure jsdom, no git, no hooks, no files).
 *
 * PEWORK-1069 independent review. Passes at HEAD 77b23dff8. Closes the gaps the mutation run found in the landed
 * 143-test ico-utils.test.ts:
 *  - I44 `assertWithinMaxEdge(width, rawHeight / 2, ...)` -> `(width, rawHeight, ...)` SURVIVED: no landed test opens
 *    a DIB entry taller than 128 rows (header height > 256), so a DIB icon of 129..256 rows (the 256 x 256 one included)
 *    could be refused as "too large" and nothing would notice;
 *  - I49 `colorsUsed || 1 << bitsPerPixel` -> `colorsUsed || 256` SURVIVED: no landed test opens a 1-bpp or 4-bpp DIB
 *    icon whose biClrUsed is 0 (the default for every 16-colour and 2-colour icon);
 *  - the pinned widths stop at 65 and the exact-fit / one-byte-short refusals cover 5 widths; the sweep below walks every
 *    32-bit boundary up to 256 (the format maximum), both for the exact file, for trailing bytes and for one byte short.
 *
 * The builder is deliberately a second, tiny implementation of the layout (ICONDIR, ICONDIRENTRY, BITMAPINFOHEADER,
 * bottom-up XOR rows padded to a DWORD, bottom-up 1-bpp AND rows padded to a DWORD, 1 = transparent). It shares nothing
 * with the landed `buildDib` or the pinned fixtures. The expected pixels are closed-form, never decoded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadIcoFile } from '../ico-utils.ts';
import { imageDataToImage } from '../raster-utils.ts';

// `loadIcoFile` hands the decoded RGBA to `imageDataToImage`; return it as is so the test reads the exact bytes.
vi.mock('../raster-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../raster-utils.ts')>();
  return { ...actual, imageDataToImage: vi.fn((data: unknown) => Promise.resolve(data)) };
});

type Decoded = { data: Uint8ClampedArray; width: number; height: number };
type Bpp = 1 | 4 | 8 | 24 | 32;

const colour = (x: number, y: number): [number, number, number] => [
  (5 * x + 3) & 255,
  (29 * y + 11) & 255,
  (7 * x * y + 19) & 255,
];
const hole = (x: number, y: number, width: number) => (x * x + 3 * y) % 7 === 0 || (x === width - 1 && y === 0);
const paletteColour = (index: number): [number, number, number] => [
  (16 * index) & 255,
  (255 - 16 * index) & 255,
  (37 * index) & 255,
];
const paletteIndex = (x: number, y: number, count: number) => (x + 3 * y) % count;

type BuildOptions = {
  width: number;
  rows: number;
  bpp: Bpp;
  /** biClrUsed as written in the header (0 = the full 1 << bpp palette). Only meaningful for bpp <= 8. */
  biClrUsed?: number;
  /** Bytes appended after the AND mask. */
  trailing?: number;
};

function paletteSize(bpp: Bpp, biClrUsed: number) {
  return bpp <= 8 ? biClrUsed || 1 << bpp : 0;
}

function buildIco({ width, rows, bpp, biClrUsed = 0, trailing = 0 }: BuildOptions): Uint8Array<ArrayBuffer> {
  const count = paletteSize(bpp, biClrUsed);
  const xorStride = ((width * bpp + 31) >> 5) << 2;
  const andStride = ((width + 31) >> 5) << 2;
  const dib = new Uint8Array(new ArrayBuffer(40 + count * 4 + xorStride * rows + andStride * rows + trailing));
  const view = new DataView(dib.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, width, true);
  view.setInt32(8, 2 * rows, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, bpp, true);
  view.setUint32(32, bpp <= 8 ? biClrUsed : 0, true);
  for (let index = 0; index < count; index++) {
    const [r, g, b] = paletteColour(index);
    dib.set([b, g, r, 0], 40 + index * 4);
  }
  const xorStart = 40 + count * 4;
  const andStart = xorStart + xorStride * rows;
  for (let row = 0; row < rows; row++) {
    const y = rows - 1 - row; // file row 0 is the bottom image row
    for (let x = 0; x < width; x++) {
      const at = xorStart + row * xorStride;
      if (bpp === 24 || bpp === 32) {
        const [r, g, b] = colour(x, y);
        const offset = at + x * (bpp / 8);
        dib.set(bpp === 32 ? [b, g, r, hole(x, y, width) ? 0 : 255] : [b, g, r], offset);
      } else {
        const index = paletteIndex(x, y, count);
        if (bpp === 8) dib[at + x] = index;
        else if (bpp === 4) dib[at + (x >> 1)] |= x % 2 === 0 ? index << 4 : index;
        else dib[at + (x >> 3)] |= index << (7 - (x % 8));
      }
      if (hole(x, y, width)) dib[andStart + row * andStride + (x >> 3)] |= 0x80 >> (x % 8);
    }
  }
  const ico = new Uint8Array(new ArrayBuffer(22 + dib.length));
  const iv = new DataView(ico.buffer);
  iv.setUint16(2, 1, true);
  iv.setUint16(4, 1, true);
  ico[6] = width % 256;
  ico[7] = rows % 256;
  iv.setUint32(14, dib.length, true);
  iv.setUint32(18, 22, true);
  ico.set(dib, 22);
  return ico;
}

function expectedRgba({ width, rows, bpp, biClrUsed = 0 }: BuildOptions) {
  const count = paletteSize(bpp, biClrUsed);
  const out: number[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = bpp > 8 ? colour(x, y) : paletteColour(paletteIndex(x, y, count));
      out.push(r, g, b, hole(x, y, width) ? 0 : 255);
    }
  }
  return out;
}

async function decode(ico: Uint8Array<ArrayBuffer>): Promise<Decoded> {
  return (await loadIcoFile(new Blob([ico]))) as unknown as Decoded;
}

/** Drops the last `count` bytes of a one-entry file and declares the shorter payload in its directory. */
function shorten(ico: Uint8Array<ArrayBuffer>, count: number) {
  const short = new Uint8Array(ico.buffer.slice(0, ico.length - count));
  new DataView(short.buffer).setUint32(14, ico.length - 22 - count, true);
  return short;
}

afterEach(() => vi.mocked(imageDataToImage).mockClear());

const BOUNDARY_WIDTHS = [
  1, 2, 7, 8, 9, 15, 16, 17, 24, 25, 31, 32, 33, 63, 64, 65, 95, 96, 97, 127, 128, 129, 191, 192, 193, 223, 224, 225,
  255, 256,
];

describe('DIB icon geometry up to the 256 ceiling (PEWORK-1069 review)', () => {
  // Mutant I44: the ceiling was applied to the doubled header height instead of the picture rows.
  it.each([129, 130, 200, 255, 256])(
    'opens a 33-wide DIB entry of %i rows (header height %i x 2 is above 256)',
    async (rows) => {
      const options: BuildOptions = { width: 33, rows, bpp: 24 };
      const image = await decode(buildIco(options));
      expect([image.width, image.height]).toEqual([33, rows]);
      expect(Array.from(image.data)).toEqual(expectedRgba(options));
    }
  );

  it('opens a 256 x 256 32-bpp DIB entry with exact pixels and mask row placement', async () => {
    const options: BuildOptions = { width: 256, rows: 256, bpp: 32 };
    const image = await decode(buildIco(options));
    expect([image.width, image.height]).toEqual([256, 256]);
    expect(Array.from(image.data)).toEqual(expectedRgba(options));
  });

  it.each([
    { width: 257, rows: 2, bpp: 24 as Bpp },
    { width: 2, rows: 257, bpp: 24 as Bpp },
    { width: 1, rows: 0x3fffffff, bpp: 24 as Bpp },
  ])('refuses a $width x $rows DIB entry as too large without decoding it', async (options) => {
    // The directory byte cannot say 257, so the DIB header carries the real geometry; patch it into a small valid file.
    const ico = buildIco({ width: 1, rows: 1, bpp: 24 });
    const view = new DataView(ico.buffer);
    view.setInt32(22 + 4, options.width, true);
    view.setInt32(22 + 8, 2 * options.rows, true);
    await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow(/too large to open|Invalid ICO file/);
    expect(imageDataToImage).not.toHaveBeenCalled();
  });
});

describe('palette DIB icons that leave biClrUsed at 0 (PEWORK-1069 review)', () => {
  // Mutant I49: `colorsUsed || 256` reads a 256-entry palette for a 2- or 16-colour icon and shifts the pixel data.
  const cases = ([1, 4, 8] as const).flatMap((bpp) =>
    [1, 9, 31, 32, 33, 65].flatMap((width) => [0, 2].map((biClrUsed) => ({ bpp, width, biClrUsed })))
  );
  it.each(cases)(
    '$bpp-bpp, $width wide, biClrUsed $biClrUsed: exact pixels with a DWORD-aligned AND mask',
    async ({ bpp, width, biClrUsed }) => {
      const options: BuildOptions = { width, rows: 3, bpp, biClrUsed };
      const image = await decode(buildIco(options));
      expect(Array.from(image.data)).toEqual(expectedRgba(options));
    }
  );
});

describe('exact fit, trailing bytes and one byte short at every 32-bit boundary (PEWORK-1069 review)', () => {
  it.each(BOUNDARY_WIDTHS)(
    'width %i: exact 24- and 32-bpp files decode, trailing bytes are ignored, one byte short is refused',
    async (width) => {
      for (const bpp of [24, 32] as const) {
        const options: BuildOptions = { width, rows: 2, bpp };
        const exact = buildIco(options);
        expect(Array.from((await decode(exact)).data), `${bpp}-bpp exact`).toEqual(expectedRgba(options));
        for (const trailing of [1, 4, 100]) {
          const padded = buildIco({ ...options, trailing });
          expect(Array.from((await decode(padded)).data), `${bpp}-bpp +${trailing}`).toEqual(expectedRgba(options));
        }
        await expect(loadIcoFile(new Blob([shorten(exact, 1)])), `${bpp}-bpp one byte short`).rejects.toThrow(
          'Invalid ICO file'
        );
      }
    }
  );

  it.each([1, 4, 8] as const)(
    '%i-bpp: one byte short of the DWORD-aligned mask is refused at a boundary width',
    async (bpp) => {
      for (const width of [1, 31, 32, 33, 64, 65]) {
        const exact = buildIco({ width, rows: 2, bpp });
        await expect(decode(exact)).resolves.toMatchObject({ width, height: 2 });
        await expect(loadIcoFile(new Blob([shorten(exact, 1)])), `width ${width}`).rejects.toThrow('Invalid ICO file');
      }
    }
  );
});

describe('hostile DIB headers are refused before any pixel work (PEWORK-1069 review)', () => {
  function withHeader(fields: { width?: number; height?: number; bpp?: number; colorsUsed?: number }) {
    const ico = buildIco({ width: 9, rows: 2, bpp: 8, biClrUsed: 4 });
    const view = new DataView(ico.buffer);
    if (fields.width !== undefined) view.setInt32(22 + 4, fields.width, true);
    if (fields.height !== undefined) view.setInt32(22 + 8, fields.height, true);
    if (fields.bpp !== undefined) view.setUint16(22 + 14, fields.bpp, true);
    if (fields.colorsUsed !== undefined) view.setUint32(22 + 32, fields.colorsUsed, true);
    return ico;
  }

  it.each([
    { name: 'width 0x7fffffff', fields: { width: 0x7fffffff }, message: /too large to open/ },
    { name: 'width 65536', fields: { width: 65536 }, message: /too large to open/ },
    { name: 'height 0x7ffffffe', fields: { height: 0x7ffffffe }, message: /too large to open/ },
    { name: 'width 0', fields: { width: 0 }, message: /Invalid ICO bitmap dimensions/ },
    { name: 'width negative', fields: { width: -4 }, message: /Invalid ICO bitmap dimensions/ },
    { name: 'height 0', fields: { height: 0 }, message: /Invalid ICO bitmap dimensions/ },
    { name: 'height odd (no XOR + AND doubling)', fields: { height: 3 }, message: /Invalid ICO bitmap dimensions/ },
    { name: 'height negative (top-down)', fields: { height: -4 }, message: /Invalid ICO bitmap dimensions/ },
    { name: 'biClrUsed 0xffffffff', fields: { colorsUsed: 0xffffffff }, message: /Invalid ICO file/ },
    {
      name: 'bpp 65535 (a row budget far beyond the data)',
      fields: { bpp: 65535, colorsUsed: 0 },
      message: /Invalid ICO file/,
    },
  ])('$name', async ({ fields, message }) => {
    await expect(loadIcoFile(new Blob([withHeader(fields)]))).rejects.toThrow(message);
    expect(imageDataToImage).not.toHaveBeenCalled();
  });

  it('a header that claims twice the rows the file holds (XOR + AND doubling lie) is refused as short', async () => {
    const ico = buildIco({ width: 9, rows: 2, bpp: 24 });
    new DataView(ico.buffer).setInt32(22 + 8, 8, true); // claims 4 rows; the file holds 2
    await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow('Invalid ICO file');
  });
});
