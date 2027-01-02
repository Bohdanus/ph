import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeIco, loadIcoFile } from '../ico-utils.ts';
import { icoFixture, type IcoFixtureName } from './fixtures/ico-dib-fixtures.ts';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * A PNG whose IHDR chunk carries a real geometry, so `loadIcoFile`'s pre-decode check has something
 * to read: 8 signature bytes, a 4-byte chunk length, the `IHDR` type, then the two 4-byte
 * big-endian dimensions. The rest of the payload is filler — nothing decodes these bytes in jsdom,
 * and the point of the check is that it never gets that far.
 */
function pngOf(width: number, height: number) {
  const bytes = new Uint8Array(32);
  bytes.set(PNG_SIGNATURE, 0);
  new DataView(bytes.buffer).setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // 'IHDR'
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
const ICO_HEADER_SIZE = 6;
const ICO_DIRECTORY_ENTRY_SIZE = 16;

type StubImage = HTMLImageElement;

let imageStub: StubImage | null = null;
let putImageData: ReturnType<typeof vi.fn<(imageData: ImageData) => void>>;

function recordImage(image: StubImage) {
  imageStub = image;
}

class ImageStub {
  onload: HTMLImageElement['onload'] = null;
  onerror: HTMLImageElement['onerror'] = null;
  src = '';
  /**
   * A real decode always reports a positive natural size, and the ICO fixtures below are declared
   * as 4×4 entries, so that is the default. A stub that left these `undefined` would be refused by
   * `assertWithinMaxEdge`'s integer test — which is the point: the PNG branch reads its geometry
   * from here, so the stub has to answer with one.
   */
  naturalWidth = 4;
  naturalHeight = 4;
  constructor() {
    recordImage(this as unknown as HTMLImageElement);
  }
}

/**
 * `loadIcoFile` funnels both container branches through `raster-utils.imageDataToImage`,
 * which needs a pixel-capable canvas context, `toDataURL` and an `Image` that fires
 * `onload`. jsdom supplies none of them, so the harness observes the exact `ImageData`
 * the decoder produced instead of re-deriving it from the fixture.
 */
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
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,decoded');
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Drives a PNG entry all the way through the browser: `loadIcoFile` cannot settle until `onload`
 * fires, and the geometry it then reports has to be in place *before* that, because the ceiling is
 * read off the element rather than off the container.
 */
async function resolvePngIco(
  ico: Uint8Array<ArrayBuffer>,
  naturalWidth: number | undefined,
  naturalHeight: number | undefined
): Promise<HTMLImageElement> {
  const pending = loadIcoFile(new Blob([ico]));
  await vi.waitFor(() => expect(imageStub).not.toBeNull());
  Object.assign(imageStub!, { naturalWidth, naturalHeight });
  imageStub!.onload!.call(imageStub!, new Event('load'));
  return pending;
}

async function resolveIco(ico: Uint8Array<ArrayBuffer>): Promise<HTMLImageElement> {
  const pending = loadIcoFile(new Blob([ico]));
  await vi.waitFor(() => expect(imageStub).not.toBeNull());
  imageStub!.onload!.call(imageStub!, new Event('load'));
  return pending;
}

async function decodeIco(ico: Uint8Array<ArrayBuffer>): Promise<ImageData> {
  await resolveIco(ico);
  expect(putImageData).toHaveBeenCalledTimes(1);
  return putImageData.mock.calls[0][0];
}

type IconRow = { rgba: number[]; indices?: number[]; transparent?: boolean[] };

/** Builds the DIB payload that sits inside a single ICO directory entry. */
function buildDib(options: {
  width: number;
  height: number;
  rows: IconRow[];
  bitsPerPixel?: number;
  compression?: number;
  dibSize?: number;
  maskBytes?: number;
  colorsUsed?: number;
  palette?: number[][];
  masks?: number[];
  /** Bytes of slack after the AND mask, so an entry is long enough for a wider mask block. */
  trailingBytes?: number;
}): Uint8Array<ArrayBuffer> {
  const { width, height, rows } = options;
  const bitsPerPixel = options.bitsPerPixel ?? 32;
  const compression = options.compression ?? 0;
  const dibSize = options.dibSize ?? 40;
  const maskBytes = options.maskBytes ?? 0;
  const palette = options.palette ?? [];
  const colorsUsed = options.colorsUsed ?? (bitsPerPixel <= 8 ? 1 << bitsPerPixel : 0);
  const trailingBytes = options.trailingBytes ?? 0;
  const pixelDataOffset = dibSize + maskBytes + colorsUsed * 4;
  const rowStride = Math.ceil((width * bitsPerPixel) / 32) * 4;
  // A 1-bpp row padded to a DWORD (PEWORK-1069). This helper used to share the decoder's old
  // `Math.ceil(width / 8) * 4`, so every fixture wider than 8 pixels confirmed the bug rather than the
  // format; the pinned files in `fixtures/ico-dib-fixtures.ts` check this layout from outside the repo.
  const maskStride = Math.ceil(width / 32) * 4;
  const buffer = new ArrayBuffer(pixelDataOffset + rowStride * height + maskStride * height + trailingBytes);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint32(0, dibSize, true);
  view.setInt32(4, width, true);
  view.setInt32(8, height * 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, bitsPerPixel, true);
  view.setUint32(16, compression, true);
  view.setUint32(20, rowStride * height, true);
  view.setUint32(24, 2835, true);
  view.setUint32(28, 2835, true);
  view.setUint32(32, options.colorsUsed ?? 0, true);

  if (maskBytes >= 12 || dibSize >= 52) {
    const masks = options.masks ?? [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000];
    view.setUint32(40, masks[0], true);
    view.setUint32(44, masks[1], true);
    view.setUint32(48, masks[2], true);
    if (maskBytes >= 16 || dibSize >= 56) view.setUint32(52, masks[3], true);
  }

  palette.forEach((color, index) => {
    const at = dibSize + maskBytes + index * 4;
    bytes[at] = color[2];
    bytes[at + 1] = color[1];
    bytes[at + 2] = color[0];
    bytes[at + 3] = 0;
  });

  for (let y = 0; y < height; y++) {
    const row = rows[height - 1 - y];
    for (let x = 0; x < width; x++) {
      const at = pixelDataOffset + y * rowStride;
      const source = x * 4;
      if (bitsPerPixel >= 24) {
        const pixel = bitsPerPixel === 32 ? x * 4 : x * 3;
        bytes[at + pixel] = row.rgba[source + 2];
        bytes[at + pixel + 1] = row.rgba[source + 1];
        bytes[at + pixel + 2] = row.rgba[source];
        if (bitsPerPixel === 32) bytes[at + pixel + 3] = row.rgba[source + 3];
      } else if (bitsPerPixel === 16) {
        view.setUint16(
          at + x * 2,
          ((row.rgba[source] >> 3) << 10) | ((row.rgba[source + 1] >> 3) << 5) | (row.rgba[source + 2] >> 3),
          true
        );
      } else if (bitsPerPixel === 8) {
        bytes[at + x] = row.indices![x];
      } else if (bitsPerPixel === 4) {
        bytes[at + Math.floor(x / 2)] |= (row.indices![x] & 0x0f) << (x % 2 === 0 ? 4 : 0);
      } else {
        bytes[at + Math.floor(x / 8)] |= (row.indices![x] & 1) << (7 - (x % 8));
      }
    }
  }

  for (let y = 0; y < height; y++) {
    const row = rows[height - 1 - y];
    for (let x = 0; x < width; x++) {
      if (row.transparent?.[x]) {
        bytes[pixelDataOffset + rowStride * height + y * maskStride + Math.floor(x / 8)] |= 0x80 >> (x % 8);
      }
    }
  }

  return bytes;
}

function buildIco(
  entries: { width: number; height: number; data: Uint8Array<ArrayBuffer> }[]
): Uint8Array<ArrayBuffer> {
  const offsets: number[] = [];
  let total = ICO_HEADER_SIZE + entries.length * ICO_DIRECTORY_ENTRY_SIZE;
  for (const entry of entries) {
    offsets.push(total);
    total += entry.data.length;
  }
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);
  entries.forEach((entry, index) => {
    const at = ICO_HEADER_SIZE + index * ICO_DIRECTORY_ENTRY_SIZE;
    bytes[at] = entry.width % 256;
    bytes[at + 1] = entry.height % 256;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, 32, true);
    view.setUint32(at + 8, entry.data.length, true);
    view.setUint32(at + 12, offsets[index], true);
    bytes.set(entry.data, offsets[index]);
  });
  return bytes;
}

