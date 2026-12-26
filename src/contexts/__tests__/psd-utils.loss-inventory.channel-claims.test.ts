/**
 * The extra-channel warning of a file with no layer records, for EVERY channel count the codec accepts (0 to 16),
 * grayscale and RGB, checked two ways:
 *
 * 1. the exact text: nothing up to the colour channels (one for grayscale, three for RGB); from the first extra channel
 *    up to three channels in all the plain "not preserved" text; from four channels in all the text that also says the
 *    first extra channel is applied as transparency. Three channels in a grayscale file is the case that no other test
 *    pins by its exact text.
 * 2. the claim against the pixels the real codec produced from distinct planes: the text says "transparency" exactly when
 *    the composite's alpha is the first extra plane, and a file with no such claim stays fully opaque.
 *
 * Planes are uncompressed. A compressed grayscale composite with extra channels is read wrongly by the codec; that is
 * pinned in psd-utils.loss-inventory.rle-grayscale.open-defect.test.ts.
 *
 * Kills (found by mutation): a gray file with three channels given the transparency text (`> 2`, `>= 3`), a gray file with
 * four or more channels given the plain text, and every threshold, text and colour-mode mutant the inventory tests
 * already kill.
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
const PLAIN = 'Extra channels are not preserved.';
const TRANSPARENCY = 'Extra channels are not preserved, and the first is applied to the composite as transparency.';

const u16 = (value: number) => [value >> 8, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];
/** Plane `k` of a three-pixel row: values no other plane shares, so the source of any output byte is known. */
const plane = (k: number) => [0, 1, 2].map((x) => (k + 1) * 15 + x);
/** A 3 x 1 8-bit file with no layer records and an uncompressed composite of `channels` planes. */
const flattened = (mode: number, channels: number) =>
  new Uint8Array([
    ...[0x38, 0x42, 0x50, 0x53, ...u16(1), 0, 0, 0, 0, 0, 0, ...u16(channels)],
    ...[...u32(1), ...u32(WIDTH), ...u16(8), ...u16(mode)],
    ...[...u32(0), ...u32(0), ...u32(0), ...u16(0)],
    ...Array.from({ length: channels }, (_, k) => plane(k)).flat(),
  ]).buffer;
const pixelsOf = (document: PsdDocument) => {
  const [layer] = Object.values(document.layers);
  return Array.from(
    (layer.bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, layer.pos.width, layer.pos.height).data
  );
};
const channel = (pixels: number[], offset: number) => pixels.filter((_, index) => index % 4 === offset);
const extraWarnings = (document: PsdDocument) => document.warnings.filter((warning) => /^Extra channels/.test(warning));

/** What the codec does, written from its source and checked by the pixels below: the first extra plane is alpha from 4 in all. */
const expectedText = (mode: number, channels: number) => {
  const colour = mode === GRAYSCALE ? 1 : 3;
  if (channels <= colour) return [];
  return [channels > 3 ? TRANSPARENCY : PLAIN];
};

describe.each([
  ['grayscale', GRAYSCALE],
  ['RGB', RGB],
])('the extra-channel warning of a flattened %s file', (_name, mode) => {
  it.each(Array.from({ length: 17 }, (_, channels) => channels))(
    'says the right thing, once, for %i channels in all',
    async (channels) => {
      const imported = await loadPsd(flattened(mode, channels));
      expect(extraWarnings(imported)).toEqual(expectedText(mode, channels));
    }
  );

  it.each(Array.from({ length: 17 }, (_, channels) => channels))(
    'claims transparency for %i channels in all only when the pixels have it',
    async (channels) => {
      const imported = await loadPsd(flattened(mode, channels));
      const pixels = pixelsOf(imported);
      const alpha = channel(pixels, 3);
      const claims = extraWarnings(imported).some((warning) => /transparency/.test(warning));
      if (claims) expect(alpha).toEqual(plane(mode === GRAYSCALE ? 1 : 3));
      else expect(alpha).toEqual([255, 255, 255]);
      // The colour planes are read, whatever happens to the extra ones.
      if (channels >= (mode === GRAYSCALE ? 1 : 3)) expect(channel(pixels, 0)).toEqual(plane(0));
    }
  );
});
