import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AUTO_CLIP,
  IDENTITY_LEVELS,
  IDENTITY_LEVELS_CHANNEL,
  LEVELS_CHANNELS,
  MAX_AUTO_CLIP,
  MAX_GAMMA,
  MIN_GAMMA,
  applyToneLuts,
  autoContrast,
  autoLevelsPerChannel,
  buildChannelHistograms,
  buildLevelsLuts,
  clippedInputPoints,
  isIdentityLevels,
  normalizeLevelsAdjustment,
  normalizeLevelsChannel,
  type ChannelHistograms,
  type LevelsAdjustment,
  type LevelsChannelSettings,
} from '../tone-lut.ts';

const channel = (overrides: Partial<LevelsChannelSettings>): LevelsChannelSettings => ({
  ...IDENTITY_LEVELS_CHANNEL,
  ...overrides,
});
const withRgb = (overrides: Partial<LevelsChannelSettings>): LevelsAdjustment => ({
  ...IDENTITY_LEVELS,
  rgb: channel(overrides),
});
const pixels = (...rgba: number[]) => new Uint8ClampedArray(rgba);

function histogramOf(counts: Record<number, number>): Uint32Array {
  const histogram = new Uint32Array(256);
  for (const [level, count] of Object.entries(counts)) histogram[Number(level)] = count;
  return histogram;
}

function histogramsOf(red: Uint32Array, green: Uint32Array, blue: Uint32Array): ChannelHistograms {
  const rgb = new Uint32Array(256);
  for (let level = 0; level < 256; level++) rgb[level] = red[level]! + green[level]! + blue[level]!;
  let total = 0;
  for (const count of red) total += count;
  return { red, green, blue, rgb, pixels: total };
}

describe('normalizeLevelsChannel', () => {
  it('turns anything that is not an object into the identity', () => {
    for (const value of [undefined, null, 5, 'levels', [], true]) {
      expect(normalizeLevelsChannel(value)).toEqual(IDENTITY_LEVELS_CHANNEL);
    }
  });

  it('replaces each non-finite or non-numeric field with that field identity value', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '12', null, undefined]) {
      expect(
        normalizeLevelsChannel({ inputBlack: bad, gamma: bad, inputWhite: bad, outputBlack: bad, outputWhite: bad })
      ).toEqual(IDENTITY_LEVELS_CHANNEL);
    }
    expect(normalizeLevelsChannel({ inputBlack: 40, gamma: Number.NaN })).toEqual({
      ...IDENTITY_LEVELS_CHANNEL,
      inputBlack: 40,
    });
  });

  it('keeps in-range values exactly', () => {
    const settings = { inputBlack: 12.5, gamma: 1.8, inputWhite: 230, outputBlack: 7, outputWhite: 244 };
    expect(normalizeLevelsChannel(settings)).toEqual(settings);
  });

  it('clamps the midtone to the dialog range, both ends', () => {
    expect(normalizeLevelsChannel({ gamma: 0 }).gamma).toBe(MIN_GAMMA);
    expect(normalizeLevelsChannel({ gamma: -3 }).gamma).toBe(MIN_GAMMA);
    expect(normalizeLevelsChannel({ gamma: 0.1 }).gamma).toBe(0.1);
    expect(normalizeLevelsChannel({ gamma: 9.99 }).gamma).toBe(9.99);
    expect(normalizeLevelsChannel({ gamma: 100 }).gamma).toBe(MAX_GAMMA);
    expect(MIN_GAMMA).toBe(0.1);
    expect(MAX_GAMMA).toBe(9.99);
  });

  it('clamps the output points to 0 to 255 and lets them cross to invert', () => {
    expect(normalizeLevelsChannel({ outputBlack: -9, outputWhite: 999 })).toMatchObject({
      outputBlack: 0,
      outputWhite: 255,
    });
    expect(normalizeLevelsChannel({ outputBlack: 255, outputWhite: 0 })).toMatchObject({
      outputBlack: 255,
      outputWhite: 0,
    });
    expect(normalizeLevelsChannel({ outputBlack: 300, outputWhite: -4 })).toMatchObject({
      outputBlack: 255,
      outputWhite: 0,
    });
  });

  it('keeps the input points at least two levels apart, within 0 to 255', () => {
    expect(normalizeLevelsChannel({ inputBlack: -5 }).inputBlack).toBe(0);
    expect(normalizeLevelsChannel({ inputBlack: 253 })).toMatchObject({ inputBlack: 253, inputWhite: 255 });
    expect(normalizeLevelsChannel({ inputBlack: 254 })).toMatchObject({ inputBlack: 253, inputWhite: 255 });
    expect(normalizeLevelsChannel({ inputBlack: 999 })).toMatchObject({ inputBlack: 253, inputWhite: 255 });
    expect(normalizeLevelsChannel({ inputWhite: 1 })).toMatchObject({ inputBlack: 0, inputWhite: 2 });
    expect(normalizeLevelsChannel({ inputWhite: -50 })).toMatchObject({ inputBlack: 0, inputWhite: 2 });
    expect(normalizeLevelsChannel({ inputWhite: 400 }).inputWhite).toBe(255);
  });

  it('lets the white point win when the black point is above it', () => {
    expect(normalizeLevelsChannel({ inputBlack: 200, inputWhite: 100 })).toMatchObject({
      inputBlack: 98,
      inputWhite: 100,
    });
    expect(normalizeLevelsChannel({ inputBlack: 100, inputWhite: 101 })).toMatchObject({
      inputBlack: 99,
      inputWhite: 101,
    });
    expect(normalizeLevelsChannel({ inputBlack: 100, inputWhite: 102 })).toMatchObject({
      inputBlack: 100,
      inputWhite: 102,
    });
  });

  it('drops unknown fields, does not touch its input, and is idempotent', () => {
    const source = Object.freeze({ inputBlack: 20, gamma: 99, extra: 'x', inputWhite: 10 });
    const once = normalizeLevelsChannel(source);
    expect(Object.keys(once).sort()).toEqual(['gamma', 'inputBlack', 'inputWhite', 'outputBlack', 'outputWhite']);
    expect(normalizeLevelsChannel(once)).toEqual(once);
    expect(source).toEqual({ inputBlack: 20, gamma: 99, extra: 'x', inputWhite: 10 });
  });
});

