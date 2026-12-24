import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadIcoFile } from '../ico-utils.ts';
import { imageDataToImage } from '../raster-utils.ts';

vi.mock('../raster-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../raster-utils.ts')>();
  return {
    ...actual,
    imageDataToImage: vi.fn((data: unknown) => Promise.resolve(data as HTMLImageElement)),
  };
});

type ReadRange = { start: number; end: number };
type Decoded = { data: Uint8ClampedArray; width: number; height: number };

/**
 * A Blob-shaped test input whose logical size can be much larger than its backing bytes. It lets
 * the test model a directory entry inside a 1 GiB file without allocating that file; any attempted
 * read outside the supplied small fixture throws the sentinel below.
 */
function virtualBlob(bytes: Uint8Array<ArrayBuffer>, reportedSize = bytes.byteLength) {
  const reads: ReadRange[] = [];

  function makeSlice(start: number, size: number): Blob {
    const blobLike = {
      size,
      slice(sliceStart = 0, sliceEnd = size) {
        const from = sliceStart < 0 ? Math.max(size + sliceStart, 0) : Math.min(sliceStart, size);
        const to = sliceEnd < 0 ? Math.max(size + sliceEnd, 0) : Math.min(sliceEnd, size);
        const boundedEnd = Math.max(from, to);
        return makeSlice(start + from, boundedEnd - from);
      },
      async arrayBuffer() {
        reads.push({ start, end: start + size });
        const materialized = bytes.slice(start, start + size);
        if (materialized.byteLength !== size) {
          throw new Error('test sentinel: attempted to read unbacked virtual bytes');
        }
        return materialized.buffer as ArrayBuffer;
      },
    };
    return blobLike as Blob;
  }

  return { blob: makeSlice(0, reportedSize), reads };
}

