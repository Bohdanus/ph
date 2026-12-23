import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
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

  it('rejects invalid dimensions, changed source and mismatched decoded geometry', async () => {
    await expect(makePhoto(source, { width: 0, height: 10 })).rejects.toThrow('dimensions');
    await expect(makePhoto(source, { width: 6001, height: 4000 })).rejects.toThrow('dimensions');
    await expect(
      makePhoto(fileURLToPath(new URL('../../fixtures/split-half-red-blue.png', import.meta.url)), size)
    ).rejects.toThrow('checksum');
    const jpeg = await makePhoto(source, size);
    await expect(referenceSamples(jpeg, { width: 96, height: 128 })).rejects.toThrow('dimensions');
  });
});