describe('normalizeLevelsAdjustment', () => {
  it('fills every channel and tolerates junk', () => {
    for (const value of [undefined, null, 3, 'x', []]) {
      expect(normalizeLevelsAdjustment(value)).toEqual(IDENTITY_LEVELS);
    }
    const partial = normalizeLevelsAdjustment({ red: { gamma: 2 }, blue: 'nope' });
    expect(partial.red.gamma).toBe(2);
    expect(partial.rgb).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(partial.green).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(partial.blue).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(LEVELS_CHANNELS).toEqual(['rgb', 'red', 'green', 'blue']);
  });
});

describe('buildLevelsLuts', () => {
  it('is the exact identity for untouched settings', () => {
    const { red, green, blue } = buildLevelsLuts(IDENTITY_LEVELS);
    for (let level = 0; level < 256; level++) {
      expect(red[level]).toBe(level);
      expect(green[level]).toBe(level);
      expect(blue[level]).toBe(level);
    }
    expect(isIdentityLevels(IDENTITY_LEVELS)).toBe(true);
  });

  it('maps the input points to the ends and clips outside them', () => {
    const lut = buildLevelsLuts(withRgb({ inputBlack: 50, inputWhite: 200 })).red;
    expect(lut[0]).toBe(0);
    expect(lut[49]).toBe(0);
    expect(lut[50]).toBe(0);
    expect(lut[200]).toBe(255);
    expect(lut[201]).toBe(255);
    expect(lut[255]).toBe(255);
    expect(lut[125]).toBe(128);
    expect(lut[51]).toBe(2);
    expect(lut[199]).toBe(253);
  });

  it('raises the midtones for a gamma above 1 and lowers them below 1, exactly at a known point', () => {
    const lighter = buildLevelsLuts(withRgb({ inputWhite: 200, gamma: 2 })).red;
    expect(lighter[50]).toBe(128);
    expect(lighter[0]).toBe(0);
    expect(lighter[200]).toBe(255);
    const darker = buildLevelsLuts(withRgb({ inputWhite: 200, gamma: 0.5 })).red;
    expect(darker[100]).toBe(64);
    for (let level = 1; level < 200; level++) {
      expect(lighter[level]).toBeGreaterThan(level * (255 / 200) - 0.5);
      expect(darker[level]).toBeLessThanOrEqual(Math.round(level * (255 / 200)));
    }
  });

  it('maps through the output range', () => {
    const squeezed = buildLevelsLuts(withRgb({ outputBlack: 50, outputWhite: 200 })).red;
    expect(squeezed[0]).toBe(50);
    expect(squeezed[255]).toBe(200);
    expect(squeezed[128]).toBe(125);
    const inverted = buildLevelsLuts(withRgb({ outputBlack: 255, outputWhite: 0 })).red;
    expect(inverted[0]).toBe(255);
    expect(inverted[255]).toBe(0);
    expect(inverted[51]).toBe(204);
    for (let level = 1; level < 256; level++) expect(inverted[level]).toBeLessThanOrEqual(inverted[level - 1]!);
  });

  it('applies the composite to all three channels and a channel only to itself', () => {
    const composite = buildLevelsLuts(withRgb({ inputBlack: 100 }));
    expect(composite.red[100]).toBe(0);
    expect(composite.green[100]).toBe(0);
    expect(composite.blue[100]).toBe(0);
    const redOnly = buildLevelsLuts({ ...IDENTITY_LEVELS, red: channel({ inputBlack: 100 }) });
    expect(redOnly.red[100]).toBe(0);
    expect(redOnly.green[100]).toBe(100);
    expect(redOnly.blue[100]).toBe(100);
    const blueOnly = buildLevelsLuts({ ...IDENTITY_LEVELS, blue: channel({ outputWhite: 100 }) });
    expect(blueOnly.blue[255]).toBe(100);
    expect(blueOnly.red[255]).toBe(255);
    expect(blueOnly.green[255]).toBe(255);
    const greenOnly = buildLevelsLuts({ ...IDENTITY_LEVELS, green: channel({ gamma: 2, inputWhite: 200 }) });
    expect(greenOnly.green[50]).toBe(128);
    expect(greenOnly.red[50]).toBe(50);
    expect(greenOnly.blue[50]).toBe(50);
  });

  it('runs the composite before the channel own settings', () => {
    // Composite first: 255 -> 128, then the red channel stretches 128 (its white point) to 255.
    // Channel first: 255 -> 255, then the composite squeezes it to 128. The two orders differ.
    const adjustment: LevelsAdjustment = {
      ...IDENTITY_LEVELS,
      rgb: channel({ outputWhite: 128 }),
      red: channel({ inputWhite: 128 }),
    };
    const { red, green } = buildLevelsLuts(adjustment);
    expect(red[255]).toBe(255);
    expect(green[255]).toBe(128);
  });

  it('rounds once at the end, not between the composite and the channel', () => {
    // Level 128 goes to 1.2047 through the composite, then 0.6024 of the channel range = 153.6.
    // Rounding in between would give 1, then 0.5 of the range = 127.5.
    const adjustment: LevelsAdjustment = {
      ...IDENTITY_LEVELS,
      rgb: channel({ outputWhite: 2.4 }),
      red: channel({ inputWhite: 2 }),
    };
    expect(buildLevelsLuts(adjustment).red[128]).toBe(154);
  });

  it('keeps every table monotone and inside the output range for a spread of settings', () => {
    let seed = 20261213;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let round = 0; round < 200; round++) {
      const black = Math.floor(random() * 254);
      const settings = channel({
        inputBlack: black,
        inputWhite: black + 2 + Math.floor(random() * (253 - black)),
        gamma: 0.1 + random() * 9.89,
        outputBlack: Math.floor(random() * 256),
        outputWhite: Math.floor(random() * 256),
      });
      const lut = buildLevelsLuts(withRgb(settings)).green;
      const low = Math.min(settings.outputBlack, settings.outputWhite);
      const high = Math.max(settings.outputBlack, settings.outputWhite);
      const rising = settings.outputWhite >= settings.outputBlack;
      for (let level = 0; level < 256; level++) {
        expect(Number.isInteger(lut[level])).toBe(true);
        expect(lut[level]).toBeGreaterThanOrEqual(low);
        expect(lut[level]).toBeLessThanOrEqual(high);
        if (level > 0) {
          if (rising) expect(lut[level]).toBeGreaterThanOrEqual(lut[level - 1]!);
          else expect(lut[level]).toBeLessThanOrEqual(lut[level - 1]!);
        }
      }
    }
  });

  it('does not throw on corrupt replay data and gives the normalised result', () => {
    const corrupt = {
      rgb: { gamma: Number.NaN, inputBlack: 900, inputWhite: -1 },
      red: 7,
    } as unknown as LevelsAdjustment;
    const normalized = normalizeLevelsAdjustment(corrupt);
    expect(buildLevelsLuts(corrupt)).toEqual(buildLevelsLuts(normalized));
  });
});

