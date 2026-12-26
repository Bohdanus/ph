import { describe, expect, it } from 'vitest';

import {
  LEVELS_EYEDROPPER_SAMPLE_SIZE,
  sampleLevelsColor,
  setBlackPointFromSample,
  setGrayPointFromSample,
  setWhitePointFromSample,
  type LevelsSample,
  type LevelsSampleResult,
} from '../levels-eyedropper.ts';
import {
  IDENTITY_LEVELS,
  IDENTITY_LEVELS_CHANNEL,
  buildLevelsLuts,
  normalizeLevelsAdjustment,
  type LevelsAdjustment,
  type LevelsChannelSettings,
} from '../../util/tone-lut.ts';

const channel = (overrides: Partial<LevelsChannelSettings>): LevelsChannelSettings => ({
  ...IDENTITY_LEVELS_CHANNEL,
  ...overrides,
});

function raster(width: number, height: number, pixelAt: (x: number, y: number) => readonly number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixelAt(x, y), (y * width + x) * 4);
  }
  return data;
}

function accepted(result: LevelsSampleResult): LevelsAdjustment {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  // Whatever is accepted is stored as is: normalising must not move it.
  expect(normalizeLevelsAdjustment(result.levels)).toEqual(result.levels);
  return result.levels;
}

function mapped(levels: LevelsAdjustment, { red, green, blue }: LevelsSample): number[] {
  const luts = buildLevelsLuts(levels);
  return [luts.red[red]!, luts.green[green]!, luts.blue[blue]!];
}

describe('sampleLevelsColor', () => {
  it('averages the five by five square, so one noisy pixel under the pointer does not decide the point', () => {
    const data = raster(9, 9, (x, y) => (x === 4 && y === 4 ? [255, 0, 0, 255] : [100, 100, 100, 255]));

    expect(LEVELS_EYEDROPPER_SAMPLE_SIZE).toBe(5);
    // Red (24 * 100 + 255) / 25 = 106.2, green and blue 2400 / 25 = 96.
    expect(sampleLevelsColor(data, 9, 9, { x: 4.7, y: 4.2 })).toEqual({ red: 106, green: 96, blue: 96 });
  });

  it('reads nothing outside the square', () => {
    const inside = (x: number, y: number) => Math.abs(x - 4) <= 2 && Math.abs(y - 4) <= 2;
    const data = raster(9, 9, (x, y) => (inside(x, y) ? [10, 20, 30, 255] : [255, 255, 255, 255]));

    expect(sampleLevelsColor(data, 9, 9, { x: 4, y: 4 })).toEqual({ red: 10, green: 20, blue: 30 });
  });

  it('clips the square at a corner instead of sliding it', () => {
    const data = raster(9, 9, (x, y) => (x <= 2 && y <= 2 ? [10, 20, 30, 255] : [255, 255, 255, 255]));

    expect(sampleLevelsColor(data, 9, 9, { x: 0, y: 0 })).toEqual({ red: 10, green: 20, blue: 30 });
  });

  it('weighs pixels by alpha, so the hidden colour of transparent neighbours does not leak in', () => {
    const data = raster(5, 5, (x) => (x < 2 ? [0, 0, 0, 0] : x === 2 ? [200, 100, 50, 255] : [80, 40, 20, 51]));

    // Weights 255 and 2 * 51: (200 * 255 + 80 * 102) / 357 = 165.7.
    expect(sampleLevelsColor(data, 5, 5, { x: 2, y: 2 })).toEqual({ red: 166, green: 83, blue: 41 });
  });

  it('has no sample for a transparent pixel or a point off the raster', () => {
    const data = raster(5, 5, (x) => (x === 2 ? [0, 0, 0, 0] : [80, 40, 20, 255]));

    expect(sampleLevelsColor(data, 5, 5, { x: 2, y: 2 })).toBeNull();
    for (const point of [
      { x: -0.1, y: 1 },
      { x: 5, y: 1 },
      { x: 1, y: -1 },
      { x: 1, y: 5 },
      { x: Number.NaN, y: 1 },
    ]) {
      expect(sampleLevelsColor(data, 5, 5, point)).toBeNull();
    }
  });
});