function trackedBlob(bytes: Uint8Array<ArrayBuffer>, beforeRead?: (readNumber: number) => Promise<void> | void) {
  const reads: { start: number; end: number }[] = [];

  function instrument(blob: Blob, start: number, end: number): Blob {
    const nativeSlice = blob.slice.bind(blob);
    const nativeArrayBuffer = blob.arrayBuffer.bind(blob);
    Object.defineProperty(blob, 'slice', {
      configurable: true,
      value: (sliceStart = 0, sliceEnd = blob.size, contentType = '') => {
        const from = sliceStart < 0 ? Math.max(blob.size + sliceStart, 0) : Math.min(sliceStart, blob.size);
        const to = sliceEnd < 0 ? Math.max(blob.size + sliceEnd, 0) : Math.min(sliceEnd, blob.size);
        const boundedEnd = Math.max(from, to);
        return instrument(nativeSlice(sliceStart, sliceEnd, contentType), start + from, start + boundedEnd);
      },
    });
    Object.defineProperty(blob, 'arrayBuffer', {
      configurable: true,
      value: async () => {
        reads.push({ start, end });
        if (beforeRead) await beforeRead(reads.length);
        return nativeArrayBuffer();
      },
    });
    return blob;
  }

  return {
    blob: instrument(new Blob([bytes]), 0, bytes.byteLength),
    reads,
  };
}

function icon(dib: Uint8Array<ArrayBuffer>, width: number, height: number) {
  return buildIco([{ width, height, data: dib }]);
}

function canvasOf(width: number, height: number, png = new Blob(['png'], { type: 'image/png' })) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(png));
  return canvas;
}

describe('ICO encoding', () => {
  it('embeds the canvas PNG in an ICO container', async () => {
    const png = new Blob(['png'], { type: 'image/png' });
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 24;
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(png));

    const blob = await encodeIco(canvas);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);

    expect(blob.type).toBe('image/x-icon');
    expect(view.getUint16(0, true)).toBe(0);
    expect(view.getUint16(2, true)).toBe(1);
    expect(view.getUint16(4, true)).toBe(1);
    expect(bytes[6]).toBe(32);
    expect(bytes[7]).toBe(24);
    expect(view.getUint32(14, true)).toBe(3);
    expect(view.getUint32(18, true)).toBe(22);
    expect([...bytes.slice(22)]).toEqual([112, 110, 103]);
  });

  // PEWORK-2263: the PNG is a part of the file, not a copy made through an ArrayBuffer.
  it('encodes once and does not read the PNG bytes', async () => {
    const png = new Blob(['png'], { type: 'image/png' });
    const read = vi.fn();
    Object.defineProperty(png, 'arrayBuffer', { configurable: true, value: read });
    const canvas = canvasOf(1, 1, png);

    const blob = await encodeIco(canvas);

    expect(canvas.toBlob).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(blob.size).toBe(ICO_HEADER_SIZE + ICO_DIRECTORY_ENTRY_SIZE + png.size);
  });

  it('stores a zero dimension byte for the 256 pixel ICO maximum', async () => {
    const blob = await encodeIco(canvasOf(256, 256));
    const bytes = new Uint8Array(await blob.arrayBuffer());

    expect(bytes[6]).toBe(0);
    expect(bytes[7]).toBe(0);
    expect(new DataView(bytes.buffer).getUint32(18, true)).toBe(ICO_HEADER_SIZE + ICO_DIRECTORY_ENTRY_SIZE);
  });

  it.each([
    { width: 257, height: 1 },
    { width: 1, height: 257 },
    { width: 512, height: 512 },
  ])('rejects a $width x $height canvas', async ({ width, height }) => {
    await expect(encodeIco(canvasOf(width, height))).rejects.toThrow('ICO dimensions cannot exceed 256 pixels');
  });

  it.each([
    { width: 0, height: 1 },
    { width: 1, height: 0 },
  ])('rejects a degenerate $width x $height canvas', async ({ width, height }) => {
    // A zero axis is not an over-large one, so it gets its own message: "cannot exceed 256
    // pixels" is false of a 0-pixel-wide canvas and tells the reader nothing about which half of
    // the guard fired.
    await expect(encodeIco(canvasOf(width, height))).rejects.toThrow(
      `ICO image has invalid dimensions to save (${width}×${height})`
    );
  });

  it.each([
    { width: 257, height: 1 },
    { width: 1, height: 257 },
    { width: 10000, height: 10000 },
  ])('refuses a $width x $height canvas without PNG-encoding it first', async ({ width, height }) => {
    // `canvasToPngBlob` rasterises the whole canvas through `toBlob`, so a guard that runs after
    // it has already paid for — and allocated — the encode of a raster it is about to refuse. On
    // the 10000×10000 case that is a full PNG encode of 400 MP before the throw.
    const png = new Blob(['png'], { type: 'image/png' });
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const toBlob = vi.fn().mockImplementation((callback: BlobCallback) => callback(png));
    vi.spyOn(canvas, 'toBlob').mockImplementation(toBlob);

    await expect(encodeIco(canvas)).rejects.toThrow('ICO dimensions cannot exceed 256 pixels');
    expect(toBlob).not.toHaveBeenCalled();
  });
});

describe('ICO decoding of 32-bit DIB entries', () => {
  /** Two rows of four distinct pixels, with an AND-mask hole punched in the top-right one. */
  const maskedRows: IconRow[] = [
    { rgba: [10, 20, 30, 255, 40, 50, 60, 255], transparent: [false, true] },
    { rgba: [70, 80, 90, 255, 100, 110, 120, 255] },
  ];
  const maskedPixels = [10, 20, 30, 255, 40, 50, 60, 0, 70, 80, 90, 255, 100, 110, 120, 255];

  it('decodes BI_BITFIELDS pixels and applies the 1-bit AND mask as transparency', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [10, 20, 30, 255, 200, 100, 50, 255], transparent: [true, false] }],
    });

    const image = await decodeIco(icon(dib, 2, 1));

    expect(image.width).toBe(2);
    expect(image.height).toBe(1);
    expect(Array.from(image.data)).toEqual([10, 20, 30, 0, 200, 100, 50, 255]);
  });

  it('flips the bottom-up XOR rows of a multi-row icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [1, 2, 3, 255, 4, 5, 6, 255] }, { rgba: [7, 8, 9, 255, 10, 11, 12, 255] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 2))).data)).toEqual([
      1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255,
    ]);
  });

  it('reads the alpha channel mask out of a 56-byte DIB header', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 1,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      dibSize: 56,
      rows: [{ rgba: [9, 8, 7, 0] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 1, 1))).data)).toEqual([9, 8, 7, 0]);
  });

  it('falls back to opaque alpha when the mask block carries no alpha DWORD', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 1,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 12,
      rows: [{ rgba: [5, 6, 7, 128] }],
    });

    // 12 mask bytes is the spec-minimal block: three RGB DWORDs and no alpha DWORD, so
    // `decodeBmp` leaves the channel opaque however the pixel itself was authored. The entry
    // is exactly sized, so only the 12-byte reading leaves room for the XOR row and the AND
    // mask row that follow it.
    expect(Array.from((await decodeIco(icon(dib, 1, 1))).data)).toEqual([5, 6, 7, 255]);
  });

  it('decodes a 32-bit DIB whose mask block is the spec-legal 12-byte RGB-only form', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 12,
      // Padding the 16-byte reading cannot use: the AND mask needs 8 bytes after the XOR
      // block, so reading that block 4 bytes late wants 80 against an entry of 79. A decoder
      // that assumes the optional alpha DWORD therefore reads trailing padding as the head of
      // the XOR block, which displaces the pixels by a whole pixel and walks the AND mask off
      // the scanlines it belongs to.
      trailingBytes: 3,
      rows: maskedRows,
    });

    const image = await decodeIco(icon(dib, 2, 2));

    expect([image.width, image.height]).toEqual([2, 2]);
    expect(Array.from(image.data)).toEqual(maskedPixels);
  });

  it('keeps reading the 16-byte mask block when the entry is long enough for both forms', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      // Both readings fit now, so nothing but the 4-byte extent separates them. Preferring
      // the narrower block would shift this icon by a pixel. The alpha DWORD is written at
      // 52..55 either way; `decodeBmp` keys it off `dibSize >= 56`, which an ICO's 40-byte
      // DIB header never satisfies, so what this asserts is the offset and not the channel.
      trailingBytes: 8,
      rows: maskedRows,
    });

    const image = await decodeIco(icon(dib, 2, 2));

    expect(Array.from(image.data)).toEqual(maskedPixels);
  });
});