describe('isIdentityLevels', () => {
  it('is false as soon as any one level moves, in any channel', () => {
    expect(isIdentityLevels(withRgb({ inputBlack: 1 }))).toBe(false);
    expect(isIdentityLevels({ ...IDENTITY_LEVELS, red: channel({ outputWhite: 254 }) })).toBe(false);
    expect(isIdentityLevels({ ...IDENTITY_LEVELS, green: channel({ gamma: 1.5 }) })).toBe(false);
    expect(isIdentityLevels({ ...IDENTITY_LEVELS, blue: channel({ inputWhite: 254 }) })).toBe(false);
  });

  it('notices a change that moves only the darkest level', () => {
    // An output black point of 0.5 rounds every level back to itself except level 0, which goes to 1.
    const lut = buildLevelsLuts(withRgb({ outputBlack: 0.5 })).red;
    expect(lut[0]).toBe(1);
    for (let level = 1; level < 256; level++) expect(lut[level]).toBe(level);
    expect(isIdentityLevels(withRgb({ outputBlack: 0.5 }))).toBe(false);
  });

  it('is true for a change that rounds away to nothing', () => {
    expect(isIdentityLevels(withRgb({ gamma: 1.0001 }))).toBe(true);
  });
});

describe('applyToneLuts', () => {
  const luts = buildLevelsLuts(withRgb({ outputBlack: 100, outputWhite: 100 }));

  it('maps colour, keeps alpha, and does not touch a fully transparent pixel', () => {
    const data = pixels(10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0, 1, 2, 3, 1);
    applyToneLuts(data, luts, null);
    expect([...data]).toEqual([100, 100, 100, 255, 100, 100, 100, 128, 70, 80, 90, 0, 100, 100, 100, 1]);
  });

  it('applies each channel table to its own channel', () => {
    const channelLuts = buildLevelsLuts({
      rgb: IDENTITY_LEVELS_CHANNEL,
      red: channel({ outputWhite: 100 }),
      green: IDENTITY_LEVELS_CHANNEL,
      blue: channel({ outputBlack: 255, outputWhite: 0 }),
    });
    const data = pixels(255, 200, 255, 255);
    applyToneLuts(data, channelLuts, null);
    expect([...data]).toEqual([100, 200, 0, 255]);
  });

  it('follows the selection: none, full, partial blend, and a mask shorter than the image', () => {
    const data = pixels(0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255);
    applyToneLuts(data, luts, Uint8Array.from([0, 255, 128]));
    expect([...data.slice(0, 4)]).toEqual([0, 0, 0, 255]);
    expect([...data.slice(4, 8)]).toEqual([100, 100, 100, 255]);
    expect([...data.slice(8, 12)]).toEqual([50, 50, 50, 255]);
    expect([...data.slice(12, 16)]).toEqual([0, 0, 0, 255]);
  });

  it('gives no coverage at all past the end of a short mask, even when the change is large', () => {
    const invert = buildLevelsLuts(withRgb({ outputBlack: 255, outputWhite: 0 }));
    const data = pixels(0, 0, 0, 255, 0, 0, 0, 255);
    applyToneLuts(data, invert, Uint8Array.from([255]));
    expect([...data]).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
  });

  it('blends toward the adjusted value by coverage, in both directions', () => {
    const data = pixels(200, 200, 200, 255);
    applyToneLuts(data, luts, Uint8Array.from([51]));
    // 200 + (100 - 200) * 0.2 = 180
    expect([...data]).toEqual([180, 180, 180, 255]);
  });

  it('ignores a trailing partial pixel and an empty buffer', () => {
    const data = pixels(10, 20, 30, 255, 7, 8, 9);
    applyToneLuts(data, luts, null);
    expect([...data]).toEqual([100, 100, 100, 255, 7, 8, 9]);
    expect(() => applyToneLuts(new Uint8ClampedArray(0), luts, null)).not.toThrow();
  });

  it('leaves the image unchanged with identity tables', () => {
    const data = pixels(1, 2, 3, 4, 250, 251, 252, 253);
    applyToneLuts(data, buildLevelsLuts(IDENTITY_LEVELS), null);
    expect([...data]).toEqual([1, 2, 3, 4, 250, 251, 252, 253]);
  });
});

