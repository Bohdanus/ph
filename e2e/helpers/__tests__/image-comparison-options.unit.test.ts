import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { compareScreenshots } from '../image-comparison';

// PEWORK-343 item 9. pixelmatch counts NO pixel as different when `threshold` is NaN, Infinity, negative or above 1, so a
// bad option turned a comparison into one that could never fail. These tests drive the real comparison on real PNGs.

const solid = (r: number, g: number, b: number): Promise<Buffer> =>
  sharp({ create: { width: 8, height: 8, channels: 4, background: { r, g, b, alpha: 1 } } })
    .png()
    .toBuffer();

describe('compareScreenshots refuses an option that would make it unable to fail', () => {
  it('control: the same two different images are caught at the default and at the extremes of the valid range', async () => {
    const black = await solid(0, 0, 0);
    const red = await solid(255, 0, 0);
    for (const threshold of [undefined, 0, 0.1, 1]) {
      const result = await compareScreenshots(black, red, threshold === undefined ? {} : { threshold });
      // Black against red is a real difference at every valid threshold below 1; at 1 nothing exceeds the distance.
      if (threshold !== 1) expect(result.diffPixels).toBe(64);
    }
    expect((await compareScreenshots(black, red)).matches).toBe(false);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['negative', -1],
    ['above 1', 5],
    ['a numeric string', '0.1' as unknown as number],
  ])('threshold %s is refused with a RangeError naming the option, before any decoding', async (_name, threshold) => {
    const black = await solid(0, 0, 0);
    await expect(compareScreenshots(black, black, { threshold })).rejects.toThrow(/threshold must be a finite number/);
    // Not even a buffer is needed: the refusal comes first.
    await expect(compareScreenshots(Buffer.from('not a png'), Buffer.from('x'), { threshold })).rejects.toBeInstanceOf(
      RangeError
    );
  });

  it.each([
    ['maxDiffPixels', { maxDiffPixels: Number.POSITIVE_INFINITY }],
    ['maxDiffPixels', { maxDiffPixels: Number.NaN }],
    ['maxDiffPixels', { maxDiffPixels: -1 }],
    ['maxDiffPixelRatio', { maxDiffPixelRatio: Number.POSITIVE_INFINITY }],
    ['maxDiffPixelRatio', { maxDiffPixelRatio: 1.5 }],
    ['maxDiffPixelRatio', { maxDiffPixelRatio: Number.NaN }],
  ])('%s out of range is refused', async (name, options) => {
    const black = await solid(0, 0, 0);
    await expect(compareScreenshots(black, black, options)).rejects.toThrow(
      new RegExp(`${name} must be a finite number`)
    );
  });

  it('the boundaries of every range are accepted', async () => {
    const black = await solid(0, 0, 0);
    const red = await solid(255, 0, 0);
    const edge = await compareScreenshots(black, red, {
      threshold: 0,
      maxDiffPixels: 0,
      maxDiffPixelRatio: 0,
    });
    expect(edge.matches).toBe(false);
    const widest = await compareScreenshots(black, red, {
      threshold: 1,
      maxDiffPixels: Number.MAX_SAFE_INTEGER,
      maxDiffPixelRatio: 1,
    });
    expect(widest.matches).toBe(true);
  });

  it('a valid option still behaves exactly as before on identical images', async () => {
    const red = await solid(255, 0, 0);
    expect(await compareScreenshots(red, red, { threshold: 0.01 })).toMatchObject({ matches: true, diffPixels: 0 });
  });
});