describe('ICO decoding of explicit alpha in a 40-byte BI_BITFIELDS header', () => {
  /** A 16-byte mask block (RGB plus alpha) and room for both forms, so the wide reading is the one used. */
  function alphaIcon(rows: IconRow[], width: number, masks?: number[]) {
    return icon(
      buildDib({
        width,
        height: 1,
        bitsPerPixel: 32,
        compression: 3,
        maskBytes: 16,
        masks,
        trailingBytes: 8,
        rows,
      }),
      width,
      1
    );
  }

  it('keeps explicit partial alpha when the AND mask is clear', async () => {
    installImageHarness();
    const image = await decodeIco(alphaIcon([{ rgba: [10, 20, 30, 64, 40, 50, 60, 192] }], 2));
    expect(Array.from(image.data)).toEqual([10, 20, 30, 64, 40, 50, 60, 192]);
  });

  it('lets a set AND-mask bit override explicit alpha to fully transparent', async () => {
    installImageHarness();
    const image = await decodeIco(
      alphaIcon([{ rgba: [10, 20, 30, 64, 40, 50, 60, 192], transparent: [true, false] }], 2)
    );
    expect(Array.from(image.data)).toEqual([10, 20, 30, 0, 40, 50, 60, 192]);
  });

  it('keeps zero and full explicit alpha exactly', async () => {
    installImageHarness();
    const image = await decodeIco(alphaIcon([{ rgba: [1, 2, 3, 0, 4, 5, 6, 255] }], 2));
    expect(Array.from(image.data)).toEqual([1, 2, 3, 0, 4, 5, 6, 255]);
  });

  it('stays opaque when the three-mask block has no alpha DWORD and the AND mask is clear', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 12,
      // The first pixel's four bytes sit where a wrongly assumed alpha DWORD would be read, and they
      // spell the usual alpha mask, so a decoder that read them would keep the 64 below.
      rows: [{ rgba: [0, 0, 0, 255, 10, 20, 30, 64] }],
    });
    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([0, 0, 0, 255, 10, 20, 30, 255]);
  });

  it('stays opaque when the 16-byte block declares an empty alpha mask', async () => {
    installImageHarness();
    const image = await decodeIco(
      alphaIcon([{ rgba: [10, 20, 30, 64, 40, 50, 60, 192] }], 2, [0x00ff0000, 0x0000ff00, 0x000000ff, 0])
    );
    expect(Array.from(image.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
  });

  // PEWORK-1886: sips, Windows and Pillow put a 32-bpp BI_RGB icon's transparency in the fourth XOR byte.
  const biRgbIcon = async (width: number, rows: IconRow[]) => {
    installImageHarness();
    const dib = buildDib({ width, height: rows.length, bitsPerPixel: 32, compression: 0, rows });
    return Array.from((await decodeIco(icon(dib, width, rows.length))).data);
  };

  it('keeps the per-pixel alpha of a 32-bit BI_RGB entry', async () => {
    expect(await biRgbIcon(2, [{ rgba: [10, 20, 30, 64, 40, 50, 60, 192] }])).toEqual([
      10, 20, 30, 64, 40, 50, 60, 192,
    ]);
  });

  it('keeps zero, partial and full alpha row by row, and lets the AND bit clear a pixel', async () => {
    const data = await biRgbIcon(3, [
      { rgba: [1, 2, 3, 0, 4, 5, 6, 128, 7, 8, 9, 255], transparent: [false, false, true] },
      { rgba: [11, 12, 13, 200, 14, 15, 16, 0, 17, 18, 19, 1] },
    ]);
    expect(data).toEqual([1, 2, 3, 0, 4, 5, 6, 128, 7, 8, 9, 0, 11, 12, 13, 200, 14, 15, 16, 0, 17, 18, 19, 1]);
  });

  it('reads the alpha channel when only one pixel of it is set', async () => {
    expect(await biRgbIcon(2, [{ rgba: [1, 2, 3, 0, 4, 5, 6, 0] }, { rgba: [7, 8, 9, 0, 10, 11, 12, 9] }])).toEqual([
      1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 9,
    ]);
  });

  it('leaves a BI_RGB entry with no alpha at all opaque apart from its AND mask', async () => {
    expect(await biRgbIcon(2, [{ rgba: [10, 20, 30, 0, 40, 50, 60, 0], transparent: [false, true] }])).toEqual([
      10, 20, 30, 255, 40, 50, 60, 0,
    ]);
  });

  it('keeps explicit alpha on every row of a multi-row icon, flipped like the colour channels', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      trailingBytes: 8,
      rows: [{ rgba: [1, 2, 3, 10, 4, 5, 6, 20] }, { rgba: [7, 8, 9, 30, 10, 11, 12, 40], transparent: [false, true] }],
    });
    expect(Array.from((await decodeIco(icon(dib, 2, 2))).data)).toEqual([
      1, 2, 3, 10, 4, 5, 6, 20, 7, 8, 9, 30, 10, 11, 12, 0,
    ]);
  });

  it('honours an alpha mask that is not the top byte', async () => {
    installImageHarness();
    // Alpha takes the DWORD's first byte (0x000000ff) and blue moves to the last (0xff000000), so the masks are
    // disjoint, as the decoder now requires (overlapping masks are refused, PEWORK-384). The pixel's first byte,
    // 30, therefore reads as alpha: this pins that the mask value, not a fixed byte, selects the channel.
    const image = await decodeIco(
      alphaIcon([{ rgba: [10, 20, 30, 64] }], 1, [0x00ff0000, 0x0000ff00, 0xff000000, 0x000000ff])
    );
    expect(image.data[3]).toBe(30);
  });
});

describe('ICO decoding of legacy colour depths', () => {
  it('decodes an 8-bit palette icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 4,
      height: 1,
      bitsPerPixel: 8,
      colorsUsed: 4,
      palette: [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
      ],
      rows: [{ rgba: new Array(16).fill(0), indices: [3, 2, 1, 0] }],
    });

    const image = await decodeIco(icon(dib, 4, 1));

    expect([image.width, image.height]).toEqual([4, 1]);
    expect(Array.from(image.data)).toEqual([255, 255, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255]);
  });

  it('decodes a 1-bit monochrome icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 8,
      height: 1,
      bitsPerPixel: 1,
      colorsUsed: 2,
      palette: [
        [0, 0, 0],
        [255, 255, 255],
      ],
      rows: [{ rgba: new Array(32).fill(0), indices: [0, 1, 0, 1, 1, 0, 1, 0] }],
    });

    const image = await decodeIco(icon(dib, 8, 1));

    expect(image.width).toBe(8);
    expect(Array.from(image.data)).toEqual([
      0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255,
      255, 255, 0, 0, 0, 255,
    ]);
  });

  it('decodes a 4-bit palette icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 4,
      height: 1,
      bitsPerPixel: 4,
      colorsUsed: 16,
      palette: Array.from({ length: 16 }, (_, index) => [index * 16, 0, 0]),
      rows: [{ rgba: new Array(16).fill(0), indices: [1, 2, 3, 4] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 4, 1))).data)).toEqual([
      16, 0, 0, 255, 32, 0, 0, 255, 48, 0, 0, 255, 64, 0, 0, 255,
    ]);
  });

  it('decodes a 24-bit BI_RGB icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 24,
      rows: [{ rgba: [10, 20, 30, 255, 200, 100, 50, 255] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([10, 20, 30, 255, 200, 100, 50, 255]);
  });

  it('decodes a 16-bit BI_BITFIELDS icon through the RGB 565 masks', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 16,
      compression: 3,
      maskBytes: 12,
      masks: [0x7c00, 0x03e0, 0x001f],
      rows: [{ rgba: [255, 0, 0, 255, 0, 255, 0, 255] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
  });
});

describe('ICO directory selection', () => {
  it('decodes the largest entry rather than the first one', async () => {
    installImageHarness();
    const small = buildDib({
      width: 1,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [1, 2, 3, 255] }],
    });
    const large = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [9, 9, 9, 255, 8, 8, 8, 255] }, { rgba: [7, 7, 7, 255, 6, 6, 6, 255] }],
    });

    const image = await decodeIco(
      buildIco([
        { width: 1, height: 1, data: small },
        { width: 2, height: 2, data: large },
      ])
    );

    expect([image.width, image.height]).toEqual([2, 2]);
    expect(Array.from(image.data)).toEqual([9, 9, 9, 255, 8, 8, 8, 255, 7, 7, 7, 255, 6, 6, 6, 255]);
  });

  it('ranks a zero dimension byte as 256 so it outranks a smaller declared entry', async () => {
    installImageHarness();
    const declaredAs256 = buildDib({
      width: 1,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [3, 3, 3, 255] }],
    });
    const twoByTwo = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [4, 4, 4, 255, 5, 5, 5, 255] }, { rgba: [6, 6, 6, 255, 7, 7, 7, 255] }],
    });

    // 0x00 in a directory entry means 256, not 0: if the decoder read it as 0 the
    // 1x1 payload would lose to the 2x2 entry on area.
    const image = await decodeIco(
      buildIco([
        { width: 0, height: 0, data: declaredAs256 },
        { width: 2, height: 2, data: twoByTwo },
      ])
    );

    expect(Array.from(image.data)).toEqual([3, 3, 3, 255]);
  });
});

/**
 * PEWORK-1060. The directory is a promise about where each payload sits; a file cut short (a partial
 * download, a truncated copy) breaks that promise for the entries at its tail and for nothing else.
 * Ranking by area first and validating only the winner turned one broken entry into a broken file.
 */