describe('buildChannelHistograms', () => {
  it('counts each channel and sums them for the composite', () => {
    const data = pixels(10, 20, 30, 255, 10, 20, 31, 255, 200, 20, 30, 7);
    const result = buildChannelHistograms(data, null);
    expect(result.pixels).toBe(3);
    expect(result.red[10]).toBe(2);
    expect(result.red[200]).toBe(1);
    expect(result.green[20]).toBe(3);
    expect(result.blue[30]).toBe(2);
    expect(result.blue[31]).toBe(1);
    expect(result.rgb[10]).toBe(2);
    expect(result.rgb[20]).toBe(3);
    expect(result.rgb[30]).toBe(2);
    expect(result.rgb[200]).toBe(1);
    expect(result.rgb.reduce((sum, count) => sum + count, 0)).toBe(9);
  });

  it('counts the first and last level in every channel and in the composite', () => {
    const result = buildChannelHistograms(pixels(0, 255, 0, 255, 255, 0, 255, 255), null);
    expect(result.red[0]).toBe(1);
    expect(result.red[255]).toBe(1);
    expect(result.rgb[0]).toBe(3);
    expect(result.rgb[255]).toBe(3);
    expect(result.rgb.length).toBe(256);
  });

  it('skips fully transparent pixels and unselected ones, and counts a faint pixel once', () => {
    const data = pixels(1, 1, 1, 0, 2, 2, 2, 1, 3, 3, 3, 255, 4, 4, 4, 255);
    const result = buildChannelHistograms(data, Uint8Array.from([255, 255, 0, 1]));
    expect(result.pixels).toBe(2);
    expect(result.red[1]).toBe(0);
    expect(result.red[2]).toBe(1);
    expect(result.red[3]).toBe(0);
    expect(result.red[4]).toBe(1);
  });

  it('treats a mask shorter than the image as no coverage past its end', () => {
    const data = pixels(5, 5, 5, 255, 6, 6, 6, 255);
    const result = buildChannelHistograms(data, Uint8Array.from([255]));
    expect(result.pixels).toBe(1);
    expect(result.red[5]).toBe(1);
    expect(result.red[6]).toBe(0);
  });

  it('is empty for empty data and ignores a trailing partial pixel', () => {
    expect(buildChannelHistograms(new Uint8ClampedArray(0), null).pixels).toBe(0);
    expect(buildChannelHistograms(pixels(1, 2, 3), null).pixels).toBe(0);
  });
});

