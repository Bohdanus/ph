/**
 * OPEN DEFECT (PEWORK-1334, found in review; low severity): the extra-channel warning has the threshold of an RGB file
 * for a grayscale file too, so a grayscale document that carries one or two extra channels loses them without a word.
 *
 * The importer warns "Extra channels are not preserved" when the header says more than three channels. An RGB file has
 * three colour channels, so four means one extra. A grayscale file has ONE colour channel, so two means one extra, and
 * three means two. What the reader does with them (checked against the pinned `ag-psd`):
 *
 * - gray + 1 extra (2 channels), gray + 2 extra (3 channels): the extra channels are read and thrown away; the
 *   composite stays opaque; NO warning is shown.
 * - gray + 3 extra (4 channels): the first extra channel becomes the composite's transparency; the warning is shown
 *   and its text is true.
 *
 * So the case a user is most likely to meet (a grayscale scan or drawing with a saved selection or a spot colour,
 * 2 channels) is the one that stays silent. The existing inventory pins the silent result for 2 channels as plain
 * current behaviour, without the SILENT marker the other silent losses carry.
 *
 * `it.fails` marks the defect as known: the test PASSES while the defect exists and FAILS when it is fixed (for
 * example by comparing against `colorMode === 1 ? 1 : 3`), which is the moment to turn it into a plain `it` and rename
 * this file. The controls next to it pass today and keep passing after the fix.
 * Lives under src/, so no meta-test registration is needed.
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

const u16 = (value: number) => [value >> 8, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];
const GRAYSCALE = 1;
const RGB = 3;
/** A 2 x 1 file with no layer records, only an uncompressed composite whose planes are `channels`. */
const flattened = (channels: number[][], mode: number) =>
  new Uint8Array([
    ...[0x38, 0x42, 0x50, 0x53, ...u16(1), 0, 0, 0, 0, 0, 0, ...u16(channels.length)],
    ...[...u32(1), ...u32(2), ...u16(8), ...u16(mode)],
    ...[...u32(0), ...u32(0), ...u32(0), ...u16(0)],
    ...channels.flat(),
  ]).buffer;
const pixelsOf = (document: PsdDocument) =>
  Object.values(document.layers).flatMap(({ bitmap, pos }) =>
    Array.from((bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, pos.width, pos.height).data)
  );
const EXTRA = /Extra channels are not preserved/;
const gray = [
  [10, 20],
  [0, 128],
  [5, 6],
  [7, 8],
];
const rgb = [
  [10, 20],
  [30, 40],
  [50, 60],
  [0, 128],
];

describe('the extra-channel warning for a flattened grayscale file', () => {
  it('control: a grayscale file with no extra channel has no extra-channel warning', async () => {
    const imported = await loadPsd(flattened(gray.slice(0, 1), GRAYSCALE));
    expect(imported.warnings.some((warning) => EXTRA.test(warning))).toBe(false);
    expect(pixelsOf(imported)).toEqual([10, 10, 10, 255, 20, 20, 20, 255]);
  });

  it('control: an RGB file with one extra channel warns, and the extra channel becomes transparency', async () => {
    const imported = await loadPsd(flattened(rgb, RGB));
    expect(imported.warnings.some((warning) => EXTRA.test(warning))).toBe(true);
    expect(pixelsOf(imported)).toEqual([10, 30, 50, 0, 20, 40, 60, 128]);
  });

  it('control: a grayscale file with three extra channels warns, and the first becomes transparency', async () => {
    const imported = await loadPsd(flattened(gray, GRAYSCALE));
    expect(imported.warnings.some((warning) => EXTRA.test(warning))).toBe(true);
    expect(pixelsOf(imported)).toEqual([10, 10, 10, 0, 20, 20, 20, 128]);
  });

  it('control: the extra channel of a two-channel grayscale file is thrown away, the composite stays opaque', async () => {
    const imported = await loadPsd(flattened(gray.slice(0, 2), GRAYSCALE));
    expect(pixelsOf(imported)).toEqual([10, 10, 10, 255, 20, 20, 20, 255]);
  });

  it.fails('warns when a grayscale file has one extra channel, as it does for an RGB file with one', async () => {
    const imported = await loadPsd(flattened(gray.slice(0, 2), GRAYSCALE));
    expect(imported.warnings.some((warning) => EXTRA.test(warning))).toBe(true);
  });

  it.fails('warns when a grayscale file has two extra channels', async () => {
    const imported = await loadPsd(flattened(gray.slice(0, 3), GRAYSCALE));
    expect(imported.warnings.some((warning) => EXTRA.test(warning))).toBe(true);
  });
});
