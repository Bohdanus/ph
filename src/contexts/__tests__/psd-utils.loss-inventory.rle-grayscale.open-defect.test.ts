/**
 * OPEN DEFECT (PEWORK-1334, found in review; not caused by the extra-channel warning): the codec reads a COMPRESSED
 * (run-length) composite of a grayscale file with two or more channels wrongly. For a grayscale file it reads one row-length
 * table per plane it keeps (one when the file has two or three channels, two less than the file's channels from four on),
 * but the file stores one table per channel, so the tables it did not read are decoded as pixel data. The gray plane comes
 * out as noise (and from four channels on, the alpha is not the first extra channel either), while the importer's warning
 * says only that extra channels are not preserved, or that the first is applied as transparency.
 *
 * The same files with an uncompressed composite, and RGB files with any channel count either way, are right; the controls
 * below pin that, so these tests fail for the reason named and not because the file builder is wrong.
 *
 * `it.fails` marks the defect as known: each of those tests PASSES while the defect exists and FAILS when it is fixed (the
 * importer decoding the composite itself, or refusing or warning about the file), which is the moment to turn them into
 * plain `it` and rename this file. Lives under src/, so no meta-test registration is needed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd, type PsdDocument } from '../psd-utils.ts';

beforeEach(() => {
  // A canvas that only stores the pixels put into it: the importer does nothing else with one.
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (!context) {
      let stored = new Uint8ClampedArray(this.width * this.height * 4);
      context = {
        createImageData: (width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: (image: ImageData) => {
          stored = new Uint8ClampedArray(image.data);
        },
        getImageData: () => ({ data: stored }),
      } as unknown as CanvasRenderingContext2D;
      contexts.set(this, context);
    }
    return context;
  });
});

const GRAYSCALE = 1;
const RGB = 3;
const WIDTH = 3;
const HEIGHT = 2;
const u16 = (value: number) => [value >> 8, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];
/** Plane `k` of a 3 x 2 file: values no other plane shares, so the source of any output byte is known. */
const plane = (k: number) => Array.from({ length: WIDTH * HEIGHT }, (_, x) => (k + 1) * 30 + x);
/** One row as PackBits literal runs. */
const packRow = (row: number[]) => [row.length - 1, ...row];
/** The composite section of a file: compression code, then either the planes or every row-length table and then the rows. */
const composite = (planes: number[][], compressed: boolean) => {
  if (!compressed) return [...u16(0), ...planes.flat()];
  const rows = planes.flatMap((samples) =>
    Array.from({ length: HEIGHT }, (_, y) => packRow(samples.slice(y * WIDTH, (y + 1) * WIDTH)))
  );
  return [...u16(1), ...rows.flatMap((row) => u16(row.length)), ...rows.flat()];
};
const flattened = (mode: number, channels: number, compressed: boolean) =>
  new Uint8Array([
    ...[0x38, 0x42, 0x50, 0x53, ...u16(1), 0, 0, 0, 0, 0, 0, ...u16(channels)],
    ...[...u32(HEIGHT), ...u32(WIDTH), ...u16(8), ...u16(mode)],
    ...[...u32(0), ...u32(0), ...u32(0)],
    ...composite(
      Array.from({ length: channels }, (_, k) => plane(k)),
      compressed
    ),
  ]).buffer;
const pixelsOf = (document: PsdDocument) => {
  const [layer] = Object.values(document.layers);
  return Array.from(
    (layer.bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, layer.pos.width, layer.pos.height).data
  );
};
const channel = (pixels: number[], offset: number) => pixels.filter((_, index) => index % 4 === offset);
const claimsTransparency = (document: PsdDocument) =>
  document.warnings.some((warning) => /as transparency/.test(warning));

describe('controls: the file builder and the codec agree where the codec is right', () => {
  it.each([
    ['grayscale, one channel, compressed', GRAYSCALE, 1, true],
    ['grayscale, two channels, uncompressed', GRAYSCALE, 2, false],
    ['grayscale, four channels, uncompressed', GRAYSCALE, 4, false],
    ['RGB, three channels, compressed', RGB, 3, true],
    ['RGB, four channels, compressed', RGB, 4, true],
    ['RGB, six channels, compressed', RGB, 6, true],
  ])('%s: the colour plane is read as written', async (_name, mode, channels, compressed) => {
    const imported = await loadPsd(flattened(mode, channels, compressed));
    const pixels = pixelsOf(imported);
    expect(channel(pixels, 0)).toEqual(plane(0));
    if (mode === GRAYSCALE) expect(channel(pixels, 2)).toEqual(plane(0));
  });

  it('RGB, four channels, compressed: the first extra channel is the alpha, as the warning says', async () => {
    const imported = await loadPsd(flattened(RGB, 4, true));
    expect(claimsTransparency(imported)).toBe(true);
    expect(channel(pixelsOf(imported), 3)).toEqual(plane(3));
  });
});

describe('a compressed grayscale composite with extra channels', () => {
  it.fails.each([2, 3, 4, 5])('keeps the gray plane for %i channels in all', async (channels) => {
    const imported = await loadPsd(flattened(GRAYSCALE, channels, true));
    expect(channel(pixelsOf(imported), 0)).toEqual(plane(0));
  });

  it.fails('has the alpha its warning claims for four channels in all', async () => {
    const imported = await loadPsd(flattened(GRAYSCALE, 4, true));
    expect(claimsTransparency(imported)).toBe(true);
    expect(channel(pixelsOf(imported), 3)).toEqual(plane(1));
  });
});
