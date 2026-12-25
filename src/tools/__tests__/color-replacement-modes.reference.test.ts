import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  applyColorReplacementPlan,
  createColorReplacementPlan,
  COLOR_REPLACEMENT_MODES,
  type ColorReplacementMode,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import { createModeSubstitution } from '../colorReplacementModes.ts';

/**
 * The four Color Replacement modes against a second, independent writing of the W3C Compositing and Blending Level 1
 * non-separable functions, in float64 and then through the byte the tool writes.
 *
 * Interpretation choices of this reference, stated because the specification leaves them open:
 * - channels are v / 255 in 0..1, and `Lum` sums its weights left to right;
 * - `ClipColor` follows the pseudo-code literally: `n` and `x` are measured once, and the second rescale uses the
 *   original `x`;
 * - `SetSat` orders the channels ascending with ties broken by channel index, and the middle channel is
 *   `((mid - min) * s) / (max - min)`;
 * - nothing is clamped after `ClipColor`.
 * The tool's code orders a few operations differently (`scale = l / (l - n)` first), so a float64 comparison is
 * exact only to rounding noise, and a byte comparison may differ by one level where the exact value is a half.
 *
 * The seeded random pairs default to 20,000 per mode; PH_COLOR_REPLACEMENT_REFERENCE_PAIRS raises that for a deeper
 * run (2,000,000 pairs per mode took 0.4 to 0.9 seconds per mode when this was written).
 */
type Triple = [number, number, number];

const lum = (c: Triple) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
const sat = (c: Triple) => Math.max(...c) - Math.min(...c);

const clipColor = (c: Triple): Triple => {
  const l = lum(c);
  const n = Math.min(...c);
  const x = Math.max(...c);
  let out: Triple = [c[0], c[1], c[2]];
  if (n < 0) out = out.map((v) => l + ((v - l) * l) / (l - n)) as Triple;
  if (x > 1) out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l)) as Triple;
  return out;
};

const setLum = (c: Triple, l: number): Triple => {
  const d = l - lum(c);
  return clipColor([c[0] + d, c[1] + d, c[2] + d]);
};

const setSat = (c: Triple, s: number): Triple => {
  const [iMin, iMid, iMax] = [0, 1, 2].sort((a, b) => c[a] - c[b] || a - b);
  const out: Triple = [0, 0, 0];
  if (c[iMax] > c[iMin]) {
    out[iMid] = ((c[iMid] - c[iMin]) * s) / (c[iMax] - c[iMin]);
    out[iMax] = s;
  }
  return out;
};

const REFERENCE: Record<ColorReplacementMode, (backdrop: Triple, source: Triple) => Triple> = {
  hue: (cb, cs) => setLum(setSat(cs, sat(cb)), lum(cb)),
  saturation: (cb, cs) => setLum(setSat(cb, sat(cs)), lum(cb)),
  color: (cb, cs) => setLum(cs, lum(cb)),
  luminosity: (cb, cs) => setLum(cb, lum(cs)),
};