describe('ICO directory selection over entries whose payload range is unusable', () => {
  /** Square 32-bit BI_RGB payload filled with `fill`, with a distinct sentinel in each corner. */
  function squareDib(edge: number, fill: number[], corners: number[][]) {
    const rows: IconRow[] = Array.from({ length: edge }, (_, y) => {
      const rgba: number[] = [];
      for (let x = 0; x < edge; x++) {
        const corner =
          y === 0 && x === 0
            ? corners[0]
            : y === 0 && x === edge - 1
              ? corners[1]
              : y === edge - 1 && x === 0
                ? corners[2]
                : y === edge - 1 && x === edge - 1
                  ? corners[3]
                  : fill;
        rgba.push(...corner);
      }
      return { rgba };
    });
    return buildDib({ width: edge, height: edge, bitsPerPixel: 32, rows });
  }

  const intactCorners = [
    [11, 12, 13, 255],
    [21, 22, 23, 255],
    [31, 32, 33, 255],
    [41, 42, 43, 255],
  ];
  const intact16 = () => squareDib(16, [100, 101, 102, 255], intactCorners);
  const big32 = () =>
    squareDib(
      32,
      [200, 201, 202, 255],
      [
        [1, 1, 1, 255],
        [2, 2, 2, 255],
        [3, 3, 3, 255],
        [4, 4, 4, 255],
      ]
    );

  function pixel(image: ImageData, x: number, y: number) {
    const at = (y * image.width + x) * 4;
    return Array.from(image.data.slice(at, at + 4));
  }

  function expectIntact16(image: ImageData) {
    expect([image.width, image.height]).toEqual([16, 16]);
    expect(pixel(image, 0, 0)).toEqual(intactCorners[0]);
    expect(pixel(image, 15, 0)).toEqual(intactCorners[1]);
    expect(pixel(image, 0, 15)).toEqual(intactCorners[2]);
    expect(pixel(image, 15, 15)).toEqual(intactCorners[3]);
    expect(pixel(image, 7, 7)).toEqual([100, 101, 102, 255]);
  }

  const entryAt = (index: number) => ICO_HEADER_SIZE + index * ICO_DIRECTORY_ENTRY_SIZE;

  function setEntry(ico: Uint8Array<ArrayBuffer>, index: number, field: 'size' | 'offset', value: number) {
    new DataView(ico.buffer).setUint32(entryAt(index) + (field === 'size' ? 8 : 12), value, true);
  }

  function entryRange(ico: Uint8Array<ArrayBuffer>, index: number) {
    const view = new DataView(ico.buffer);
    return { size: view.getUint32(entryAt(index) + 8, true), offset: view.getUint32(entryAt(index) + 12, true) };
  }

  it('reads only the selected DIB payload and preserves its decoded pixels', async () => {
    installImageHarness();
    const unselected = buildDib({ width: 1, height: 1, rows: [{ rgba: [220, 1, 2, 255] }] });
    const selected = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [10, 20, 30, 255, 40, 50, 60, 255] }, { rgba: [70, 80, 90, 255, 100, 110, 120, 255] }],
    });
    const ico = buildIco([
      { width: 1, height: 1, data: unselected },
      { width: 2, height: 2, data: selected },
    ]);
    const chosen = entryRange(ico, 1);
    const skipped = entryRange(ico, 0);
    const input = trackedBlob(ico);

    const pending = loadIcoFile(input.blob);
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await pending;

    expect(putImageData).toHaveBeenCalledOnce();
    const decoded = putImageData.mock.calls[0][0];
    expect([decoded.width, decoded.height]).toEqual([2, 2]);
    expect(Array.from(decoded.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
    expect(input.reads).toEqual([
      { start: 0, end: ICO_HEADER_SIZE },
      { start: ICO_HEADER_SIZE, end: ICO_HEADER_SIZE + 2 * ICO_DIRECTORY_ENTRY_SIZE },
      { start: chosen.offset, end: chosen.offset + 24 },
      { start: chosen.offset, end: chosen.offset + 40 },
      { start: chosen.offset, end: chosen.offset + chosen.size },
    ]);
    expect(input.reads.some(({ start, end }) => start < skipped.offset + skipped.size && end > skipped.offset)).toBe(
      false
    );
  });

  it('passes only the chosen PNG frame to the browser and reads its bounded header', async () => {
    installImageHarness();
    const unselected = buildDib({ width: 1, height: 1, rows: [{ rgba: [220, 1, 2, 255] }] });
    const png = pngOf(2, 2);
    const ico = buildIco([
      { width: 1, height: 1, data: unselected },
      { width: 2, height: 2, data: png },
    ]);
    const chosen = entryRange(ico, 1);
    const skipped = entryRange(ico, 0);
    const input = trackedBlob(ico);
    const pending = loadIcoFile(input.blob);
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    Object.assign(imageStub!, { naturalWidth: 2, naturalHeight: 2 });
    imageStub!.onload!.call(imageStub!, new Event('load'));
    const image = await pending;

    expect(image).toBe(imageStub);
    const [source] = vi.mocked(URL.createObjectURL).mock.calls[0] as [Blob];
    expect(source.type).toBe('image/png');
    expect(new Uint8Array(await Blob.prototype.arrayBuffer.call(source))).toEqual(png);
    expect(input.reads).toEqual([
      { start: 0, end: ICO_HEADER_SIZE },
      { start: ICO_HEADER_SIZE, end: ICO_HEADER_SIZE + 2 * ICO_DIRECTORY_ENTRY_SIZE },
      { start: chosen.offset, end: chosen.offset + 24 },
    ]);
    expect(input.reads.some(({ start, end }) => start < skipped.offset + skipped.size && end > skipped.offset)).toBe(
      false
    );
  });

  it('refuses a truncated directory before reading any frame payload', async () => {
    installImageHarness();
    const payload = buildDib({ width: 1, height: 1, rows: [{ rgba: [1, 2, 3, 255] }] });
    const complete = buildIco([
      { width: 1, height: 1, data: payload },
      { width: 2, height: 2, data: payload },
    ]);
    const truncated = new Uint8Array(complete.buffer.slice(0, ICO_HEADER_SIZE + 2 * ICO_DIRECTORY_ENTRY_SIZE - 1));
    const input = trackedBlob(truncated);

    await expect(loadIcoFile(input.blob)).rejects.toThrow('Invalid ICO file');

    expect(input.reads).toEqual([{ start: 0, end: ICO_HEADER_SIZE }]);
    expect(imageStub).toBeNull();
    expect(putImageData).not.toHaveBeenCalled();
    expect(vi.mocked(URL.createObjectURL)).not.toHaveBeenCalled();
  });

  /** Declares the entry's payload one byte longer than what is left of the file after its offset. */
  function overrunEntry(ico: Uint8Array<ArrayBuffer>, index: number) {
    setEntry(ico, index, 'size', ico.length - entryRange(ico, index).offset + 1);
  }

  /** Swaps two 16-byte directory records, leaving the payloads where they are. */
  function swapEntries(ico: Uint8Array<ArrayBuffer>, a: number, b: number) {
    const first = ico.slice(entryAt(a), entryAt(a) + ICO_DIRECTORY_ENTRY_SIZE);
    ico.copyWithin(entryAt(a), entryAt(b), entryAt(b) + ICO_DIRECTORY_ENTRY_SIZE);
    ico.set(first, entryAt(b));
  }

  /** A copy of the first `length` bytes, as a short read or an interrupted download leaves them. */
  function truncateFile(ico: Uint8Array<ArrayBuffer>, length: number) {
    return new Uint8Array(ico.buffer.slice(0, length));
  }

  /** Spies on every way `loadIcoFile` can start a decode: the DIB canvas, the blob URL, an `Image`. */
  function expectNoDecodeStarted() {
    expect(imageStub).toBeNull();
    expect(vi.mocked(URL.createObjectURL)).not.toHaveBeenCalled();
    expect(vi.mocked(HTMLCanvasElement.prototype.getContext)).not.toHaveBeenCalled();
    expect(putImageData).not.toHaveBeenCalled();
  }

  it.each([
    { order: 'listed first', truncatedFirst: true },
    { order: 'listed second', truncatedFirst: false },
  ])(
    'opens the intact 16x16 frame of a file cut short inside its 32x32 payload ($order)',
    async ({ truncatedFirst }) => {
      installImageHarness();
      // The 32x32 payload is physically last, so cutting the file mid-payload truncates it and only
      // it; the directory still declares its full size.
      const whole = buildIco([
        { width: 16, height: 16, data: intact16() },
        { width: 32, height: 32, data: big32() },
      ]);
      const cutAt = entryRange(whole, 1).offset + 100;
      const ico = truncateFile(whole, cutAt);
      if (truncatedFirst) swapEntries(ico, 0, 1);

      expectIntact16(await decodeIco(ico));
      expect(vi.mocked(URL.createObjectURL)).not.toHaveBeenCalled();
    }
  );

  it.each([
    { label: 'an empty payload', corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'size', 0) },
    {
      label: 'an offset past the end of the file',
      corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'offset', ico.length + 1),
    },
    {
      label: 'an offset exactly at the end of the file',
      corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'offset', ico.length),
    },
    { label: 'a range one byte past the end', corrupt: (ico: Uint8Array<ArrayBuffer>) => overrunEntry(ico, 0) },
  ])('screens out a larger entry with $label before ranking', async ({ corrupt }) => {
    installImageHarness();
    const ico = buildIco([
      { width: 32, height: 32, data: big32() },
      { width: 16, height: 16, data: intact16() },
    ]);
    corrupt(ico);

    expectIntact16(await decodeIco(ico));
  });

  it('still accepts a payload that ends exactly at the end of the file', async () => {
    installImageHarness();
    // The 16x16 is physically last, so its range is [offset, byteLength): the half-open upper bound
    // is in the file. The larger entry is made unusable so the boundary entry is the only candidate.
    const ico = buildIco([
      { width: 32, height: 32, data: big32() },
      { width: 16, height: 16, data: intact16() },
    ]);
    const { offset, size } = entryRange(ico, 1);
    expect(offset + size).toBe(ico.length);
    setEntry(ico, 0, 'size', 0);

    expectIntact16(await decodeIco(ico));
  });

  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  it.each(orders)(
    'picks the largest valid entry whatever the directory order (%i %i %i)',
    async (...order: number[]) => {
      installImageHarness();
      // Kind 0 is a 32x32 whose range overruns the file, kind 1 the intact 16x16, kind 2 an intact 2x2.
      const kinds = [
        { width: 32, height: 32, data: big32() },
        { width: 16, height: 16, data: intact16() },
        {
          width: 2,
          height: 2,
          data: buildDib({
            width: 2,
            height: 2,
            rows: [{ rgba: new Array(8).fill(9) }, { rgba: new Array(8).fill(9) }],
          }),
        },
      ];
      const ico = buildIco(order.map((kind) => kinds[kind]));
      overrunEntry(ico, order.indexOf(0));

      expectIntact16(await decodeIco(ico));
    }
  );

  it('keeps the first of two valid entries of equal area, also behind an unusable one of that area', async () => {
    installImageHarness();
    const solid = (value: number) =>
      buildDib({ width: 2, height: 2, rows: [{ rgba: new Array(8).fill(value) }, { rgba: new Array(8).fill(value) }] });
    // Area 4 three times: the first is unusable, the second must win over the third.
    const ico = buildIco([
      { width: 2, height: 2, data: solid(50) },
      { width: 2, height: 2, data: solid(60) },
      { width: 2, height: 2, data: solid(70) },
    ]);
    setEntry(ico, 0, 'size', 0);

    const image = await decodeIco(ico);
    expect(Array.from(image.data.slice(0, 4))).toEqual([60, 60, 60, 60]);
  });

  it('keeps the first entry of equal area when every entry is valid', async () => {
    installImageHarness();
    const solid = (value: number) =>
      buildDib({ width: 2, height: 2, rows: [{ rgba: new Array(8).fill(value) }, { rgba: new Array(8).fill(value) }] });
    const ico = buildIco([
      { width: 2, height: 2, data: solid(60) },
      { width: 2, height: 2, data: solid(70) },
    ]);

    const image = await decodeIco(ico);
    expect(Array.from(image.data.slice(0, 4))).toEqual([60, 60, 60, 60]);
  });

  it('hands exactly the intact PNG payload to the browser when a larger PNG entry is truncated', async () => {
    installImageHarness();
    const intactPng = pngOf(16, 16);
    const ico = buildIco([
      { width: 32, height: 32, data: pngOf(32, 32) },
      { width: 16, height: 16, data: intactPng },
    ]);
    overrunEntry(ico, 0);

    const image = await resolvePngIco(ico, 16, 16);
    expect(image).toBe(imageStub);
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(1);
    const [source] = vi.mocked(URL.createObjectURL).mock.calls[0] as [Blob];
    expect(new Uint8Array(await source.arrayBuffer())).toEqual(intactPng);
  });

  it.each([
    { label: 'DIB', data: () => big32() },
    { label: 'PNG', data: () => pngOf(32, 32) },
  ])('rejects a file whose every $label entry is unusable without starting a decode', async ({ data }) => {
    installImageHarness();
    const ico = buildIco([
      { width: 32, height: 32, data: data() },
      { width: 16, height: 16, data: data() },
      { width: 8, height: 8, data: data() },
    ]);
    overrunEntry(ico, 0);
    setEntry(ico, 1, 'size', 0);
    setEntry(ico, 2, 'offset', ico.length + 7);

    await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow('Invalid ICO file');
    expectNoDecodeStarted();
  });

  it.each([1, 2, 3])(
    'still chooses a larger in-file entry of only %i payload bytes and refuses it, without a decode',
    async (size) => {
      installImageHarness();
      // The screen is "nonempty and in the file", not "plausibly sized": a tiny in-range payload is
      // still the largest candidate, and judging it by content is the decoder's job, with no fallback.
      const ico = buildIco([
        { width: 32, height: 32, data: big32() },
        { width: 16, height: 16, data: intact16() },
      ]);
      setEntry(ico, 0, 'size', size);

      await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow('Invalid ICO file');
      expectNoDecodeStarted();
    }
  );

  it('does not fall back to a smaller entry when the chosen DIB fails its geometry checks', async () => {
    installImageHarness();
    // The range screen is about where bytes are, not whether they decode: a larger entry that is in
    // the file but declares an impossible bitmap is still the one chosen, and still refused.
    const broken = big32();
    new DataView(broken.buffer).setInt32(8, 3, true);
    const ico = buildIco([
      { width: 16, height: 16, data: intact16() },
      { width: 32, height: 32, data: broken },
    ]);

    await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow('Invalid ICO bitmap dimensions');
    expectNoDecodeStarted();
  });

  it('does not fall back to a smaller entry when the chosen PNG is over the ceiling', async () => {
    installImageHarness();
    const ico = buildIco([
      { width: 16, height: 16, data: intact16() },
      { width: 0, height: 0, data: pngOf(4096, 4096) },
    ]);

    await expect(loadIcoFile(new Blob([ico]))).rejects.toThrow('ICO image is too large to open (4096×4096)');
    expectNoDecodeStarted();
  });

  // Pins that the range screen is plain (double) arithmetic on unsigned reads: a `>>> 0`, `| 0` or getInt32
  // regression turns these corrupt entries into "usable" ones and the 32x32 would be chosen and fail to slice.
  it.each([
    {
      label: 'an offset and size whose sum wraps past 2^32',
      corrupt: (ico: Uint8Array<ArrayBuffer>) => {
        setEntry(ico, 0, 'offset', 0xffffffff);
        setEntry(ico, 0, 'size', 2);
      },
    },
    { label: 'a size of 0xFFFFFFFF', corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'size', 0xffffffff) },
    {
      label: 'a size of 2^31 (negative as a signed read)',
      corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'size', 0x80000000),
    },
    {
      label: 'an offset of 2^31 (negative as a signed read)',
      corrupt: (ico: Uint8Array<ArrayBuffer>) => setEntry(ico, 0, 'offset', 0x80000000),
    },
  ])('screens out a larger entry with $label, as unsigned arithmetic', async ({ corrupt }) => {
    installImageHarness();
    const ico = buildIco([
      { width: 32, height: 32, data: big32() },
      { width: 16, height: 16, data: intact16() },
    ]);
    corrupt(ico);

    expectIntact16(await decodeIco(ico));
  });

  // every existing case leaves to square entries where area, edge sum and longest edge all order alike.
  const solidRect = (width: number, height: number, value: number) =>
    buildDib({
      width,
      height,
      rows: Array.from({ length: height }, () => ({ rgba: new Array(width * 4).fill(value) })),
    });

  it('ranks the usable entries by pixel area, not by the sum of their edges', async () => {
    installImageHarness();
    // 16x1 has the larger edge sum (17 against 10) and the smaller area (16 against 25).
    const ico = buildIco([
      { width: 16, height: 1, data: solidRect(16, 1, 50) },
      { width: 5, height: 5, data: solidRect(5, 5, 60) },
    ]);

    const image = await decodeIco(ico);
    expect([image.width, image.height]).toEqual([5, 5]);
    expect(Array.from(image.data.slice(0, 4))).toEqual([60, 60, 60, 60]);
  });

  it('keeps the first of two usable entries of equal area but different shape', async () => {
    installImageHarness();
    // Both are 16 pixels; the second has the larger edge sum (10 against 8) and must still lose the tie.
    const ico = buildIco([
      { width: 4, height: 4, data: solidRect(4, 4, 60) },
      { width: 2, height: 8, data: solidRect(2, 8, 70) },
    ]);

    const image = await decodeIco(ico);
    expect([image.width, image.height]).toEqual([4, 4]);
    expect(Array.from(image.data.slice(0, 4))).toEqual([60, 60, 60, 60]);
  });

  // The card says browser decodes are not retried. The existing no-fallback cases stop at the pre-decode geometry
  // checks; none of them has the browser itself fail a chosen entry while a smaller usable one is available.
  it('does not retry the next entry when the browser fails to decode the chosen PNG', async () => {
    installImageHarness();
    const ico = buildIco([
      { width: 16, height: 16, data: intact16() },
      { width: 32, height: 32, data: pngOf(32, 32) },
    ]);

    const pending = loadIcoFile(new Blob([ico]));
    const rejection = expect(pending).rejects.toThrow('Failed to decode ICO image');
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    const first = imageStub!;

    first.onerror!.call(first, new Event('error'));
    await rejection;

    expect(imageStub).toBe(first);
    expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalledTimes(1);
    expect(putImageData).not.toHaveBeenCalled();
  });
});