function oneEntryIco(dib: Uint8Array<ArrayBuffer>, declaredEntrySize = dib.byteLength, width = 1, height = 1) {
  const bytes = new Uint8Array(22 + dib.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  bytes[6] = width;
  bytes[7] = height;
  view.setUint16(10, 1, true);
  view.setUint16(12, 32, true);
  view.setUint32(14, declaredEntrySize, true);
  view.setUint32(18, 22, true);
  bytes.set(dib, 22);
  return bytes;
}

function onePixelRgbDib() {
  const dib = new Uint8Array(48);
  const view = new DataView(dib.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, 1, true);
  view.setInt32(8, 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  view.setUint32(20, 4, true);
  dib.set([3, 2, 1, 255], 40); // bottom-up BGRA XOR row
  dib[44] = 0; // DWORD-padded 1-bpp AND row
  return dib;
}

function paddedBitfieldsDib() {
  const dib = new Uint8Array(76);
  const view = new DataView(dib.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, 3, true);
  view.setInt32(8, 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  view.setUint32(16, 3, true); // BI_BITFIELDS
  view.setUint32(20, 12, true);
  view.setUint32(40, 0x00ff0000, true);
  view.setUint32(44, 0x0000ff00, true);
  view.setUint32(48, 0x000000ff, true);
  view.setUint32(52, 0xff000000, true);
  dib.set([30, 20, 10, 64, 60, 50, 40, 192, 90, 80, 70, 128], 56);
  dib[68] = 0x20; // AND mask overrides the third pixel's explicit alpha
  dib.fill(0xee, 72); // harmless trailing bytes must not be read as part of the bounded DIB
  return dib;
}

function installDecodeSentinels() {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unexpected');
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
  const imageConstructor = vi.fn();
  vi.stubGlobal('Image', imageConstructor);
  return { createObjectURL, getContext, imageConstructor };
}

function expectNoDecodeStarted(sentinels: ReturnType<typeof installDecodeSentinels>) {
  expect(vi.mocked(imageDataToImage)).not.toHaveBeenCalled();
  expect(sentinels.createObjectURL).not.toHaveBeenCalled();
  expect(sentinels.getContext).not.toHaveBeenCalled();
  expect(sentinels.imageConstructor).not.toHaveBeenCalled();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ICO selected DIB read bounds (PEWORK-1389)', () => {
  it('reads only the validated DIB range for a selected entry that declares an in-range 1 GiB payload', async () => {
    const sentinels = installDecodeSentinels();
    const dib = onePixelRgbDib();
    const hugeEntrySize = 1_073_741_824;
    const bytes = oneEntryIco(dib, hugeEntrySize);
    const input = virtualBlob(bytes, 22 + hugeEntrySize);

    const decoded = (await loadIcoFile(input.blob)) as unknown as Decoded;

    expect([decoded.width, decoded.height]).toEqual([1, 1]);
    expect(Array.from(decoded.data)).toEqual([1, 2, 3, 255]);
    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
      { start: 22, end: 70 },
    ]);
    expect(input.reads.every(({ start, end }) => end - start <= 48)).toBe(true);
    expect(sentinels.createObjectURL).not.toHaveBeenCalled();
    expect(sentinels.getContext).not.toHaveBeenCalled();
    expect(sentinels.imageConstructor).not.toHaveBeenCalled();
    expect(vi.mocked(imageDataToImage)).toHaveBeenCalledOnce();
  });

  it('rejects a huge DIB-header declaration after the fixed header read and before decode', async () => {
    const sentinels = installDecodeSentinels();
    const dib = onePixelRgbDib();
    new DataView(dib.buffer).setUint32(0, 1_073_741_824, true);
    const bytes = oneEntryIco(dib, 1_073_741_824);
    const input = virtualBlob(bytes, 22 + 1_073_741_824);

    await expect(loadIcoFile(input.blob)).rejects.toThrow('Invalid ICO file');

    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
    ]);
    expect(input.reads.every(({ start, end }) => end - start <= 40)).toBe(true);
    expectNoDecodeStarted(sentinels);
  });

  it('rejects a palette count beyond the decoder-supported range without reading palette bytes', async () => {
    const sentinels = installDecodeSentinels();
    const dib = onePixelRgbDib();
    const view = new DataView(dib.buffer);
    view.setUint16(14, 8, true);
    view.setUint32(32, 0xffffffff, true);
    const bytes = oneEntryIco(dib, 1_073_741_824);
    const input = virtualBlob(bytes, 22 + 1_073_741_824);

    await expect(loadIcoFile(input.blob)).rejects.toThrow('Invalid ICO file');

    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
    ]);
    expect(input.reads.every(({ start, end }) => end - start <= 40)).toBe(true);
    expectNoDecodeStarted(sentinels);
  });

  it.each([
    ['a plane count other than one', 12, 0, 'Invalid BMP dimensions'],
    ['an unsupported color depth', 14, 12, 'Unsupported BMP color depth'],
    ['an unsupported compression', 16, 1, 'Unsupported BMP compression'],
  ])('names %s and refuses it before reading pixel bytes', async (_label, fieldOffset, value, message) => {
    const sentinels = installDecodeSentinels();
    const dib = onePixelRgbDib();
    new DataView(dib.buffer).setUint16(fieldOffset, value, true);
    const input = virtualBlob(oneEntryIco(dib));

    await expect(loadIcoFile(input.blob)).rejects.toThrow(message);

    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
    ]);
    expectNoDecodeStarted(sentinels);
  });

  it('refuses BI_BITFIELDS header sizes the BMP decoder rejects before reading pixel bytes', async () => {
    const sentinels = installDecodeSentinels();
    const dib = paddedBitfieldsDib();
    new DataView(dib.buffer).setUint32(0, 41, true);
    const input = virtualBlob(oneEntryIco(dib, dib.byteLength, 3));

    await expect(loadIcoFile(input.blob)).rejects.toThrow();

    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
    ]);
    expectNoDecodeStarted(sentinels);
  });

  it('keeps bounded reads and exact alpha plus AND-mask behavior for a padded 16-byte bitfield block', async () => {
    const sentinels = installDecodeSentinels();
    const dib = paddedBitfieldsDib();
    const input = virtualBlob(oneEntryIco(dib, dib.byteLength, 3));

    const decoded = (await loadIcoFile(input.blob)) as unknown as Decoded;

    expect([decoded.width, decoded.height]).toEqual([3, 1]);
    expect(Array.from(decoded.data)).toEqual([10, 20, 30, 64, 40, 50, 60, 192, 70, 80, 90, 0]);
    expect(input.reads).toEqual([
      { start: 0, end: 6 },
      { start: 6, end: 22 },
      { start: 22, end: 46 },
      { start: 22, end: 62 },
      { start: 22, end: 94 },
    ]);
    expect(input.reads.some(({ start, end }) => start < 98 && end > 94)).toBe(false);
    expect(sentinels.createObjectURL).not.toHaveBeenCalled();
    expect(sentinels.getContext).not.toHaveBeenCalled();
    expect(sentinels.imageConstructor).not.toHaveBeenCalled();
    expect(vi.mocked(imageDataToImage)).toHaveBeenCalledOnce();
  });
});