const unit = (bytes: Triple): Triple => [bytes[0] / 255, bytes[1] / 255, bytes[2] / 255];
const hex = ([r, g, b]: Triple) => `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;

/** True when the exact value sits on a half, where either neighbouring byte is a correct rounding. */
const onHalf = (value: number) => Math.abs(value - Math.floor(value) - 0.5) < 1e-9;
const toByte = (value: number) => Math.round(Math.min(255, Math.max(0, value)));

/**
 * Twelve foregrounds: the secondaries, black, white, a grey (zero saturation), a near-white, two with two equal
 * channels (a tie at the top and a tie at the bottom), and three that are not special.
 */
const FOREGROUNDS: Triple[] = [
  [0, 255, 255],
  [255, 0, 255],
  [255, 255, 0],
  [0, 0, 0],
  [255, 255, 255],
  [90, 90, 90],
  [255, 254, 254],
  [200, 200, 40],
  [10, 10, 200],
  [255, 128, 0],
  [17, 99, 201],
  [1, 0, 0],
];

const LEVELS = [0, 32, 64, 96, 128, 160, 192, 224, 255];
const CUBE: Triple[] = LEVELS.flatMap((r) => LEVELS.flatMap((g) => LEVELS.map((b): Triple => [r, g, b])));

const strokeArgs = (foreground: Triple, mode: ColorReplacementMode): ColorReplacementToolArgs => ({
  alpha: 1,
  color: hex(foreground),
  lineWidth: 1024,
  mode,
  tolerance: 100,
  limits: 'discontinuous',
  sampling: 'current-layer',
  smoothness: 0,
  sampleColor: { r: 0, g: 0, b: 0, a: 255 },
  points: [{ x: CUBE.length / 2, y: 0.5 }],
  toolName: 'color-replacement',
});

const rasterOf = (pixels: readonly Triple[]): ImageData => {
  const data = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b], index) => data.set([r, g, b, 255], index * 4));
  return { data, width: pixels.length, height: 1, colorSpace: 'srgb' } as ImageData;
};

/** The tool's bytes for every pixel of the cube under one foreground and mode. */
const stroke = (foreground: Triple, mode: ColorReplacementMode, pixels: readonly Triple[] = CUBE) => {
  const image = rasterOf(pixels);
  const args = { ...strokeArgs(foreground, mode), points: [{ x: pixels.length / 2, y: 0.5 }] };
  const plan = createColorReplacementPlan(image, args);
  if (plan) applyColorReplacementPlan(image, plan, args);
  return image.data;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Color Replacement modes against an independent W3C reference', () => {
  it.each(COLOR_REPLACEMENT_MODES)(
    '%s writes the reference byte for every cube pixel under twelve foregrounds',
    (mode) => {
      const disagreements: string[] = [];
      for (const foreground of FOREGROUNDS) {
        const bytes = stroke(foreground, mode);
        CUBE.forEach((backdrop, index) => {
          const exact = REFERENCE[mode](unit(backdrop), unit(foreground)).map((v) => v * 255);
          exact.forEach((value, channel) => {
            const allowed = onHalf(value) ? 1 : 0;
            if (Math.abs(bytes[index * 4 + channel] - toByte(value)) > allowed) {
              disagreements.push(`${mode} ${foreground.join()} over ${backdrop.join()} channel ${channel}`);
            }
          });
        });
      }

      expect(disagreements.slice(0, 5)).toEqual([]);
    }
  );

  it.each(COLOR_REPLACEMENT_MODES)(
    '%s gives the reference doubles to rounding noise on seeded random pairs',
    (mode) => {
      const pairs = Number(process.env.PH_COLOR_REPLACEMENT_REFERENCE_PAIRS ?? 20_000);
      let state = 0x1366 + COLOR_REPLACEMENT_MODES.indexOf(mode);
      const byte = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state >>> 24;
      };
      const out: Triple = [0, 0, 0];
      let worst = 0;
      let worstCase = '';
      for (let index = 0; index < pairs; index++) {
        const backdrop: Triple = [byte(), byte(), byte()];
        const foreground: Triple = [byte(), byte(), byte()];
        createModeSubstitution(mode, ...foreground)(...backdrop, out);
        const exact = REFERENCE[mode](unit(backdrop), unit(foreground));
        exact.forEach((value, channel) => {
          const drift = Math.abs(value * 255 - out[channel]);
          if (drift > worst) {
            worst = drift;
            worstCase = `${backdrop.join()} with ${foreground.join()}`;
          }
        });
      }

      expect(worst, worstCase).toBeLessThan(1e-9);
    }
  );

  it('keeps the card’s grey 128 to pure red example: Color gives (255, 74, 74), Hue and Saturation leave the grey', () => {
    const grey: Triple[] = [[128, 128, 128]];
    expect(Array.from(stroke([255, 0, 0], 'color', grey).slice(0, 3))).toEqual([255, 74, 74]);
    expect(Array.from(stroke([255, 0, 0], 'hue', grey).slice(0, 3))).toEqual([128, 128, 128]);
    expect(Array.from(stroke([255, 0, 0], 'saturation', grey).slice(0, 3))).toEqual([128, 128, 128]);
    // The exact value is 76.5, a half, so either neighbouring byte is a correct rounding.
    const [r, g, b] = stroke([255, 0, 0], 'luminosity', grey);
    expect([r, g, b].every((channel) => channel === 76 || channel === 77)).toBe(true);
    expect(new Set([r, g, b]).size).toBe(1);
  });

  it('writes a grey with the pixel’s luminosity when the foreground has no saturation and the mode is Hue', () => {
    const pixels: Triple[] = [
      [200, 40, 40],
      [10, 200, 90],
      [250, 250, 20],
    ];
    const bytes = stroke([90, 90, 90], 'hue', pixels);
    pixels.forEach((pixel, index) => {
      const [r, g, b] = Array.from(bytes.slice(index * 4, index * 4 + 3));
      expect(new Set([r, g, b]).size, pixel.join()).toBe(1);
      expect(Math.abs(r - lum(pixel)), pixel.join()).toBeLessThanOrEqual(0.5 + 1e-9);
    });
  });

  it('never writes through a NaN: every mode keeps every cube channel a finite byte', () => {
    for (const mode of COLOR_REPLACEMENT_MODES) {
      for (const foreground of FOREGROUNDS) {
        const out: Triple = [0, 0, 0];
        const substitute = createModeSubstitution(mode, ...foreground);
        for (const backdrop of CUBE) {
          substitute(...backdrop, out);
          expect(out.every(Number.isFinite), `${mode} ${foreground.join()} over ${backdrop.join()}`).toBe(true);
        }
      }
    }
  });
});