describe('ICO PNG-compressed entries', () => {
  it('hands the embedded PNG to the browser through an object URL and revokes it', async () => {
    installImageHarness();
    const png = new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]);

    const image = await resolveIco(icon(png, 4, 4));

    expect(image).toBe(imageStub);
    const [source] = vi.mocked(URL.createObjectURL).mock.calls[0] as [Blob];
    expect(source.type).toBe('image/png');
    expect(new Uint8Array(await source.arrayBuffer())).toEqual(png);
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledExactlyOnceWith('blob:mock-url');
  });

  it('rejects and still revokes the object URL when the browser cannot decode the PNG', async () => {
    installImageHarness();
    const pending = loadIcoFile(new Blob([icon(new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]), 4, 4)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());

    imageStub!.onerror!.call(imageStub!, new Event('error'));

    await expect(pending).rejects.toThrow('Failed to decode ICO image');
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledExactlyOnceWith('blob:mock-url');
  });

  it('refuses a PNG entry the encoder would then reject, closing the same asymmetry on this branch', async () => {
    // A DIB declares its geometry in a header this module parses, so it can be checked before the
    // decode. A PNG entry does not: the only geometry is what the browser reports after it has
    // already decoded. Leaving that unchecked is how a 512×512 PNG icon — what most tools emit at
    // and above 256 — opens here and is then refused by `Save as ICO`.
    installImageHarness();
    const png = new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]);
    const pending = resolvePngIco(icon(png, 4, 4), 512, 512);

    await expect(pending).rejects.toThrow('ICO image is too large to open (512×512)');
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledExactlyOnceWith('blob:mock-url');
  });

  it('refuses an over-large PNG entry before the browser decodes it', async () => {
    // The post-`onload` check is the authority but it is too late to bound anything: the raster is
    // already allocated by the time `naturalWidth` exists. A 4096×4096 entry is a ~2-6 MB file and
    // 67 MB of RGBA, so the geometry has to be read out of the entry's own bytes — which is what
    // IHDR is — before the blob URL is created at all.
    installImageHarness();
    const pending = loadIcoFile(new Blob([icon(pngOf(4096, 4096), 4, 4)]));

    await expect(pending).rejects.toThrow('ICO image is too large to open (4096×4096)');
    expect(imageStub).toBeNull();
    expect(vi.mocked(URL.createObjectURL)).not.toHaveBeenCalled();
  });

  it('accepts a PNG entry on its declared IHDR geometry, without reaching the browser', async () => {
    installImageHarness();
    const pending = resolvePngIco(icon(pngOf(64, 48), 64, 48), 64, 48);

    await expect(pending).resolves.toBeInstanceOf(ImageStub);
  });

  it('falls back on the browser-reported geometry when the IHDR is unreadable', async () => {
    // A PNG whose first chunk is not IHDR is malformed, and refusing to guess is the decoder's job:
    // the guard declines to read it and the post-`onload` check still applies. Here the stub reports
    // 512×512, so the post-`onload` check is what refuses — the pre-check never spoke.
    installImageHarness();
    const notIhdr = new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]);
    const pending = resolvePngIco(icon(notIhdr, 4, 4), 512, 512);

    await expect(pending).rejects.toThrow('ICO image is too large to open (512×512)');
  });

  it.each([
    { label: 'both axes', naturalWidth: undefined, naturalHeight: undefined },
    { label: 'the width alone', naturalWidth: undefined, naturalHeight: 4 },
    { label: 'the height alone', naturalWidth: 4, naturalHeight: undefined },
  ])(
    'refuses a PNG entry with $label unreadable, rather than assuming it is small',
    async ({ naturalWidth, naturalHeight }) => {
      // `undefined < 1` and `undefined > 256` are both false, so a range-only guard waves an
      // unreadable geometry through and the document reaches the Save dialog unchecked. Each axis
      // has to be caught on its own, or dropping one of the two comparisons is invisible.
      installImageHarness();
      const pending = resolvePngIco(
        icon(new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]), 4, 4),
        naturalWidth,
        naturalHeight
      );

      await expect(pending).rejects.toThrow('ICO image has invalid dimensions to open');
    }
  );

  it('accepts a PNG entry sitting exactly on the ICO maximum', async () => {
    installImageHarness();
    const png = new Uint8Array([...PNG_SIGNATURE, 0x0a, 0x0a]);

    await expect(resolvePngIco(icon(png, 256, 256), 256, 256)).resolves.toBeInstanceOf(ImageStub);
  });
});

