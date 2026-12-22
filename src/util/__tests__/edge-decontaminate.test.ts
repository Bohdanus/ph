import { describe, expect, it } from 'vitest';

import {
  MAX_EDGE_DECONTAMINATION_PIXELS,
  decontaminateImageEdges,
  linearToSrgbByte,
  srgbByteToLinear,
  type DecontaminableImage,
} from '../edge-decontaminate.ts';

const FOREGROUND_BYTES = [204, 179, 51] as const; // warm yellow
const BACKGROUND_BYTES = [0, 204, 255] as const; // cyan screen
const RIM_COVERAGE = 64; // about 0.25

type Cutout = { image: DecontaminableImage; coverage: Uint8Array; rimColumns: number[] };

/** Foreground | rim of mixed pixels | background, as a straight-alpha sRGB image. */
function buildCutout(width = 24, height = 6): Cutout {
  const data = new Uint8ClampedArray(width * height * 4);
  const coverage = new Uint8Array(width * height);
  const rimColumns: number[] = [];
  for (let x = 0; x < width; x += 1) {
    const zone = x < 8 ? 'foreground' : x < 16 ? 'rim' : 'background';
    if (zone === 'rim') rimColumns.push(x);
    const matte = zone === 'foreground' ? 1 : zone === 'background' ? 0 : RIM_COVERAGE / 255;
    for (let y = 0; y < height; y += 1) {
      const index = y * width + x;
      for (let channel = 0; channel < 3; channel += 1) {
        const mixed =
          matte * srgbByteToLinear(FOREGROUND_BYTES[channel]) +
          (1 - matte) * srgbByteToLinear(BACKGROUND_BYTES[channel]);
        data[index * 4 + channel] = linearToSrgbByte(mixed);
      }
      data[index * 4 + 3] = 255;
      coverage[index] = zone === 'foreground' ? 255 : zone === 'background' ? 0 : RIM_COVERAGE;
    }
  }
  return { image: { data, width, height }, coverage, rimColumns };
}

function maxChannelError(image: DecontaminableImage, columns: number[], expected: readonly number[]): number {
  let worst = 0;
  for (const x of columns) {
    for (let y = 0; y < image.height; y += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        worst = Math.max(worst, Math.abs(image.data[(y * image.width + x) * 4 + channel] - expected[channel]));
      }
    }
  }
  return worst;
}

describe('sRGB byte conversion', () => {
  it('round-trips every byte so untouched colours cannot drift', () => {
    for (let value = 0; value < 256; value += 1) {
      expect(linearToSrgbByte(srgbByteToLinear(value))).toBe(value);
    }
  });

  it('clamps out-of-gamut linear values', () => {
    expect(linearToSrgbByte(-0.5)).toBe(0);
    expect(linearToSrgbByte(7)).toBe(255);
  });
});

describe('decontaminateImageEdges', () => {
  it('replaces background-tinted rim bytes with the foreground colour', () => {
    const { image, coverage, rimColumns } = buildCutout();
    const before = maxChannelError(image, rimColumns, FOREGROUND_BYTES);
    expect(before).toBeGreaterThan(100);

    expect(decontaminateImageEdges(image, coverage)).toBe(true);
    expect(maxChannelError(image, rimColumns, FOREGROUND_BYTES)).toBeLessThanOrEqual(3);
  });

  it('leaves non-rim pixels and every alpha byte bit-identical', () => {
    const { image, coverage, rimColumns } = buildCutout();
    const original = new Uint8ClampedArray(image.data);
    decontaminateImageEdges(image, coverage);
    for (let index = 0; index < coverage.length; index += 1) {
      const column = index % image.width;
      expect(image.data[index * 4 + 3]).toBe(255);
      if (rimColumns.includes(column)) continue;
      for (let channel = 0; channel < 3; channel += 1) {
        expect(image.data[index * 4 + channel]).toBe(original[index * 4 + channel]);
      }
    }
  });

  it('moves rim colours only part of the way at a partial amount', () => {
    const full = buildCutout();
    const half = buildCutout();
    const original = new Uint8ClampedArray(half.image.data);
    decontaminateImageEdges(full.image, full.coverage, 1);
    decontaminateImageEdges(half.image, half.coverage, 0.5);

    const index = (2 * half.image.width + 12) * 4;
    for (let channel = 0; channel < 3; channel += 1) {
      const start = original[index + channel];
      const end = full.image.data[index + channel];
      const middle = half.image.data[index + channel];
      expect(middle).toBeGreaterThanOrEqual(Math.min(start, end));
      expect(middle).toBeLessThanOrEqual(Math.max(start, end));
    }
    expect(Array.from(half.image.data)).not.toEqual(Array.from(original));
    expect(Array.from(half.image.data)).not.toEqual(Array.from(full.image.data));
  });

  it('is not idempotent: a second pass overshoots, which is why the contract says to run it once', () => {
    const once = buildCutout();
    const twice = buildCutout();
    decontaminateImageEdges(once.image, once.coverage);
    decontaminateImageEdges(twice.image, twice.coverage);
    decontaminateImageEdges(twice.image, twice.coverage);
    const afterOnce = maxChannelError(once.image, once.rimColumns, FOREGROUND_BYTES);
    const afterTwice = maxChannelError(twice.image, twice.rimColumns, FOREGROUND_BYTES);
    expect(afterOnce).toBeLessThanOrEqual(3);
    expect(afterTwice).toBeGreaterThan(afterOnce + 10);
  });

  it.each([0, -1, Number.NaN])('does nothing for amount %s', (amount) => {
    const { image, coverage } = buildCutout();
    const original = Array.from(image.data);
    expect(decontaminateImageEdges(image, coverage, amount)).toBe(false);
    expect(Array.from(image.data)).toEqual(original);
  });

  it('does nothing when there is no rim', () => {
    const { image, coverage } = buildCutout();
    for (let index = 0; index < coverage.length; index += 1) coverage[index] = coverage[index] === 255 ? 255 : 0;
    const original = Array.from(image.data);
    expect(decontaminateImageEdges(image, coverage)).toBe(false);
    expect(Array.from(image.data)).toEqual(original);
  });

  it('skips a source that has its own transparency instead of guessing', () => {
    const { image, coverage } = buildCutout();
    image.data[3] = 200;
    const original = Array.from(image.data);
    expect(decontaminateImageEdges(image, coverage)).toBe(false);
    expect(Array.from(image.data)).toEqual(original);
  });

  it('rejects mismatched buffers without throwing', () => {
    const { image, coverage } = buildCutout();
    expect(decontaminateImageEdges(image, coverage.subarray(1))).toBe(false);
    expect(decontaminateImageEdges({ ...image, width: 5 }, coverage)).toBe(false);
    expect(decontaminateImageEdges({ ...image, width: 0, height: 0 }, new Uint8Array(0))).toBe(false);
  });

  it('skips cut-outs above the pixel budget', () => {
    const width = MAX_EDGE_DECONTAMINATION_PIXELS + 1;
    const data = new Uint8ClampedArray(width * 4).fill(255);
    const coverage = new Uint8Array(width).fill(100);
    expect(decontaminateImageEdges({ data, width, height: 1 }, coverage)).toBe(false);
    expect(data[0]).toBe(255);
  });
});
