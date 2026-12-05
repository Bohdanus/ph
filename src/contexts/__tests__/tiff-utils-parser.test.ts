import { afterEach, describe, expect, it, vi } from 'vitest';
import UTIF from 'utif';
import { deflate, inflate } from 'pako';
import { MAX_TIFF_BYTES } from '../../util/raster-limits.ts';
import { loadTiffFile } from '../tiff-utils.ts';

type TiffEntry = { tag: number; type: number; count: number; value: number };

function blobFromBytes(bytes: Uint8Array, options?: BlobPropertyBag): Blob {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Blob([buffer], options);
}

function writeU16(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function makeTiff(entries: TiffEntry[], payload: Uint8Array = new Uint8Array()): Uint8Array {
  const payloadOffset = 8 + 2 + entries.length * 12 + 4;
  const bytes = new Uint8Array(payloadOffset + payload.length);
  bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  writeU16(bytes, 8, entries.length);

  entries.forEach((entry, index) => {
    const offset = 10 + index * 12;
    writeU16(bytes, offset, entry.tag);
    writeU16(bytes, offset + 2, entry.type);
    writeU32(bytes, offset + 4, entry.count);
    writeU32(bytes, offset + 8, [273, 324, 37500].includes(entry.tag) ? payloadOffset : entry.value);
  });

  writeU32(bytes, payloadOffset - 4, 0);
  bytes.set(payload, payloadOffset);
  return bytes;
}

function packLzwCodes(codes: number[]): Uint8Array {
  const bits: number[] = [];
  let codeWidth = 9;
  let nextCode = 258;
  let hasPrevious = false;
  for (const code of codes) {
    for (let bit = codeWidth - 1; bit >= 0; bit -= 1) {
      bits.push((code >>> bit) & 1);
    }
    if (code === 256) {
      codeWidth = 9;
      nextCode = 258;
      hasPrevious = false;
    } else if (code === 257) {
      break;
    } else if (!hasPrevious) {
      hasPrevious = true;
    } else if (nextCode < 4096) {
      nextCode += 1;
      if (codeWidth < 12 && nextCode + 1 === 1 << codeWidth) {
        codeWidth += 1;
      }
    }
  }
  while (bits.length % 8 !== 0) bits.push(0);
  const bytes = new Uint8Array(bits.length / 8);
  for (let index = 0; index < bits.length; index += 1) {
    bytes[index >>> 3] |= bits[index] << (7 - (index & 7));
  }
  return bytes;
}

function repeatedOffsetPackBitsTiff(compressed: Uint8Array): Uint8Array {
  const entries = [
    { tag: 256, type: 3, count: 1, value: 1 },
    { tag: 257, type: 3, count: 1, value: 2 },
    { tag: 258, type: 3, count: 1, value: 8 },
    { tag: 259, type: 3, count: 1, value: 32773 },
    { tag: 262, type: 3, count: 1, value: 1 },
    { tag: 273, type: 4, count: 2, value: 0 },
    { tag: 277, type: 3, count: 1, value: 1 },
    { tag: 278, type: 4, count: 1, value: 1 },
    { tag: 279, type: 4, count: 2, value: 0 },
    { tag: 284, type: 3, count: 1, value: 1 },
  ];
  const offsetsOffset = 8 + 2 + entries.length * 12 + 4;
  const countsOffset = offsetsOffset + 8;
  const dataOffset = countsOffset + 8;
  const bytes = new Uint8Array(dataOffset + compressed.length);
  bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  writeU16(bytes, 8, entries.length);
  entries.forEach((entry, index) => {
    const offset = 10 + index * 12;
    writeU16(bytes, offset, entry.tag);
    writeU16(bytes, offset + 2, entry.type);
    writeU32(bytes, offset + 4, entry.count);
    writeU32(bytes, offset + 8, entry.tag === 273 ? offsetsOffset : entry.tag === 279 ? countsOffset : entry.value);
  });
  writeU32(bytes, offsetsOffset, dataOffset);
  writeU32(bytes, offsetsOffset + 4, dataOffset);
  writeU32(bytes, countsOffset, compressed.length);
  writeU32(bytes, countsOffset + 4, compressed.length);
  bytes.set(compressed, dataOffset);
  return bytes;
}

function writeU16BigEndian(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function writeU32BigEndian(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function associatedRgba16Tiff(littleEndian = true): Uint8Array {
  const entries = [
    { tag: 256, type: 3, count: 1, value: 1 },
    { tag: 257, type: 3, count: 1, value: 1 },
    { tag: 258, type: 3, count: 4, value: 0 },
    { tag: 259, type: 3, count: 1, value: 1 },
    { tag: 262, type: 3, count: 1, value: 2 },
    { tag: 273, type: 4, count: 1, value: 0 },
    { tag: 277, type: 3, count: 1, value: 4 },
    { tag: 278, type: 4, count: 1, value: 1 },
    { tag: 279, type: 4, count: 1, value: 8 },
    { tag: 284, type: 3, count: 1, value: 1 },
    { tag: 338, type: 3, count: 1, value: 1 },
  ];
  const bitsOffset = 8 + 2 + entries.length * 12 + 4;
  const dataOffset = bitsOffset + 8;
  const bytes = new Uint8Array(dataOffset + 8);
  bytes.set(littleEndian ? [0x49, 0x49, 42, 0, 8, 0, 0, 0] : [0x4d, 0x4d, 0, 42, 0, 0, 0, 8]);
  const writeU16Endian = littleEndian ? writeU16 : writeU16BigEndian;
  const writeU32Endian = littleEndian ? writeU32 : writeU32BigEndian;
  writeU16Endian(bytes, 8, entries.length);
  entries.forEach((entry, index) => {
    const offset = 10 + index * 12;
    writeU16Endian(bytes, offset, entry.tag);
    writeU16Endian(bytes, offset + 2, entry.type);
    writeU32Endian(bytes, offset + 4, entry.count);
    const value = entry.tag === 258 ? bitsOffset : entry.tag === 273 ? dataOffset : entry.value;
    if (entry.type === 3 && entry.count === 1) writeU16Endian(bytes, offset + 8, value);
    else writeU32Endian(bytes, offset + 8, value);
  });
  writeU32Endian(bytes, bitsOffset - 4, 0);
  [16, 16, 16, 16].forEach((bits, index) => writeU16Endian(bytes, bitsOffset + index * 2, bits));
  bytes.set(littleEndian ? [0xff, 0x00, 0, 0, 0, 0, 0, 0x10] : [0x00, 0xff, 0, 0, 0, 0, 0x10, 0x00], dataOffset);
  return bytes;
}

function onePixelTiff(
  compression: number,
  compressed: Uint8Array,
  rowsPerStrip = 1,
  width = 1,
  planarConfiguration = 1,
  additionalEntries: TiffEntry[] = [],
  height = 1
): Uint8Array {
  const entries = [
    { tag: 256, type: 3, count: 1, value: width },
    { tag: 257, type: 3, count: 1, value: height },
    { tag: 258, type: 3, count: 1, value: 8 },
    { tag: 259, type: 3, count: 1, value: compression },
    { tag: 262, type: 3, count: 1, value: 1 },
    { tag: 273, type: 4, count: 1, value: 0 },
    { tag: 277, type: 3, count: 1, value: 1 },
    { tag: 278, type: 4, count: 1, value: rowsPerStrip },
    { tag: 279, type: 4, count: 1, value: compressed.length },
    { tag: 284, type: 3, count: 1, value: planarConfiguration },
    ...additionalEntries,
  ];
  return makeTiff(entries, compressed);
}

function multiSamplePredictorTiff(bitsPerSample: number[], compressed: Uint8Array): Uint8Array {
  const entryCount = 11;
  const bitsOffset = 8 + 2 + entryCount * 12 + 4;
  const dataOffset = bitsOffset + bitsPerSample.length * 2;
  const entries = [
    { tag: 256, type: 3, count: 1, value: 2 },
    { tag: 257, type: 3, count: 1, value: 1 },
    { tag: 258, type: 3, count: bitsPerSample.length, value: bitsOffset },
    { tag: 259, type: 3, count: 1, value: 8 },
    { tag: 262, type: 3, count: 1, value: 2 },
    { tag: 273, type: 4, count: 1, value: dataOffset },
    { tag: 277, type: 3, count: 1, value: bitsPerSample.length },
    { tag: 278, type: 4, count: 1, value: 1 },
    { tag: 279, type: 4, count: 1, value: compressed.length },
    { tag: 284, type: 3, count: 1, value: 1 },
    { tag: 317, type: 3, count: 1, value: 2 },
  ];
  const bytes = new Uint8Array(dataOffset + compressed.length);
  bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  writeU16(bytes, 8, entries.length);
  entries.forEach((entry, index) => {
    const offset = 10 + index * 12;
    writeU16(bytes, offset, entry.tag);
    writeU16(bytes, offset + 2, entry.type);
    writeU32(bytes, offset + 4, entry.count);
    writeU32(bytes, offset + 8, entry.value);
  });
  bitsPerSample.forEach((bits, index) => writeU16(bytes, bitsOffset + index * 2, bits));
  writeU32(bytes, bitsOffset - 4, 0);
  bytes.set(compressed, dataOffset);
  return bytes;
}

const originalCanvasToBlob = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'toBlob');
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
let capturedImage: HTMLImageElement | null = null;
let capturedImageData: ImageData | null = null;

function installCanvasHarness() {
  capturedImage = null;
  capturedImageData = null;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    }),
    putImageData: (imageData: ImageData) => {
      capturedImageData = imageData;
    },
  } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value: (callback: BlobCallback) => callback(new Blob(['decoded'], { type: 'image/png' })),
  });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:tiff-parser-test' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  vi.stubGlobal(
    'Image',
    class {
      onload: HTMLImageElement['onload'] = null;
      onerror: HTMLImageElement['onerror'] = null;
      src = '';
      constructor() {
        capturedImage = this as unknown as HTMLImageElement;
      }
    }
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCanvasToBlob) Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', originalCanvasToBlob);
  else delete (HTMLCanvasElement.prototype as unknown as { toBlob?: unknown }).toBlob;
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe('TIFF parser preflight', () => {
  it.each([true, false])(
    'unpremultiplies real associated RGBA16 TIFF samples (little-endian: %s)',
    async (littleEndian) => {
      installCanvasHarness();
      const bytes = associatedRgba16Tiff(littleEndian);
      const decodeImage = vi.spyOn(UTIF, 'decodeImage');
      let fallbackDetails: unknown;
      const originalToRGBA8 = UTIF.toRGBA8;
      const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
        fallbackDetails = {
          isLE: (page as unknown as { isLE: boolean }).isLE,
          t258: page.t258,
          t262: page.t262,
          t277: page.t277,
          t338: page.t338,
          data: Array.from(page.data as Uint8Array),
        };
        return originalToRGBA8(page);
      });
      const pending = loadTiffFile(blobFromBytes(bytes));

      await vi.waitFor(() => expect(capturedImage).not.toBeNull());
      capturedImage!.onload!.call(capturedImage!, new Event('load'));
      await expect(pending).resolves.toBe(capturedImage);

      const decodedPage = decodeImage.mock.calls[0][1] as unknown as { isLE: boolean };
      expect(decodedPage.isLE).toBe(littleEndian);
      expect(toRGBA8, JSON.stringify(fallbackDetails)).not.toHaveBeenCalled();
      expect(Array.from(capturedImageData!.data)).toEqual([16, 0, 0, 16]);
    }
  );

  it('decodes a valid Deflate stream whose compressed size equals its raster size', async () => {
    const stream = new Uint8Array([0x78, 0x9c, 0x63, 0x80, 0x03, 0, 0, 10, 0, 1]);
    expect(stream.length).toBe(10);
    expect(Array.from(inflate(stream))).toEqual(new Array(10).fill(0));
    const bytes = onePixelTiff(8, stream, 1, 10);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array(10));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('rejects an oversized file before materializing its ArrayBuffer', async () => {
    const file = new Blob(['small']);
    Object.defineProperty(file, 'size', { value: MAX_TIFF_BYTES + 1 });
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    Object.defineProperty(file, 'arrayBuffer', { value: arrayBuffer });

    await expect(loadTiffFile(file)).rejects.toThrow(
      `TIFF file is too large to open (${MAX_TIFF_BYTES + 1} bytes). Maximum is ${MAX_TIFF_BYTES} bytes.`
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects a huge IFD value count before UTIF allocates its tag array', async () => {
    const bytes = new Uint8Array(26);
    bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    writeU16(bytes, 8, 1);
    writeU16(bytes, 10, 256);
    writeU16(bytes, 12, 3);
    writeU32(bytes, 14, 0xffffffff);
    writeU32(bytes, 18, 26);
    writeU32(bytes, 22, 0);

    const originalDecode = UTIF.decode;
    const tiffInternals = UTIF as typeof UTIF & { _readIFD: unknown };
    const originalReadIfd = tiffInternals._readIFD;
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF file is malformed: IFD values exceed the parser budget.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(UTIF.decode).toBe(originalDecode);
    expect(tiffInternals._readIFD).toBe(originalReadIfd);
  });

  it('caps byte-valued IFD arrays before UTIF creates a huge JavaScript array', async () => {
    const bytes = new Uint8Array(26);
    bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    writeU16(bytes, 8, 1);
    writeU16(bytes, 10, 65000);
    writeU16(bytes, 12, 7);
    writeU32(bytes, 14, 1_000_001);
    writeU32(bytes, 18, 26);
    writeU32(bytes, 22, 0);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF file is malformed: IFD values exceed the parser budget.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects a self-linked next-IFD before the parser loops forever', async () => {
    const bytes = new Uint8Array([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 8, 0, 0, 0]);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF file is malformed: IFD directory graph contains a cycle or duplicate offset.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects ASCII Compression instead of treating it as the uncompressed default', async () => {
    const bytes = makeTiff([
      { tag: 256, type: 3, count: 1, value: 1 },
      { tag: 257, type: 3, count: 1, value: 1 },
      { tag: 258, type: 3, count: 1, value: 8 },
      { tag: 259, type: 2, count: 2, value: 0x38 },
    ]);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF file is malformed: tag t259 values must be safe integers greater than or equal to 1.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('reads typed-array dimensions and applies the pixel ceiling before decodeImage', async () => {
    const bytes = makeTiff([
      { tag: 256, type: 1, count: 1, value: 255 },
      { tag: 257, type: 4, count: 1, value: 1_000_000 },
    ]);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      /TIFF image is too large to open \(255.*1000000\)/
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('clamps a valid RowsPerStrip larger than the image before UTIF postprocessing', async () => {
    const bytes = onePixelTiff(1, new Uint8Array([91]), 0xffffffff);
    const originalRows = [0xffffffff];
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation(() => {
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(decodeImage).toHaveBeenCalledOnce();
    expect(toRGBA8).toHaveBeenCalledOnce();
    const page = decodeImage.mock.calls[0][1] as unknown as { t278: number[] };
    expect(page.t278).toEqual(originalRows);
  });

  it('bounds LZW reads at the strip boundary when EOI is missing', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 91]), 1, 2);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF LZW stream exceeds its compressed segment.');
    expect(decodeImage).toHaveBeenCalledOnce();
  });

  it('decodes a same-length PackBits stream instead of treating it as raw bytes', async () => {
    const bytes = onePixelTiff(32773, new Uint8Array([0xff, 0x7f]), 1, 2);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([0x7f, 0x7f]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('decodes PackBits from the exact compressed-segment offset', async () => {
    const bytes = onePixelTiff(32773, new Uint8Array([0, 91]));
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([91]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('rejects uncompressed strip byte counts that disagree with the raster geometry', async () => {
    const bytes = onePixelTiff(1, new Uint8Array([91, 92]));
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF uncompressed segment byte count does not match its geometry.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('limits compressed input work relative to the decoded segment size', async () => {
    const oversizedCompressedSegment = new Uint8Array(65_541).fill(0x80);
    const bytes = onePixelTiff(32773, oversizedCompressedSegment);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF compressed segment exceeds its decode budget.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('charges repeated compressed-strip references to one page-wide work budget', async () => {
    const compressed = new Uint8Array(65_540).fill(0x80);
    compressed.set([0, 91], compressed.length - 2);
    const bytes = repeatedOffsetPackBitsTiff(compressed);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF raster work exceeds its decode budget.');
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects PackBits literals that cross the compressed-segment boundary', async () => {
    const bytes = onePixelTiff(32773, new Uint8Array([1, 91]));

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF PackBits literal exceeds its compressed segment.'
    );
  });

  it('rejects PackBits runs that cross the decoded target boundary', async () => {
    const bytes = onePixelTiff(32773, new Uint8Array([129, 91]));

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF PackBits output exceeds its target buffer.');
  });

  it('rejects a missing required PhotometricInterpretation before raster decoding', async () => {
    const bytes = makeTiff(
      [
        { tag: 256, type: 3, count: 1, value: 1 },
        { tag: 257, type: 3, count: 1, value: 1 },
        { tag: 258, type: 3, count: 1, value: 8 },
        { tag: 259, type: 3, count: 1, value: 1 },
        { tag: 273, type: 4, count: 1, value: 0 },
        { tag: 277, type: 3, count: 1, value: 1 },
        { tag: 278, type: 4, count: 1, value: 1 },
        { tag: 279, type: 4, count: 1, value: 1 },
        { tag: 284, type: 3, count: 1, value: 1 },
      ],
      new Uint8Array([17])
    );
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF file is malformed: PhotometricInterpretation is missing.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it.each([2, 3, 4, 6, 7, 32767, 32809, 34713])(
    'rejects unbounded UTIF compression method %i before dispatch',
    async (compression) => {
      const bytes = onePixelTiff(compression, new Uint8Array([91]));
      const decodeImage = vi.spyOn(UTIF, 'decodeImage');

      await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
        'TIFF compression method ' + compression + ' is not supported.'
      );
      expect(decodeImage).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'reverses raw one-bit data for TIFF FillOrder 2 with explicit BitsPerSample=%s',
    async (includeBitsPerSample) => {
      const bytes = makeTiff(
        [
          { tag: 256, type: 3, count: 1, value: 1 },
          { tag: 257, type: 3, count: 1, value: 1 },
          ...(includeBitsPerSample ? [{ tag: 258, type: 3, count: 1, value: 1 }] : []),
          { tag: 259, type: 3, count: 1, value: 1 },
          { tag: 262, type: 3, count: 1, value: 1 },
          { tag: 266, type: 3, count: 1, value: 2 },
          { tag: 273, type: 4, count: 1, value: 0 },
          { tag: 277, type: 3, count: 1, value: 1 },
          { tag: 278, type: 4, count: 1, value: 1 },
          { tag: 279, type: 4, count: 1, value: 1 },
          { tag: 284, type: 3, count: 1, value: 1 },
        ],
        new Uint8Array([0x01])
      );
      const originalToRgba = UTIF.toRGBA8;
      const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
        expect(page.data).toEqual(new Uint8Array([0x80]));
        expect(originalToRgba(page)[0]).toBe(255);
        throw new Error('raster reached');
      });

      await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
      expect(toRGBA8).toHaveBeenCalledOnce();
    }
  );

  it.each([2, 3, 4])('rejects unsupported SampleFormat %i before raster decoding', async (format) => {
    const bytes = onePixelTiff(1, new Uint8Array([91]), 1, 1, 1, [{ tag: 339, type: 3, count: 1, value: format }]);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF SampleFormat must describe unsigned integer samples.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects CFA pattern metadata rather than skipping big-endian sample conversion', async () => {
    const bytes = onePixelTiff(1, new Uint8Array([0, 91]), 1, 1, 1, [{ tag: 33422, type: 7, count: 1, value: 0 }]);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF CFA pattern data is not supported.');
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('requires an ExtraSamples descriptor for four-channel RGB', async () => {
    const bytes = multiSamplePredictorTiff([8, 8, 8, 8], deflate(new Uint8Array(8)));
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF RGB data with four samples needs one supported ExtraSamples value.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects PlanarConfiguration 2 before the unsupported chunky decoder runs', async () => {
    const bytes = onePixelTiff(1, new Uint8Array([91]), 1, 1, 2);
    const decodeImage = vi.spyOn(UTIF, 'decodeImage');

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow(
      'TIFF PlanarConfiguration 2 is not supported by this decoder.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('reconstructs horizontal differencing after Deflate decoding', async () => {
    const compressed = deflate(new Uint8Array([100, 50]));
    const bytes = makeTiff(
      [
        { tag: 256, type: 3, count: 1, value: 2 },
        { tag: 257, type: 3, count: 1, value: 1 },
        { tag: 258, type: 3, count: 1, value: 8 },
        { tag: 259, type: 3, count: 1, value: 8 },
        { tag: 262, type: 3, count: 1, value: 1 },
        { tag: 273, type: 4, count: 1, value: 0 },
        { tag: 277, type: 3, count: 1, value: 1 },
        { tag: 278, type: 4, count: 1, value: 1 },
        { tag: 279, type: 4, count: 1, value: compressed.length },
        { tag: 284, type: 3, count: 1, value: 1 },
        { tag: 317, type: 3, count: 1, value: 2 },
      ],
      compressed
    );
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([100, 150]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('reconstructs horizontal differencing after LZW decoding', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 100, 50, 257]), 1, 2, 1, [
      { tag: 317, type: 3, count: 1, value: 2 },
    ]);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([100, 150]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('reconstructs horizontal differencing per channel for 8-bit RGB', async () => {
    const compressed = deflate(new Uint8Array([100, 120, 140, 10, 20, 30]));
    const bytes = multiSamplePredictorTiff([8, 8, 8], compressed);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([100, 120, 140, 110, 140, 170]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('reconstructs horizontal differencing per channel for 16-bit RGB', async () => {
    const compressed = deflate(
      new Uint8Array([0xe8, 0x03, 0xd0, 0x07, 0xb8, 0x0b, 0x0a, 0x00, 0x14, 0x00, 0x1e, 0x00])
    );
    const bytes = multiSamplePredictorTiff([16, 16, 16], compressed);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(
        new Uint8Array([0xe8, 0x03, 0xd0, 0x07, 0xb8, 0x0b, 0xf2, 0x03, 0xe4, 0x07, 0xd6, 0x0b])
      );
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('streams a one-byte Deflate strip through a one-byte output chunk', async () => {
    const bytes = onePixelTiff(8, deflate(new Uint8Array([73])));
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([73]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('accepts a valid LZW stream with Clear, pixel, and EOI codes', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 91, 257]));
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation(() => {
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('decodes a short LZW stream without UTIF four-byte copy padding', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 65, 66, 257]), 1, 2);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([65, 66]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('matches UTIF output across the TIFF LZW code-width transition', async () => {
    const width = 600;
    const compressed = packLzwCodes([256, ...new Array(width).fill(0), 257]);
    const utifOutput = new Uint8Array(width + 4);
    const decoder = UTIF.decode as typeof UTIF.decode & {
      _decodeLZW?: (data: Uint8Array, offset: number, target: Uint8Array, targetOffset: number) => void;
    };
    expect(decoder._decodeLZW).toBeTypeOf('function');
    decoder._decodeLZW!(compressed, 0, utifOutput, 0);
    expect(utifOutput.slice(0, width)).toEqual(new Uint8Array(width));

    const bytes = onePixelTiff(5, compressed, 1, width);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array(width));
      throw new Error('raster reached');
    });
    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('decodes a valid LZW strip whose KwKwK phrases exceed UTIF scratch capacity', async () => {
    const maxPhraseLength = 2047;
    const codes = [256, 0, ...Array.from({ length: maxPhraseLength - 1 }, (_, index) => 258 + index), 257];
    const compressed = packLzwCodes(codes);
    const width = 2047;
    const height = 1024;
    const expectedBytes = width * height;
    expect(expectedBytes).toBe((maxPhraseLength * (maxPhraseLength + 1)) / 2);
    const bytes = onePixelTiff(5, compressed, height, width, 1, [], height);
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      const pageData = page.data as Uint8Array;
      expect(pageData).toHaveLength(expectedBytes);
      expect(pageData[0]).toBe(0);
      expect(pageData[expectedBytes - 1]).toBe(0);
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('rejects LZW codes beyond the next available dictionary entry', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 65, 260, 257]));

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF LZW dictionary code is invalid.');
  });

  it('uses the declared byte count for a padded single raw tile', async () => {
    const tile = new Uint8Array(16 * 16).fill(91);
    const bytes = makeTiff(
      [
        { tag: 256, type: 3, count: 1, value: 1 },
        { tag: 257, type: 3, count: 1, value: 1 },
        { tag: 258, type: 3, count: 1, value: 8 },
        { tag: 259, type: 3, count: 1, value: 1 },
        { tag: 262, type: 3, count: 1, value: 1 },
        { tag: 277, type: 3, count: 1, value: 1 },
        { tag: 284, type: 3, count: 1, value: 1 },
        { tag: 322, type: 4, count: 1, value: 16 },
        { tag: 323, type: 4, count: 1, value: 16 },
        { tag: 324, type: 4, count: 1, value: 0 },
        { tag: 325, type: 4, count: 1, value: tile.length },
      ],
      tile
    );
    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation((page) => {
      expect(page.data).toEqual(new Uint8Array([91]));
      throw new Error('raster reached');
    });

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('rejects nested MakerNote depth and restores UTIF for the next image', async () => {
    const nestedTiff = (depth: number): Uint8Array => {
      if (depth === 0) return makeTiff([]);
      const nested = nestedTiff(depth - 1);
      const note = new Uint8Array(10 + nested.length);
      note.set([78, 105, 107, 111, 110]);
      note.set(nested, 10);
      return makeTiff([{ tag: 37500, type: 7, count: note.length, value: 0 }], note);
    };
    const originalDecode = UTIF.decode;
    const tiffInternals = UTIF as typeof UTIF & { _readIFD: unknown };
    const originalReadIfd = tiffInternals._readIFD;

    await expect(loadTiffFile(blobFromBytes(nestedTiff(40)))).rejects.toThrow(
      'TIFF file is malformed: IFD directory location or nesting is out of bounds.'
    );
    expect(UTIF.decode).toBe(originalDecode);
    expect(tiffInternals._readIFD).toBe(originalReadIfd);

    const toRGBA8 = vi.spyOn(UTIF, 'toRGBA8').mockImplementation(() => {
      throw new Error('raster reached');
    });
    await expect(loadTiffFile(blobFromBytes(onePixelTiff(1, new Uint8Array([91]))))).rejects.toThrow('raster reached');
    expect(toRGBA8).toHaveBeenCalledOnce();
  });

  it('stops LZW output when a strip expands beyond its target', async () => {
    const bytes = onePixelTiff(5, packLzwCodes([256, 91, 92, 257]));

    await expect(loadTiffFile(blobFromBytes(bytes))).rejects.toThrow('TIFF LZW output exceeds its target buffer.');
  });
});
