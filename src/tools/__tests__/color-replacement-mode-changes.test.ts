import { describe, expect, it } from 'vitest';

import {
  applyColorReplacementPlan,
  createColorReplacementPlan,
  COLOR_REPLACEMENT_MODES,
  type ColorReplacementMode,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';

/**
 * What the plan promises about the bytes the stroke then writes: `changedPixelCount` is the number of pixels whose
 * bytes differ afterwards, a plan of null means none would, and an Opacity outside 0..1 is read the same way by the
 * plan and by the part that writes.
 */
type Triple = [number, number, number];

const hex = ([r, g, b]: Triple) => `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;

const imageOf = (pixels: readonly Triple[], width = pixels.length): ImageData => {
  const data = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b], index) => data.set([r, g, b, 255], index * 4));
  return { data, width, height: pixels.length / width, colorSpace: 'srgb' } as ImageData;
};

const argsFor = (
  foreground: Triple,
  mode: ColorReplacementMode | undefined,
  overrides: Partial<ColorReplacementToolArgs> = {}
): ColorReplacementToolArgs => ({
  alpha: 1,
  color: hex(foreground),
  lineWidth: 1024,
  ...(mode === undefined ? {} : { mode }),
  tolerance: 100,
  limits: 'discontinuous',
  sampling: 'current-layer',
  smoothness: 0,
  sampleColor: { r: 0, g: 0, b: 0, a: 255 },
  points: [{ x: 1, y: 0.5 }],
  toolName: 'color-replacement',
  ...overrides,
});

/** The bytes after one stroke, and what the plan said about it. */
const stroke = (pixels: readonly Triple[], args: ColorReplacementToolArgs, width?: number) => {
  const image = imageOf(pixels, width);
  const before = Uint8ClampedArray.from(image.data);
  const plan = createColorReplacementPlan(image, args);
  if (plan) applyColorReplacementPlan(image, plan, args);
  let changed = 0;
  for (let index = 0; index < image.data.length; index += 4) {
    if (
      image.data[index] !== before[index] ||
      image.data[index + 1] !== before[index + 1] ||
      image.data[index + 2] !== before[index + 2]
    ) {
      changed += 1;
    }
  }
  return { plan, bytes: Array.from(image.data), changed };
};

describe('the changed-pixel count of a plan', () => {
  /** A pixel and a foreground for which exactly one channel moves at the given Opacity, found by search. */
  const ONE_CHANNEL: ReadonlyArray<{
    name: string;
    mode: ColorReplacementMode;
    alpha: number;
    pixel: Triple;
    foreground: Triple;
    expected: Triple;
  }> = [
    {
      name: 'red',
      mode: 'saturation',
      alpha: 0.1,
      pixel: [70, 154, 126],
      foreground: [115, 164, 90],
      expected: [71, 154, 126],
    },
    {
      name: 'green',
      mode: 'luminosity',
      alpha: 0.1,
      pixel: [5, 211, 1],
      foreground: [37, 98, 135],
      expected: [5, 204, 1],
    },
    {
      name: 'blue',
      mode: 'saturation',
      alpha: 0.1,
      pixel: [87, 4, 113],
      foreground: [172, 68, 23],
      expected: [87, 4, 114],
    },
  ];

  it.each(ONE_CHANNEL)(
    'counts a pixel whose only moved channel is $name',
    ({ mode, alpha, pixel, foreground, expected }) => {
      const result = stroke([pixel], argsFor(foreground, mode, { alpha, points: [{ x: 0.5, y: 0.5 }] }));

      expect(result.bytes.slice(0, 3)).toEqual(expected);
      expect(result.plan?.changedPixelCount).toBe(1);
    }
  );

  it.each(ONE_CHANNEL)(
    'is null when Opacity is too low for the $name channel to move a byte',
    ({ mode, pixel, foreground }) => {
      const result = stroke([pixel], argsFor(foreground, mode, { alpha: 0.005, points: [{ x: 0.5, y: 0.5 }] }));

      expect(result.plan).toBeNull();
      expect(result.bytes.slice(0, 3)).toEqual(pixel);
    }
  );

  it('is the number of pixels whose bytes differ afterwards, for every mode and for a stroke with none', () => {
    let state = 0x1366;
    const byte = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state >>> 24;
    };
    const noise = Array.from({ length: 144 }, (): Triple => [byte(), byte(), byte()]);

    for (const mode of [...COLOR_REPLACEMENT_MODES, undefined]) {
      for (const alpha of [0.004, 0.05, 0.5, 1]) {
        const foreground: Triple = [byte(), byte(), byte()];
        const args = argsFor(foreground, mode, { alpha, points: [{ x: 6, y: 6 }] });
        const result = stroke(noise, args, 12);

        expect(result.plan?.changedPixelCount ?? 0, `${mode} at ${alpha}`).toBe(result.changed);
      }
    }
  });

  it('reads an Opacity beyond 0..1 as the nearest end, in the plan and in the bytes written', () => {
    const pixels: Triple[] = [
      [70, 154, 126],
      [87, 4, 113],
      [200, 120, 30],
    ];
    const foreground: Triple = [115, 40, 220];

    for (const mode of COLOR_REPLACEMENT_MODES) {
      const full = stroke(pixels, argsFor(foreground, mode, { alpha: 1 }));
      const over = stroke(pixels, argsFor(foreground, mode, { alpha: 1.7 }));

      expect(over.bytes, mode).toEqual(full.bytes);
      expect(over.plan?.changedPixelCount, mode).toBe(full.plan?.changedPixelCount);
      expect(stroke(pixels, argsFor(foreground, mode, { alpha: -0.5 })).plan, mode).toBeNull();
    }
  });
});
