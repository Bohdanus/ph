import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PHOTO_SIZES } from '../../global-setup/photo-stage';
import { makePhoto, referenceSamples, photoPoints, samplesWithin, invertSamples, sha256 } from '../photo-lifecycle';

const source = fileURLToPath(new URL('../../fixtures/landscape-photo.jpg', import.meta.url));
const size = { width: 128, height: 96 };

describe('photo lifecycle fixture and oracle', () => {
  it('generates repeatable nonuniform JPEG pixels at the requested size', async () => {
    const first = await makePhoto(source, size);
    const second = await makePhoto(source, size);
    expect(sha256(first)).toBe(sha256(second));
    const samples = await referenceSamples(first, size);
    expect(samples).toHaveLength(photoPoints(size).length);
    expect(new Set(samples.map((p) => p.join(','))).size).toBeGreaterThan(5);
    expect(samplesWithin(samples, samples, 0)).toBe(true);
    expect(samplesWithin(samples, invertSamples(samples), 3)).toBe(false);
    expect(samplesWithin(samples.slice(1), samples, 0)).toBe(false);
    expect(samplesWithin([[1, 2, 3]], [[1, 2, 3, 255]], 0)).toBe(false);
  });

  // PEWORK-1814: the export check reads the downloaded PNG through this function, so it must see lost transparency.
  it.each([255, 128, 0])('keeps a decoded PNG alpha of %i', async (alpha) => {
    const pixel = { width: 1, height: 1 };
    const png = await sharp(Buffer.from([27, 82, 145, alpha]), { raw: { ...pixel, channels: 4 } })
      .png()
      .toBuffer();
    const samples = await referenceSamples(png, pixel);
    expect(samples).toEqual(photoPoints(pixel).map(() => [27, 82, 145, alpha]));
    const opaque = photoPoints(pixel).map(() => [27, 82, 145, 255]);
    expect(samplesWithin(samples, opaque, 3)).toBe(alpha === 255);
  });

  it('accepts the largest stage and nothing bigger', async () => {
    expect(PHOTO_SIZES.initial).toEqual({ width: 5000, height: 5000 });
    expect(PHOTO_SIZES.poc).toEqual({ width: 4000, height: 3000 });
    await expect(makePhoto(source, { width: 5000, height: 5001 })).rejects.toThrow('dimensions');
    const jpeg = await makePhoto(source, PHOTO_SIZES.initial);
    expect(jpeg.length, 'the journey refuses a bigger upload').toBeLessThan(15_000_000);
    const metadata = await sharp(jpeg).metadata();
    expect([metadata.width, metadata.height]).toEqual([5000, 5000]);
  });

  it('rejects invalid dimensions, changed source and mismatched decoded geometry', async () => {
    await expect(makePhoto(source, { width: 0, height: 10 })).rejects.toThrow('dimensions');
    await expect(makePhoto(source, { width: 6251, height: 4000 })).rejects.toThrow('dimensions');
    await expect(
      makePhoto(fileURLToPath(new URL('../../fixtures/split-half-red-blue.png', import.meta.url)), size)
    ).rejects.toThrow('checksum');
    const jpeg = await makePhoto(source, size);
    await expect(referenceSamples(jpeg, { width: 96, height: 128 })).rejects.toThrow('dimensions');
  });
});
