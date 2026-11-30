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
    expect(EVERYDAY_PARITY_MIN_DIFF_PIXELS).toBe(256);
  });

  const baseResult: CompareResult = {
    matches: true,
    diffPixels: 0,
    diffRatio: 0,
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

  it('meetsEverydayParityBar returns true for within-channel-delta of 2', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 100,
      diffRatio: 0.0005,
      channelDelta: {
        r: { max: 2, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 2, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(true);
  });

  it('meetsEverydayParityBar returns false for channel delta exceeding 2', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 100,
      diffRatio: 0.0005,
      channelDelta: {
        r: { max: 3, mean: 150 },
        g: { max: 1, mean: 50 },
        b: { max: 2, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('meetsEverydayParityBar returns false for diffRatio exceeding 0.1%', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 500,
      diffRatio: 0.002,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('meetsEverydayParityBar returns false for diffPixels exceeding floor', () => {
    const result: CompareResult = {
      ...baseResult,
      diffPixels: 300,
      diffRatio: 0.0001,
      channelDelta: {
        r: { max: 1, mean: 100 },
        g: { max: 1, mean: 50 },
        b: { max: 1, mean: 100 },
        a: { max: 0, mean: 0 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });

  it('meetsEverydayParityBar returns false for non-matching result', () => {
    const result: CompareResult = {
      ...baseResult,
      matches: false,
      diffPixels: 1000,
      diffRatio: 0.01,
      channelDelta: {
        r: { max: 10, mean: 500 },
        g: { max: 10, mean: 500 },
        b: { max: 10, mean: 500 },
        a: { max: 10, mean: 500 },
      },
    };
    expect(meetsEverydayParityBar(result)).toBe(false);
  });
});
