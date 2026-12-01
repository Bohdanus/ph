import { describe, expect, it } from 'vitest';
import {
  meetsEverydayParityBar,
  EVERYDAY_PARITY_MAX_CHANNEL_DELTA,
  EVERYDAY_PARITY_MAX_DIFF_PIXEL_RATIO,
  EVERYDAY_PARITY_MIN_DIFF_PIXELS,
} from '../image-comparison.ts';
import type { CompareResult } from '../image-comparison.ts';

describe('ADR-0002: Everyday-parity bar constants and helper', () => {
  it('exports everyday-parity constants', () => {
    expect(EVERYDAY_PARITY_MAX_CHANNEL_DELTA).toBe(2);
    expect(EVERYDAY_PARITY_MAX_DIFF_PIXEL_RATIO).toBe(0.001);
    expect(EVERYDAY_PARITY_MIN_DIFF_PIXELS).toBe(16);
  });

  const baseResult: CompareResult = {
    matches: true,
    diffPixels: 0,
    diffRatio: 0,
    pixelCount: 10_000,
    premultipliedDiffPixels: 0,
    maxPremultipliedChannelDelta: 0,
    channelDelta: {
      r: { max: 0, mean: 0 },
      g: { max: 0, mean: 0 },
      b: { max: 0, mean: 0 },
      a: { max: 0, mean: 0 },
    },
  };

  it('meetsEverydayParityBar returns true for identical images', () => {
    expect(meetsEverydayParityBar(baseResult)).toBe(true);
  });

  it('meetsEverydayParityBar ignores premultiplied channel deltas of 2 or less', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 100,
      diffRatio: 0.0005,
      maxPremultipliedChannelDelta: 2,
      channelDelta: {
        r: { max: 2, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 2, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(true);
  });

  it('meetsEverydayParityBar counts pixels with premultiplied channel deltas above 2', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 100,
      diffRatio: 0.0005,
      premultipliedDiffPixels: 17,
      maxPremultipliedChannelDelta: 3,
      channelDelta: {
        r: { max: 3, mean: 150 },
        g: { max: 1, mean: 50 },
        b: { max: 2, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('meetsEverydayParityBar rejects a pixel count beyond the rounded percentage allowance', () => {
    const result: CompareResult = {
      ...baseResult,
      pixelCount: 20_000,
      diffPixels: 500,
      diffRatio: 0.002,
      premultipliedDiffPixels: 21,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('allows the 16-pixel floor even when the generic comparison does not match', () => {
    const result: CompareResult = {
      ...baseResult,
      matches: false,
      diffPixels: EVERYDAY_PARITY_MIN_DIFF_PIXELS,
      diffRatio: 0.0016,
      premultipliedDiffPixels: EVERYDAY_PARITY_MIN_DIFF_PIXELS,
      maxPremultipliedChannelDelta: 255,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(true);
  });

  it('allows more than 16 differing pixels when they are within the ratio bar', () => {
    const result: CompareResult = {
      ...baseResult,
      pixelCount: 300_000,
      matches: false,
      diffPixels: 300,
      diffRatio: EVERYDAY_PARITY_MAX_DIFF_PIXEL_RATIO,
      premultipliedDiffPixels: 300,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(true);
  });

  it('rejects results exceeding both the pixel floor and ratio bar', () => {
    const result: CompareResult = {
      ...baseResult,
      matches: false,
      diffPixels: EVERYDAY_PARITY_MIN_DIFF_PIXELS + 1,
      diffRatio: EVERYDAY_PARITY_MAX_DIFF_PIXEL_RATIO + 0.00001,
      premultipliedDiffPixels: EVERYDAY_PARITY_MIN_DIFF_PIXELS + 1,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('rounds the percentage allowance up to the next whole pixel', () => {
    const result: CompareResult = {
      ...baseResult,
      pixelCount: 17_001,
      premultipliedDiffPixels: 18,
    };
    expect(meetsEverydayParityBar(result)).toBe(true);
    expect(meetsEverydayParityBar({ ...result, premultipliedDiffPixels: 19 })).toBe(false);
  });

  it('rejects image size mismatches', () => {
    const result: CompareResult = {
      ...baseResult,
      sizeMismatch: {
        actual: { width: 100, height: 100 },
        expected: { width: 101, height: 100 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });
});
