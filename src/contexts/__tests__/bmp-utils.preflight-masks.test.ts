/**
 * PEWORK-2320: a BI_BITFIELDS file with channel masks the direct decoder refuses is refused from its header and mask
 * block alone, not after its whole raster has been read.
 */
import { describe, expect, it, vi } from 'vitest';

const decoded = vi.hoisted(() => [] as Array<{ data: Uint8ClampedArray; width: number; height: number }>);
vi.mock('../raster-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../raster-utils.ts')>()),
  imageDataToImage: vi.fn(async (image: { data: Uint8ClampedArray; width: number; height: number }) => {
    decoded.push(image);
    return {} as HTMLImageElement;
  }),
}));

import { decodeBmp, loadBmpFile, preflightBmpFile } from '../bmp-utils.ts';

const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

type Spec = { dibSize: number; bitsPerPixel: 16 | 32; masks: readonly number[]; pixel: number };

const maskAt = ({ dibSize }: Spec) => (dibSize >= 52 ? 54 : 14 + dibSize);
const pixelAt = ({ dibSize }: Spec) => 14 + dibSize + (dibSize < 52 ? 12 : 0);

/** A 1x1 BI_BITFIELDS BMP with the masks where decodeBmp reads them. */
function bmp(spec: Spec, declaredPixelOffset = pixelAt(spec)): Uint8Array {
  const bytes = new Uint8Array(pixelAt(spec) + 4);
  const put = (offset: number, values: number[]) => values.forEach((v, i) => (bytes[offset + i] = v));
  put(0, [0x42, 0x4d, ...u32(bytes.length), 0, 0, 0, 0, ...u32(declaredPixelOffset)]);
  put(14, u32(spec.dibSize));
  put(18, u32(1));
  put(22, u32(1));
  put(26, u16(1));
  put(28, u16(spec.bitsPerPixel));
  put(30, u32(3));
  put(maskAt(spec), spec.masks.flatMap(u32));
  put(pixelAt(spec), u32(spec.pixel));
  return bytes;
}

/** The file, and every byte range that was actually read from it. */
function watched(bytes: Uint8Array) {
  const file = new Blob([bytes as BlobPart], { type: 'image/bmp' });
  const reads: Array<[number, number]> = [];
  const slice = file.slice.bind(file);
  file.slice = (start = 0, end = file.size, type?: string) => {
    const part = slice(start, end, type);
    const read = part.arrayBuffer.bind(part);
    part.arrayBuffer = () => {
      reads.push([start, end]);
      return read();
    };
    return part;
  };
  return { file, reads };
}

const RGB565 = { bitsPerPixel: 16, masks: [0xf800, 0x07e0, 0x001f], pixel: 0xf800 } as const;

const refused: Array<[string, Spec]> = [
  ['a mask with a gap, 40-byte header', { dibSize: 40, ...RGB565, masks: [0xa800, 0x07e0, 0x001f] }],
  ['overlapping masks, 40-byte header', { dibSize: 40, ...RGB565, masks: [0xf800, 0x0fe0, 0x001f] }],
  ['a mask wider than 16-bit pixels', { dibSize: 40, ...RGB565, masks: [0x1f0000, 0x07e0, 0x001f] }],
  ['overlapping masks inside a 52-byte header', { dibSize: 52, ...RGB565, masks: [0xf800, 0x0fe0, 0x001f] }],
  [
    'an alpha mask over red in a 56-byte header',
    { dibSize: 56, bitsPerPixel: 32, masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0x00ff0000], pixel: 0 },
  ],
];

const accepted: Array<[string, Spec, number[]]> = [
  ['RGB565, masks after a 40-byte header', { dibSize: 40, ...RGB565 }, [255, 0, 0, 255]],
  ['RGB565 inside a 52-byte header', { dibSize: 52, ...RGB565 }, [255, 0, 0, 255]],
  [
    '32-bit with three masks in a 52-byte header',
    { dibSize: 52, bitsPerPixel: 32, masks: [0x00ff0000, 0x0000ff00, 0x000000ff], pixel: 0x80102030 },
    [16, 32, 48, 255],
  ],
  [
    '32-bit with an alpha mask',
    { dibSize: 56, bitsPerPixel: 32, masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000], pixel: 0x80102030 },
    [16, 32, 48, 128],
  ],
  [
    '32-bit with no alpha mask',
    { dibSize: 56, bitsPerPixel: 32, masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0], pixel: 0x80102030 },
    [16, 32, 48, 255],
  ],
];

const maskRange = (spec: Spec): [number, number] => [
  maskAt(spec),
  maskAt(spec) + (spec.bitsPerPixel === 32 && spec.dibSize >= 56 ? 16 : 12),
];

describe('preflightBmpFile and BI_BITFIELDS channel masks', () => {
  it.each(refused)('refuses %s without reading the raster', async (_name, spec) => {
    const { file, reads } = watched(bmp(spec));
    decoded.length = 0;

    await expect(loadBmpFile(file)).rejects.toThrow('Invalid BMP bitfield mask');

    expect(reads).toEqual([[0, 54], maskRange(spec)]);
    expect(decoded).toHaveLength(0);
    // The same words the direct decoder uses.
    expect(() => decodeBmp(bmp(spec).buffer as ArrayBuffer)).toThrow('Invalid BMP bitfield mask');
  });

  it.each(accepted)('still opens %s with the same pixel', async (_name, spec, rgba) => {
    const { file, reads } = watched(bmp(spec));
    decoded.length = 0;

    await loadBmpFile(file);

    // Header, masks, then the raster once.
    expect(reads).toEqual([[0, 54], maskRange(spec), [0, pixelAt(spec) + 4]]);
    expect(decoded.map((image) => Array.from(image.data))).toEqual([rgba]);
  });

  it('stops before the raster when the request is superseded during the mask read', async () => {
    const { file, reads } = watched(bmp({ dibSize: 40, ...RGB565 }));
    const slice = vi.spyOn(file, 'slice');

    await expect(
      preflightBmpFile(file, {
        checkWanted: () => {
          if (reads.length === 2) throw new Error('superseded');
        },
      })
    ).rejects.toThrow('superseded');

    expect(slice.mock.calls.map(([start, end]) => [start, end])).toEqual([
      [0, 54],
      [54, 66],
    ]);
  });

  it('keeps the earlier refusal for a file that is also truncated', async () => {
    const spec = refused[0][1];
    const { file } = watched(bmp(spec, pixelAt(spec) + 4));

    await expect(preflightBmpFile(file)).rejects.toThrow('Invalid BMP pixel data range');
  });

  // The clipboard hands these bytes to the browser's decoder, which has its own mask rules.
  it('leaves the native-decode route as it was', async () => {
    const { file, reads } = watched(bmp(refused[0][1]));

    await expect(preflightBmpFile(file, { allowNativeCompression: true })).resolves.toBeInstanceOf(Blob);

    expect(reads).toEqual([[0, 54]]);
  });
});