describe('clippedInputPoints', () => {
  const spread = histogramOf({ 0: 1, 5: 1, 100: 996, 250: 1, 255: 1 });

  it('skips the clipped share at each end', () => {
    expect(clippedInputPoints(spread, 1000, 0.001)).toEqual({ black: 5, white: 250 });
  });

  it('with no clip gives the lowest and highest levels present', () => {
    expect(clippedInputPoints(spread, 1000, 0)).toEqual({ black: 0, white: 255 });
    expect(clippedInputPoints(histogramOf({ 30: 4, 90: 4 }), 8, 0)).toEqual({ black: 30, white: 90 });
  });

  it('requires the running count to exceed the clip, not just reach it', () => {
    // 1 pixel is exactly the 0.1% of 1000, so it is clipped: the point moves past level 0.
    expect(clippedInputPoints(spread, 1000, 0.001)!.black).toBe(5);
    // A clip a hair under one pixel keeps level 0.
    expect(clippedInputPoints(spread, 1000, 0.0009)!.black).toBe(0);
    expect(clippedInputPoints(spread, 1000, 0.0009)!.white).toBe(255);
  });

  it('reports no points when they collapse or sit less than two levels apart', () => {
    expect(clippedInputPoints(spread, 1000, 0.002)).toBeNull();
    expect(clippedInputPoints(histogramOf({ 10: 500, 11: 500 }), 1000, 0)).toBeNull();
    expect(clippedInputPoints(histogramOf({ 10: 500, 12: 500 }), 1000, 0)).toEqual({ black: 10, white: 12 });
    expect(clippedInputPoints(histogramOf({ 77: 1000 }), 1000, 0)).toBeNull();
  });

  it('reports no points for no pixels', () => {
    expect(clippedInputPoints(new Uint32Array(256), 0, 0.001)).toBeNull();
    expect(clippedInputPoints(histogramOf({ 10: 5, 100: 5 }), 0, 0)).toBeNull();
    expect(clippedInputPoints(spread, -1, 0.001)).toBeNull();
  });

  it('keeps a bad clip inside its range', () => {
    expect(clippedInputPoints(spread, 1000, -1)).toEqual({ black: 0, white: 255 });
    expect(clippedInputPoints(spread, 1000, Number.NaN)).toEqual(clippedInputPoints(spread, 1000, DEFAULT_AUTO_CLIP));
    expect(clippedInputPoints(spread, 1000, 5)).toEqual(clippedInputPoints(spread, 1000, MAX_AUTO_CLIP));
    expect(DEFAULT_AUTO_CLIP).toBe(0.001);
    expect(MAX_AUTO_CLIP).toBe(0.25);
  });
});