describe('ICO malformed container input', () => {
  it.each([
    ['a buffer shorter than the 22-byte header', new Uint8Array(21), 'Invalid ICO file'],
    [
      'a non-zero reserved field',
      (() => {
        const bytes = icon(new Uint8Array([1, 2, 3, 4]), 1, 1);
        new DataView(bytes.buffer).setUint16(0, 1, true);
        return bytes;
      })(),
      'Invalid ICO header',
    ],
    [
      'a non-icon type',
      (() => {
        const bytes = icon(new Uint8Array([1, 2, 3, 4]), 1, 1);
        new DataView(bytes.buffer).setUint16(2, 2, true);
        return bytes;
      })(),
      'Invalid ICO header',
    ],
    [
      'an empty directory',
      (() => {
        const bytes = icon(new Uint8Array([1, 2, 3, 4]), 1, 1);
        new DataView(bytes.buffer).setUint16(4, 0, true);
        return bytes;
      })(),
      'Invalid ICO header',
    ],
    [
      'a directory that runs past the end of the file',
      (() => {
        const bytes = icon(new Uint8Array([1, 2, 3, 4]), 1, 1);
        new DataView(bytes.buffer).setUint16(4, 64, true);
        return bytes;
      })(),
      'Invalid ICO file',
    ],
    [
      'an image offset or size that runs past the end of the file',
      (() => {
        const bytes = icon(new Uint8Array([1, 2, 3, 4]), 1, 1);
        new DataView(bytes.buffer).setUint32(14, 4096, true);
        return bytes;
      })(),
      'Invalid ICO file',
    ],
    ['an empty image payload', icon(new Uint8Array(0), 1, 1), 'Invalid ICO file'],
  ])('rejects %s', async (_label, bytes, message) => {
    await expect(loadIcoFile(new Blob([bytes]))).rejects.toThrow(message);
  });
});

describe('ICO malformed DIB entries', () => {
  const validDib = () =>
    buildDib({
      width: 1,
      height: 1,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [1, 2, 3, 255] }],
    });

  it.each([
    [
      'a DIB header smaller than BITMAPINFOHEADER',
      (dib: Uint8Array) => new DataView(dib.buffer).setUint32(0, 12, true),
    ],
    ['a zero width', (dib: Uint8Array) => new DataView(dib.buffer).setInt32(4, 0, true)],
    ['a zero doubled height', (dib: Uint8Array) => new DataView(dib.buffer).setInt32(8, 0, true)],
    ['a negative doubled height', (dib: Uint8Array) => new DataView(dib.buffer).setInt32(8, -2, true)],
    ['an odd doubled height', (dib: Uint8Array) => new DataView(dib.buffer).setInt32(8, 3, true)],
  ])('rejects %s', async (_label, corrupt) => {
    const dib = validDib();
    corrupt(dib);

    await expect(loadIcoFile(new Blob([icon(dib, 1, 1)]))).rejects.toThrow('Invalid ICO bitmap dimensions');
  });

  it.each([
    {
      axis: 'width',
      dib: () => buildDib({ width: 300, height: 1, rows: [{ rgba: new Array(1200).fill(255) }] }),
      entry: [300, 1],
    },
    {
      axis: 'height',
      dib: () =>
        buildDib({ width: 1, height: 300, rows: Array.from({ length: 300 }, () => ({ rgba: [1, 2, 3, 255] })) }),
      entry: [1, 300],
    },
  ])(
    'rejects a DIB whose $axis exceeds the ICO maximum, which Save as ICO would then refuse',
    async ({ dib, entry }) => {
      // A file that opens and then cannot be saved back is the round-trip asymmetry: `encodeIco`
      // enforces the 256 ceiling on the way out, and nothing on the way in enforced it here, so the
      // document reached the Save dialog already larger than the format it was about to be written
      // in. The two halves have to read the same number.
      await expect(loadIcoFile(new Blob([icon(dib(), entry[0], entry[1])]))).rejects.toThrow(
        'ICO image is too large to open'
      );
    }
  );

  it('still opens a DIB sitting exactly on the ICO maximum', async () => {
    // The ceiling is `> 256`, not `>= 256`: an ICO directory entry stores 256 as a zero byte, so
    // 256 is the format's own largest geometry and `encodeIco` writes it (its `width === 256 ? 0`
    // branch). A guard that refused it would make the largest legal icon unsavable.
    installImageHarness();
    const dib = buildDib({ width: 256, height: 1, rows: [{ rgba: new Array(1024).fill(255) }] });

    const image = await resolveIco(icon(dib, 256, 1));

    expect(image).toBe(imageStub);
  });

  it('rejects a DIB colour depth the BMP decoder behind it cannot read', async () => {
    const dib = validDib();
    new DataView(dib.buffer).setUint16(14, 7, true);

    await expect(loadIcoFile(new Blob([icon(dib, 1, 1)]))).rejects.toThrow('Invalid ICO file');
  });

  it('rejects a DIB whose pixel payload is truncated relative to its declared geometry', async () => {
    const dib = buildDib({
      width: 2,
      height: 2,
      bitsPerPixel: 32,
      compression: 3,
      maskBytes: 16,
      rows: [{ rgba: [1, 2, 3, 255, 4, 5, 6, 255] }, { rgba: [7, 8, 9, 255, 10, 11, 12, 255] }],
    });
    new DataView(dib.buffer).setInt32(4, 16, true);

    await expect(loadIcoFile(new Blob([icon(dib, 16, 16)]))).rejects.toThrow('Invalid ICO file');
  });
});