describe('black and white points', () => {
  const dark: LevelsSample = { red: 12, green: 20, blue: 31 };
  const light: LevelsSample = { red: 240, green: 230, blue: 201 };

  it('sets each colour channel input point to the sampled level and leaves the composite alone', () => {
    expect(accepted(setBlackPointFromSample(IDENTITY_LEVELS, dark))).toEqual({
      rgb: IDENTITY_LEVELS_CHANNEL,
      red: channel({ inputBlack: 12 }),
      green: channel({ inputBlack: 20 }),
      blue: channel({ inputBlack: 31 }),
    });
    expect(accepted(setWhitePointFromSample(IDENTITY_LEVELS, light))).toEqual({
      rgb: IDENTITY_LEVELS_CHANNEL,
      red: channel({ inputWhite: 240 }),
      green: channel({ inputWhite: 230 }),
      blue: channel({ inputWhite: 201 }),
    });
  });

  it('keeps the other point, the gamma and the output range', () => {
    const own = channel({ inputBlack: 5, gamma: 1.4, inputWhite: 250, outputBlack: 10, outputWhite: 240 });
    const before: LevelsAdjustment = { rgb: IDENTITY_LEVELS_CHANNEL, red: own, green: own, blue: own };

    expect(accepted(setBlackPointFromSample(before, dark)).red).toEqual({ ...own, inputBlack: 12 });
    expect(accepted(setWhitePointFromSample(before, light)).red).toEqual({ ...own, inputWhite: 240 });
  });

  it('replaces an earlier pick rather than adding to it, and repeating a pick changes nothing', () => {
    const first = accepted(setBlackPointFromSample(IDENTITY_LEVELS, { red: 60, green: 60, blue: 60 }));
    const second = accepted(setBlackPointFromSample(first, dark));

    expect(second).toEqual(accepted(setBlackPointFromSample(IDENTITY_LEVELS, dark)));
    expect(accepted(setBlackPointFromSample(second, dark))).toEqual(second);
  });

  it('accounts for the composite, which runs first, so the clicked colour still lands on black and white', () => {
    const before: LevelsAdjustment = {
      ...IDENTITY_LEVELS,
      rgb: channel({ inputBlack: 8, gamma: 1.7, inputWhite: 244, outputBlack: 6, outputWhite: 250 }),
    };
    const levels = accepted(
      setWhitePointFromSample(accepted(setBlackPointFromSample(before, dark)), {
        red: 200,
        green: 190,
        blue: 180,
      })
    );

    expect(levels.rgb).toEqual(before.rgb);
    expect(mapped(levels, dark)).toEqual([0, 0, 0]);
    expect(mapped(levels, { red: 200, green: 190, blue: 180 })).toEqual([255, 255, 255]);
  });

  it('accepts points exactly two levels apart and refuses closer ones in any one channel', () => {
    const before: LevelsAdjustment = { ...IDENTITY_LEVELS, blue: channel({ inputWhite: 100 }) };

    expect(accepted(setBlackPointFromSample(before, { red: 0, green: 0, blue: 98 })).blue.inputBlack).toBe(98);
    expect(setBlackPointFromSample(before, { red: 0, green: 0, blue: 99 })).toEqual({
      ok: false,
      reason: 'points-too-close',
    });

    const blackSet: LevelsAdjustment = { ...IDENTITY_LEVELS, blue: channel({ inputBlack: 98 }) };
    expect(accepted(setWhitePointFromSample(blackSet, { red: 255, green: 255, blue: 100 })).blue.inputWhite).toBe(100);
    expect(setWhitePointFromSample(blackSet, { red: 255, green: 255, blue: 99 })).toEqual({
      ok: false,
      reason: 'points-too-close',
    });
  });
});

describe('gray point', () => {
  const cast: LevelsSample = { red: 150, green: 120, blue: 100 };

  it('makes the sample neutral at its own luminance and moves only the gammas', () => {
    const levels = accepted(setGrayPointFromSample(IDENTITY_LEVELS, cast));

    // 0.2126 * 150 + 0.7152 * 120 + 0.0722 * 100 = 124.9.
    expect(mapped(levels, cast)).toEqual([125, 125, 125]);
    expect(levels.rgb).toEqual(IDENTITY_LEVELS_CHANNEL);
    for (const name of ['red', 'green', 'blue'] as const) {
      expect(levels[name]).toEqual({ ...IDENTITY_LEVELS_CHANNEL, gamma: levels[name].gamma });
    }
    expect(levels.red.gamma).toBeLessThan(1);
    expect(levels.blue.gamma).toBeGreaterThan(1);
  });

  it('leaves a neutral sample at gamma 1', () => {
    const levels = accepted(setGrayPointFromSample(IDENTITY_LEVELS, { red: 90, green: 90, blue: 90 }));
    for (const name of ['red', 'green', 'blue'] as const) expect(levels[name].gamma).toBeCloseTo(1, 12);
  });

  it('does not compound: a second pick ignores the gammas the first one set', () => {
    const first = accepted(setGrayPointFromSample(IDENTITY_LEVELS, { red: 60, green: 90, blue: 140 }));
    expect(accepted(setGrayPointFromSample(first, cast))).toEqual(
      accepted(setGrayPointFromSample(IDENTITY_LEVELS, cast))
    );
  });

  it('stays neutral over existing points, a composite and unequal output ranges', () => {
    const before: LevelsAdjustment = {
      rgb: channel({ inputBlack: 5, gamma: 1.2, inputWhite: 250 }),
      red: channel({ inputBlack: 12, inputWhite: 240, outputBlack: 10 }),
      green: channel({ inputBlack: 20, inputWhite: 230, outputWhite: 245 }),
      blue: channel({ inputBlack: 31, inputWhite: 201 }),
    };
    const output = mapped(accepted(setGrayPointFromSample(before, cast)), cast);
    expect(Math.max(...output) - Math.min(...output)).toBeLessThanOrEqual(1);
  });

  it.each<LevelsSample>([
    { red: 0, green: 120, blue: 100 },
    { red: 150, green: 255, blue: 100 },
    { red: 0, green: 0, blue: 0 },
  ])('refuses a sample clipped in a channel, which no gamma can move: %o', (sample) => {
    expect(setGrayPointFromSample(IDENTITY_LEVELS, sample)).toEqual({ ok: false, reason: 'sample-clipped' });
  });

  it('refuses a cast that needs a gamma outside the dialog range instead of clamping it', () => {
    expect(setGrayPointFromSample(IDENTITY_LEVELS, { red: 254, green: 40, blue: 40 })).toEqual({
      ok: false,
      reason: 'gamma-out-of-range',
    });
  });

  it('refuses when a channel output range cannot reach the shared gray', () => {
    const before: LevelsAdjustment = { ...IDENTITY_LEVELS, red: channel({ outputBlack: 200 }) };
    expect(setGrayPointFromSample(before, cast)).toEqual({ ok: false, reason: 'gray-unreachable' });

    const flat: LevelsAdjustment = { ...IDENTITY_LEVELS, red: channel({ outputBlack: 90, outputWhite: 90 }) };
    expect(setGrayPointFromSample(flat, cast)).toEqual({ ok: false, reason: 'gray-unreachable' });
  });
});