describe('autoLevelsPerChannel', () => {
  it('gives each channel its own points and leaves the composite alone', () => {
    const histograms = histogramsOf(
      histogramOf({ 20: 10, 220: 10 }),
      histogramOf({ 50: 10, 150: 10 }),
      histogramOf({ 0: 10, 255: 10 })
    );
    const result = autoLevelsPerChannel(histograms, 0);
    expect(result.rgb).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(result.red).toEqual(channel({ inputBlack: 20, inputWhite: 220 }));
    expect(result.green).toEqual(channel({ inputBlack: 50, inputWhite: 150 }));
    expect(result.blue).toEqual(IDENTITY_LEVELS_CHANNEL);
  });

  it('leaves a channel with no usable points alone while stretching the others', () => {
    const histograms = histogramsOf(histogramOf({ 40: 20 }), histogramOf({ 30: 10, 90: 10 }), histogramOf({ 40: 20 }));
    const result = autoLevelsPerChannel(histograms, 0);
    expect(result.red).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(result.green).toEqual(channel({ inputBlack: 30, inputWhite: 90 }));
    expect(result.blue).toEqual(IDENTITY_LEVELS_CHANNEL);
  });

  it('uses the default clip when none is given', () => {
    const counts = { 1: 1, 5: 499, 200: 499, 250: 1 };
    const histograms = histogramsOf(histogramOf(counts), histogramOf(counts), histogramOf(counts));
    // 0.1% of 1000 pixels is exactly one pixel, which is clipped at each end.
    expect(autoLevelsPerChannel(histograms).red).toEqual(channel({ inputBlack: 5, inputWhite: 200 }));
    expect(autoLevelsPerChannel(histograms, DEFAULT_AUTO_CLIP).red).toEqual(
      channel({ inputBlack: 5, inputWhite: 200 })
    );
    expect(autoLevelsPerChannel(histograms, 0).red).toEqual(channel({ inputBlack: 1, inputWhite: 250 }));
    expect(autoContrast(histograms).rgb).toEqual(channel({ inputBlack: 5, inputWhite: 200 }));
  });

  it('stretches a low-contrast image to the full range end to end', () => {
    const data = new Uint8ClampedArray(64 * 4);
    for (let pixel = 0; pixel < 64; pixel++) {
      const level = 80 + pixel;
      data.set([level, level, level, 255], pixel * 4);
    }
    const adjustment = autoLevelsPerChannel(buildChannelHistograms(data, null), 0);
    const luts = buildLevelsLuts(adjustment);
    applyToneLuts(data, luts, null);
    expect([...data.slice(0, 3)]).toEqual([0, 0, 0]);
    expect([...data.slice(63 * 4, 63 * 4 + 3)]).toEqual([255, 255, 255]);
  });
});