describe('ICO palette edge cases', () => {
  it('decodes a 16-bit BI_RGB icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 16,
      rows: [{ rgba: [255, 0, 0, 255, 0, 255, 0, 255] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
  });

  it('decodes a 32-bit BI_RGB icon', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 32,
      rows: [{ rgba: [10, 20, 30, 255, 200, 100, 50, 255] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([10, 20, 30, 255, 200, 100, 50, 255]);
  });

  it('decodes a DIB with dibSize > 40 and palette', async () => {
    installImageHarness();
    const dib = buildDib({
      width: 2,
      height: 1,
      bitsPerPixel: 8,
      dibSize: 108,
      colorsUsed: 256,
      palette: Array.from({ length: 256 }, (_, index) => [index, 0, 0]),
      rows: [{ rgba: new Array(8).fill(0), indices: [0, 1] }],
    });

    expect(Array.from((await decodeIco(icon(dib, 2, 1))).data)).toEqual([0, 0, 0, 255, 1, 0, 0, 255]);
  });
});

/**
 * PEWORK-1069. A DIB entry's AND mask is 1 bpp with every row padded to a DWORD, so a row is
 * ((width + 31) >> 5) * 4 bytes. The decoder budgeted Math.ceil(width / 8) * 4, four times the 1-bit
 * bytes, so every valid entry wider than 8 pixels looked truncated and was refused as 'Invalid ICO file'.
 * The files come from `sips` and from an independent generator (see `fixtures/ico-dib-fixtures.ts`), and
 * the expected pixels below are restated from the generators' closed-form patterns, not decoded.
 */
describe('ICO decoding of DIB entries with a DWORD-aligned AND mask', () => {
  type Rgba = [number, number, number, number];

  /** The independent generator's colour and AND-mask pattern, in top-down image coordinates. */
  const generatedRgb = (x: number, y: number) => [(3 * x + 1) & 255, (40 * y + 5) & 255, (11 * x * y + 17) & 255];
  const generatedHole = (x: number, y: number, width: number) =>
    (x * x + 3 * y) % 7 === 0 || (x === width - 1 && y === 0) || (x === 32 && y === 1);
  const explicitAlpha = (x: number, y: number) => (17 * x + 50 * y + 9) & 255;

  /** What this decoder makes of a generated BI_RGB or 24-bpp entry: opaque, except where the AND bit is set. */
  const maskedPixel = (x: number, y: number, width: number): Rgba => [
    ...(generatedRgb(x, y) as [number, number, number]),
    generatedHole(x, y, width) ? 0 : 255,
  ];

  function expectedImage(width: number, height: number, pixel: (x: number, y: number) => Rgba) {
    const data: number[] = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.push(...pixel(x, y));
    return data;
  }

  /**
   * `decodeIco`, but a decoder refusal surfaces as its own error ('Invalid ICO file') instead of a
   * wait for an `Image` that never comes, so a failing run names the actual refusal.
   */
  async function decodeDib(ico: Uint8Array<ArrayBuffer>): Promise<ImageData> {
    const pending = loadIcoFile(new Blob([ico]));
    let refusal: unknown = null;
    pending.catch((error: unknown) => {
      refusal = error;
    });
    await vi.waitFor(() => expect(refusal ?? imageStub).not.toBeNull());
    if (refusal) throw refusal;
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await pending;
    expect(putImageData).toHaveBeenCalledTimes(1);
    return putImageData.mock.calls[0][0];
  }

  function entrySize(ico: Uint8Array<ArrayBuffer>) {
    return new DataView(ico.buffer).getUint32(ICO_HEADER_SIZE + 8, true);
  }

  /** Drops the last `count` bytes of a one-entry file and declares the shorter payload in its directory. */
  function shortenEntry(ico: Uint8Array<ArrayBuffer>, count: number) {
    const short = new Uint8Array(ico.buffer.slice(0, ico.length - count));
    new DataView(short.buffer).setUint32(ICO_HEADER_SIZE + 8, entrySize(ico) - count, true);
    return short;
  }

  const sipsCases = [
    { name: 'sips-16x16' as const, edge: 16, entry: 1128, file: 1150 },
    { name: 'sips-32x32' as const, edge: 32, entry: 4392, file: 4414 },
  ];
  /** The source PNG's pattern; sips keeps this colour under every pixel, alpha 0 or not. */
  const sipsRgb = (x: number, y: number) => [(37 * x + 11) & 255, (53 * y + 7) & 255, (x * y + 101) & 255];
  const sipsTransparent = (x: number, y: number, edge: number) => (x + 2 * y) % 5 === 0 || (x === edge - 1 && y < 3);
  const channels = (data: ArrayLike<number>, from: number, count: number) =>
    Array.from(data).filter((_value, index) => index % 4 >= from && index % 4 < from + count);

  it.each(sipsCases)(
    'opens the $edge x $edge 32-bpp DIB icon sips writes ($entry-byte entry) with exact colours',
    async ({ name, edge, entry, file }) => {
      installImageHarness();
      const ico = icoFixture(name);
      // 22 bytes of ICONDIR + one ICONDIRENTRY, then a 40-byte BITMAPINFOHEADER, edge rows of 4 * edge
      // XOR bytes, and the AND mask. sips writes w * h / 4 mask bytes: at 16 that is the 16 rows x 4
      // a DWORD-aligned reader needs (1128 exactly), at 32 it is 256 for the 128 needed (4264 + 128).
      expect([ico.length, entrySize(ico)]).toEqual([file, entry]);
      expect(entry - 40 - edge * edge * 4).toBe(edge === 16 ? 16 * 4 : 2 * 32 * 4);

      const image = await decodeDib(ico);

      expect([image.width, image.height]).toEqual([edge, edge]);
      expect(channels(image.data, 0, 3)).toEqual(
        channels(
          expectedImage(edge, edge, (x, y) => [...(sipsRgb(x, y) as [number, number, number]), 0]),
          0,
          3
        )
      );
    }
  );

  it.each(sipsCases)(
    'opens the 32-bpp BI_RGB $name with the transparency in its XOR bytes (PEWORK-1886)',
    async ({ name, edge }) => {
      installImageHarness();

      const image = await decodeDib(icoFixture(name));

      // sips' AND mask is all zero (pinned in the next test), so every transparent pixel comes from the XOR alpha.
      expect(channels(image.data, 3, 1)).toEqual(
        Array.from({ length: edge * edge }, (_pixel, at) =>
          sipsTransparent(at % edge, Math.floor(at / edge), edge) ? 0 : 255
        )
      );
    }
  );

  it.each(sipsCases)('$name carries its transparency only in the 4th XOR byte of each pixel', ({ name, edge }) => {
    const entry = icoFixture(name).subarray(ICO_HEADER_SIZE + 16);
    const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
    expect([view.getUint32(16, true), view.getUint16(14, true)]).toEqual([0, 32]); // BI_RGB, 32 bpp
    const xorAlpha: number[] = [];
    for (let y = 0; y < edge; y++) {
      for (let x = 0; x < edge; x++) xorAlpha.push(entry[40 + ((edge - 1 - y) * edge + x) * 4 + 3]);
    }
    expect(xorAlpha).toEqual(
      Array.from({ length: edge * edge }, (_pixel, at) =>
        sipsTransparent(at % edge, Math.floor(at / edge), edge) ? 0 : 255
      )
    );
    expect(Array.from(entry.subarray(40 + edge * edge * 4)).every((byte) => byte === 0)).toBe(true);
  });

  it.each([1, 2, 7, 8, 9, 16, 31, 32, 33, 40, 48, 63, 64, 65])(
    'opens a generated %i x 3 BI_RGB icon with an asymmetric AND mask, pixel for pixel',
    async (width) => {
      installImageHarness();
      const ico = icoFixture(`rgb-${width}x3` as IcoFixtureName);
      expect(entrySize(ico)).toBe(40 + width * 3 * 4 + Math.ceil(width / 32) * 4 * 3);

      const image = await decodeDib(ico);

      expect([image.width, image.height]).toEqual([width, 3]);
      expect(Array.from(image.data)).toEqual(expectedImage(width, 3, (x, y) => maskedPixel(x, y, width)));
    }
  );

  it.each([16, 32])('opens a generated %i-pixel square BI_RGB icon with an asymmetric AND mask', async (edge) => {
    installImageHarness();
    const ico = icoFixture(`rgb-${edge}x${edge}` as IcoFixtureName);
    expect(entrySize(ico)).toBe(40 + edge * edge * 4 + edge * 4);

    const image = await decodeDib(ico);

    expect([image.width, image.height]).toEqual([edge, edge]);
    expect(Array.from(image.data)).toEqual(expectedImage(edge, edge, (x, y) => maskedPixel(x, y, edge)));
    // Row placement, spelled out: the top row has its last column punched, the second row does not.
    expect(image.data[(edge - 1) * 4 + 3]).toBe(0);
    expect(image.data[(edge + edge - 1) * 4 + 3]).toBe(255);
  });

  it.each([9, 33])('ignores set padding bits after the last column of each %i-pixel AND row', async (width) => {
    installImageHarness();

    const image = await decodeDib(icoFixture(`rgb-pad1-${width}x3` as IcoFixtureName));

    expect(Array.from(image.data)).toEqual(expectedImage(width, 3, (x, y) => maskedPixel(x, y, width)));
  });

  it.each([1, 9, 33, 65])(
    'opens a generated %i x 3 24-bpp icon whose only transparency is the AND mask',
    async (width) => {
      installImageHarness();
      const ico = icoFixture(`rgb24-${width}x3` as IcoFixtureName);
      expect(entrySize(ico)).toBe(40 + Math.ceil((width * 24) / 32) * 4 * 3 + Math.ceil(width / 32) * 4 * 3);

      const image = await decodeDib(ico);

      expect(Array.from(image.data)).toEqual(expectedImage(width, 3, (x, y) => maskedPixel(x, y, width)));
    }
  );

  it('opens a generated 33 x 3 8-bpp palette icon with the same DWORD-aligned AND mask', async () => {
    installImageHarness();
    const ico = icoFixture('rgb8-33x3');
    // 40 header bytes, a 16-entry palette, three 36-byte XOR rows (33 indices padded), three 8-byte AND rows.
    expect(entrySize(ico)).toBe(40 + 16 * 4 + 3 * 36 + 3 * 8);
    const paletteColour = (index: number) => [(16 * index) & 255, (255 - 16 * index) & 255, (37 * index) & 255];

    const image = await decodeDib(ico);

    expect(Array.from(image.data)).toEqual(
      expectedImage(33, 3, (x, y) => [
        ...(paletteColour((x + 3 * y) % 16) as [number, number, number]),
        generatedHole(x, y, 33) ? 0 : 255,
      ])
    );
  });

  it('keeps explicit 32-bit alpha across a 33-pixel row, with the AND mask punching through it', async () => {
    installImageHarness();
    const ico = icoFixture('alpha-33x3');
    // 40 header bytes, the 16-byte mask block, 33 * 3 XOR pixels, three 8-byte AND rows: exact, so the
    // wide block reading is the only one that fits.
    expect(entrySize(ico)).toBe(40 + 16 + 33 * 3 * 4 + 3 * 8);

    const image = await decodeDib(ico);

    expect(Array.from(image.data)).toEqual(
      expectedImage(33, 3, (x, y) => [
        ...(generatedRgb(x, y) as [number, number, number]),
        generatedHole(x, y, 33) ? 0 : explicitAlpha(x, y),
      ])
    );
  });

  it.each([
    { name: 'rgb-16x16' as const, count: 1 },
    { name: 'rgb-33x3' as const, count: 1 },
    { name: 'rgb24-33x3' as const, count: 1 },
    { name: 'rgb8-33x3' as const, count: 1 },
    // A writer that left the mask rows unpadded (5 bytes for 33 pixels, not 8) is short by 3 per row.
    { name: 'rgb-33x3' as const, count: 9 },
    { name: 'sips-16x16' as const, count: 1 },
  ])('still refuses $name when its AND mask is $count byte(s) short', async ({ name, count }) => {
    installImageHarness();

    await expect(loadIcoFile(new Blob([shortenEntry(icoFixture(name), count)]))).rejects.toThrow('Invalid ICO file');
    expect(putImageData).not.toHaveBeenCalled();
  });

  /** The test helper, given the generator's pattern: the sweep below relies on it matching the format. */
  const patternDib = (width: number, height: number) =>
    buildDib({
      width,
      height,
      rows: Array.from({ length: height }, (_row, y) => ({
        rgba: Array.from({ length: width }, (_column, x) => [
          ...generatedRgb(x, y),
          generatedHole(x, y, width) ? 0 : 255,
        ]).flat(),
        transparent: Array.from({ length: width }, (_column, x) => generatedHole(x, y, width)),
      })),
    });

  it.each([1, 2, 7, 8, 9, 16, 31, 32, 33, 40, 48, 63, 64, 65])(
    'builds the same %i x 3 XOR and AND bytes in buildDib as the independent generator',
    (width) => {
      const generated = icoFixture(`rgb-${width}x3` as IcoFixtureName).subarray(ICO_HEADER_SIZE + 16);
      const built = patternDib(width, 3);
      expect(built.length).toBe(generated.length);
      expect(Array.from(built.subarray(40))).toEqual(Array.from(generated.subarray(40)));
    }
  );

  it('opens every width from 1 to 65 with exact pixels and row placement', async () => {
    for (let width = 1; width <= 65; width++) {
      installImageHarness();
      const image = await decodeDib(icon(patternDib(width, 3), width, 3));
      expect([width, image.width, image.height]).toEqual([width, width, 3]);
      expect(Array.from(image.data)).toEqual(expectedImage(width, 3, (x, y) => maskedPixel(x, y, width)));
      vi.restoreAllMocks();
    }
  });

  it('reopens a PNG-backed ICO written by encodeIco with the same PNG bytes', async () => {
    installImageHarness();
    const png = new Uint8Array([...pngOf(4, 4), 1, 2, 3, 4]);
    const encoded = new Uint8Array(await (await encodeIco(canvasOf(4, 4, new Blob([png])))).arrayBuffer());
    expect(entrySize(encoded)).toBe(png.length);

    const image = await resolvePngIco(encoded, 4, 4);

    expect(image).toBe(imageStub);
    expect(putImageData).not.toHaveBeenCalled();
    const [source] = vi.mocked(URL.createObjectURL).mock.calls[0] as [Blob];
    expect(source.type).toBe('image/png');
    expect(new Uint8Array(await source.arrayBuffer())).toEqual(png);
  });
});

describe('ICO load lifetime', () => {
  const smallDib = () => buildDib({ width: 1, height: 1, rows: [{ rgba: [21, 43, 65, 255] }] });

  it.each([
    { format: 'PNG', readNumber: 1, range: { start: 0, end: 6 } },
    { format: 'PNG', readNumber: 2, range: { start: 6, end: 22 } },
    { format: 'PNG', readNumber: 3, range: { start: 22, end: 46 } },
    { format: 'DIB', readNumber: 4, range: { start: 22, end: 62 } },
    { format: 'DIB', readNumber: 5, range: { start: 22, end: 70 } },
  ])('stops $format work after read $readNumber settles stale', async ({ format, readNumber, range }) => {
    let settleRead!: () => void;
    const heldRead = new Promise<void>((resolve) => {
      settleRead = resolve;
    });
    let enterRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      enterRead = resolve;
    });
    const input = trackedBlob(icon(format === 'PNG' ? pngOf(1, 1) : smallDib(), 1, 1), (number) => {
      if (number === readNumber) {
        enterRead();
        return heldRead;
      }
    });
    const stale = new Error('superseded');
    let wanted = true;
    installImageHarness();
    // Fail fast if an unchecked continuation reaches conversion.
    vi.mocked(URL.createObjectURL).mockImplementation(() => {
      throw new Error('unexpected native decode');
    });
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(() => {
      throw new Error('unexpected raster work');
    });
    const pending = loadIcoFile(input.blob, () => {
      if (!wanted) throw stale;
    });
    const rejected = expect(pending).rejects.toBe(stale);
    await Promise.race([readStarted, pending]);
    wanted = false;
    settleRead();

    await rejected;
    expect(input.reads).toHaveLength(readNumber);
    expect(input.reads.at(-1)).toEqual(range);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
  });

  it.each(['PNG', 'DIB'])('releases the late %s image only after completion', async (format) => {
    installImageHarness();
    const stale = new Error('superseded');
    let wanted = true;
    const pending = loadIcoFile(new Blob([icon(format === 'PNG' ? pngOf(1, 1) : smallDib(), 1, 1)]), () => {
      if (!wanted) throw stale;
    });
    const rejected = expect(pending).rejects.toBe(stale);
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    const removeAttribute = vi.fn();
    Object.assign(imageStub!, { removeAttribute });
    wanted = false;
    expect(removeAttribute).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    imageStub!.onload!.call(imageStub!, new Event('load'));

    await rejected;
    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(format === 'PNG' ? 1 : 0);
    if (format === 'PNG') expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
  });
});
