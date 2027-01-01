import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';

import type { PhotoSize } from '../global-setup/photo-stage';

export const PHOTO_SOURCE_SHA256 = 'b22b6cdeb8425f0c2f2f19b54e521361638c6a0093c9ee7948f3cc165cae7ca4';
export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

// Resize the licensed repository photograph to avoid committing large binaries.
export async function makePhoto(source: string, size: PhotoSize): Promise<Buffer> {
  const input = await readFile(source);
  if (sha256(input) !== PHOTO_SOURCE_SHA256) throw new Error('Photo source checksum changed');
  if (
    ![size.width, size.height].every((n) => Number.isSafeInteger(n) && n > 0) ||
    size.width * size.height > 25_000_000
  )
    throw new Error('Invalid photo dimensions');
  return sharp(input)
    .resize(size.width, size.height, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 85, chromaSubsampling: '4:4:4' })
    .toBuffer();
}

export function photoPoints(size: PhotoSize): { x: number; y: number }[] {
  return [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((fy) =>
    [0.1, 0.3, 0.5, 0.7, 0.9].map((fx) => ({
      x: Math.floor((size.width - 1) * fx),
      y: Math.floor((size.height - 1) * fy),
    }))
  );
}

export async function referenceSamples(image: Buffer, size: PhotoSize): Promise<number[][]> {
  // Alpha is read, not assumed: a PNG export that lost transparency must not compare equal. A JPEG decodes opaque.
  const { data, info } = await sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== size.width || info.height !== size.height || info.channels !== 4) {
    throw new Error('Decoded photo dimensions or channels differ');
  }
  return photoPoints(size).map(({ x, y }) => {
    const at = (y * size.width + x) * 4;
    return [data[at], data[at + 1], data[at + 2], data[at + 3]];
  });
}

export function samplesWithin(actual: number[][], expected: number[][], tolerance: number): boolean {
  return (
    actual.length === expected.length &&
    actual.every(
      (pixel, i) =>
        pixel.length === 4 &&
        expected[i]?.length === 4 &&
        pixel.every((value, channel) => Math.abs(value - expected[i][channel]) <= tolerance)
    )
  );
}

export function invertSamples(samples: number[][]): number[][] {
  return samples.map(([r, g, b, a]) => [255 - r, 255 - g, 255 - b, a]);
}