describe('autoContrast', () => {
  it('shares the lowest black and highest white of the channels, in the composite', () => {
    const histograms = histogramsOf(
      histogramOf({ 20: 10, 220: 10 }),
      histogramOf({ 50: 10, 250: 10 }),
      histogramOf({ 30: 10, 150: 10 })
    );
    const result = autoContrast(histograms, 0);
    expect(result.rgb).toEqual(channel({ inputBlack: 20, inputWhite: 250 }));
    expect(result.red).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(result.green).toEqual(IDENTITY_LEVELS_CHANNEL);
    expect(result.blue).toEqual(IDENTITY_LEVELS_CHANNEL);
  });

  it('loses no more than the clip in any channel', () => {
    const data = new Uint8ClampedArray(1000 * 4);
    for (let pixel = 0; pixel < 1000; pixel++) {
      data.set([40 + (pixel % 100), 60 + (pixel % 120), 20 + (pixel % 90), 255], pixel * 4);
    }
    const histograms = buildChannelHistograms(data, null);
    const adjustment = autoContrast(histograms, 0.01);
    const { inputBlack, inputWhite } = adjustment.rgb;
    for (const histogram of [histograms.red, histograms.green, histograms.blue]) {
      let below = 0;
      let above = 0;
      for (let level = 0; level < 256; level++) {
        if (level < inputBlack) below += histogram[level]!;
        if (level > inputWhite) above += histogram[level]!;
      }
      expect(below).toBeLessThanOrEqual(10);
      expect(above).toBeLessThanOrEqual(10);
    }
  });

  it('ignores a channel with no usable points and uses the rest', () => {
    const histograms = histogramsOf(histogramOf({ 40: 20 }), histogramOf({ 30: 10, 90: 10 }), histogramOf({ 40: 20 }));
    expect(autoContrast(histograms, 0).rgb).toEqual(channel({ inputBlack: 30, inputWhite: 90 }));
  });

  it('leaves the image alone when no channel has usable points', () => {
    const flat = histogramsOf(histogramOf({ 40: 20 }), histogramOf({ 40: 20 }), histogramOf({ 40: 20 }));
    expect(autoContrast(flat, 0)).toBe(IDENTITY_LEVELS);
    expect(autoContrast(histogramsOf(new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)))).toBe(
      IDENTITY_LEVELS
    );
  });

  it('keeps colour balance: the same two points move all three channels', () => {
    const data = pixels(60, 90, 70, 255, 160, 120, 190, 255);
    const adjustment = autoContrast(buildChannelHistograms(data, null), 0);
    const luts = buildLevelsLuts(adjustment);
    expect(adjustment.rgb.inputBlack).toBe(60);
    expect(adjustment.rgb.inputWhite).toBe(190);
    expect(luts.red[60]).toBe(luts.green[60]);
    expect(luts.green[190]).toBe(luts.blue[190]);
    expect(luts.red[60]).toBe(0);
    expect(luts.red[190]).toBe(255);
  });
});
