import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ALPHA_EPSILON, encodeLinearPremulToSrgb8Pixel } from '../../util/smudge-linear-color.ts';
import { smudgePickupRgba8InPlace, type SmudgePickupToolArgs } from '../smudgePickup.ts';

/**
 * Negative control for the faint-alpha byte fix of PEWORK-207 (PEWORK-222).
 *
 * The seeded engine property test that landed with the fix works on floats and never encodes a
 * byte, so it passes on the encoder from before the fix. These properties target the byte the fix
 * changed: a linear-light alpha between `ALPHA_EPSILON` and half an 8-bit step rounds to alpha byte
 * 0, and the pre-fix encoder still wrote colour bytes under it. Both cases fail on that encoder and
 * stay well under a second.
 */

/** Half an 8-bit alpha step: every alpha below it encodes to alpha byte 0. */
const HALF_ALPHA_STEP = 0.5 / 255;

// Pass-through wrapper around the real encoder that counts the pixels it is handed in the faint
// band, so the stroke case can prove it reached the band the fix is about. The factory is hoisted
// above `HALF_ALPHA_STEP`, so it spells the same bound out.
const encodes = vi.hoisted(() => ({ faint: 0 }));
vi.mock('../../util/smudge-linear-color.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/smudge-linear-color.ts')>();

  return {
    ...actual,
    encodeLinearPremulToSrgb8Pixel: (...args: Parameters<typeof actual.encodeLinearPremulToSrgb8Pixel>): void => {
      const [source, sourceIndex] = args;
      const alpha = source[sourceIndex + 3];
      if (alpha > actual.ALPHA_EPSILON && alpha < 0.5 / 255) encodes.faint++;
      actual.encodeLinearPremulToSrgb8Pixel(...args);
    },
  };
});

beforeEach(() => {
  encodes.faint = 0;
});

/** Seeded generator (mulberry32): every failure reproduces from its seed. */
const rng = (seed: number) => {
  let state = seed >>> 0;

  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe('smudge pickup faint-alpha bytes (negative control for the PEWORK-207 fix)', () => {
  it('encodes every premultiplied pixel to the rounded alpha byte, with no colour under alpha byte 0', () => {
    const random = rng(222);
    const source = new Float32Array(4);
    const target = new Uint8ClampedArray(4);
    let faint = 0;
    for (let sample = 0; sample < 4000; sample++) {
      // Half the samples sit in the band the fix is about, the rest anywhere in 0-1.
      const alpha =
        sample % 2 === 0 ? ALPHA_EPSILON + random() * (2 * HALF_ALPHA_STEP - ALPHA_EPSILON) : random() * random();
      for (let channel = 0; channel < 3; channel++) source[channel] = random() * alpha;
      source[3] = alpha;
      target.fill(77);

      encodeLinearPremulToSrgb8Pixel(source, 0, target, 0);

      // Judge by the Float32 value the encoder actually read, not the double it was made from.
      const stored = source[3];
      const label = `sample ${sample}, alpha ${stored}`;
      expect(target[3], label).toBe(Math.round(stored * 255));
      if (target[3] === 0) {
        if (stored > ALPHA_EPSILON) faint++;
        expect(Array.from(target), `${label}: colour under alpha byte 0`).toEqual([0, 0, 0, 0]);
      }
    }
    // Not vacuous: many samples landed strictly between ALPHA_EPSILON and half an alpha step.
    expect(faint).toBeGreaterThan(500);
  });

  it('never leaves colour under a zero alpha byte when a stroke fades 1/255 alpha into transparency', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const random = rng(9000 + seed);
      const width = 24;
      const height = 16;
      const pixels = new Uint8ClampedArray(width * height * 4);
      // Saturated colour at the faintest alpha bytes on the left, fully transparent on the right:
      // smudging the left into the right spreads alpha below half a byte.
      for (let pixel = 0; pixel < width * height; pixel++) {
        if (pixel % width >= width / 2) continue;
        pixels.set(
          [
            128 + Math.floor(random() * 128),
            128 + Math.floor(random() * 128),
            128 + Math.floor(random() * 128),
            1 + Math.floor(random() * 2),
          ],
          pixel * 4
        );
      }
      const before = pixels.slice();
      const args: SmudgePickupToolArgs = {
        toolName: 'smudge',
        size: 6 + random() * 6,
        hardness: random() * 100,
        strength: 60 + random() * 40,
        points: [
          { x: 2 + random() * 4, y: 4 + random() * 8 },
          { x: width - 2 - random() * 4, y: 4 + random() * 8 },
        ],
      };

      smudgePickupRgba8InPlace(pixels, width, height, args);

      for (let pixel = 0; pixel < width * height; pixel++) {
        const at = pixel * 4;
        const changed = [0, 1, 2, 3].some((channel) => pixels[at + channel] !== before[at + channel]);
        if (!changed || pixels[at + 3] !== 0) continue;
        expect(
          [pixels[at], pixels[at + 1], pixels[at + 2]],
          `seed ${seed} pixel (${pixel % width},${Math.floor(pixel / width)}): colour under alpha byte 0`
        ).toEqual([0, 0, 0]);
      }
    }
    // Not vacuous: the strokes handed the encoder pixels between ALPHA_EPSILON and half an alpha
    // step, which is where the pre-fix encoder left colour under alpha byte 0.
    expect(encodes.faint).toBeGreaterThan(0);
  });
});
