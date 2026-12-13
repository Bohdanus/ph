/**
 * PEWORK-289: what a user is told when a PNG's header is refused, through the real `loadImageFile` entry point.
 * These messages were produced by the importer's former private header parser; they are pinned here so that
 * delegating to the shared primitive cannot change them. (The sibling `.signatures` file pins the 10,000 x 10,000
 * boundary and the SVG-wrapped cases; this file covers the file-level invalid-header and 32-bit-range cases.)
 */
import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

import { loadImageFile } from '../image-load-save-utils.ts';

vi.mock('../psd-utils.ts', () => ({ loadPsd: vi.fn() }));
vi.mock('../tiff-utils.ts', () => ({ loadTiffFile: vi.fn() }));
vi.mock('../bmp-utils.ts', () => ({ loadBmpFile: vi.fn() }));
vi.mock('../avif-utils.ts', () => ({ loadAvifFile: vi.fn() }));
vi.mock('../ico-utils.ts', () => ({ loadIcoFile: vi.fn() }));

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const be32 = (n: number): number[] => [(n / 0x1000000) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

function pngHeader(width: number, height: number, o: { crcXor?: number; depth?: number } = {}): Uint8Array {
  const type = [0x49, 0x48, 0x44, 0x52];
  const data = [...be32(width), ...be32(height), o.depth ?? 8, 6, 0, 0, 0];
  const crc = (nodeCrc32(Buffer.from([...type, ...data])) ^ (o.crcXor ?? 0)) >>> 0;
  return Uint8Array.from([...SIGNATURE, ...be32(13), ...type, ...data, ...be32(crc)]);
}

const file = (bytes: Uint8Array) => {
  const copy = new Uint8Array(bytes.length); // a plain ArrayBuffer-backed copy, which is what a File takes
  copy.set(bytes);
  return new File([copy], 'photo.png', { type: 'image/png' });
};

describe("PNG header refusals reach the user with the importer's own wording", () => {
  it('a header whose CRC does not verify is "an invalid IHDR", even when it declares an absurd size', async () => {
    for (const [w, h] of [
      [640, 480],
      [2 ** 31, 4],
      [2 ** 32 - 1, 2 ** 32 - 1],
      [0, 5],
    ] as const) {
      await expect(loadImageFile(file(pngHeader(w, h, { crcXor: 1 }))), `${w}x${h}`).rejects.toThrow(
        'PNG image has an invalid IHDR'
      );
    }
  });

  it('a header with an illegal bit depth, or cut short after the signature, is "an invalid IHDR"', async () => {
    await expect(loadImageFile(file(pngHeader(10, 10, { depth: 7 })))).rejects.toThrow('PNG image has an invalid IHDR');
    await expect(loadImageFile(file(pngHeader(10, 10).subarray(0, 20)))).rejects.toThrow(
      'PNG image has an invalid IHDR'
    );
    await expect(loadImageFile(file(pngHeader(0, 10)))).rejects.toThrow('PNG image has an invalid IHDR');
  });

  it('a CRC-valid header above the pixel limit is "too large to open" with the declared size, across the 32-bit range', async () => {
    const limit = 'Maximum is 100000000 pixels.';
    await expect(loadImageFile(file(pngHeader(10_001, 10_000)))).rejects.toThrow(
      `PNG image is too large to open (10001×10000). ${limit}`
    );
    await expect(loadImageFile(file(pngHeader(2 ** 31, 2 ** 31)))).rejects.toThrow(
      `PNG image is too large to open (2147483648×2147483648). ${limit}`
    );
    await expect(loadImageFile(file(pngHeader(2 ** 32 - 1, 1)))).rejects.toThrow(
      `PNG image is too large to open (4294967295×1). ${limit}`
    );
    await expect(loadImageFile(file(pngHeader(2 ** 31 - 1, 2 ** 31 - 1)))).rejects.toThrow(
      `PNG image is too large to open (2147483647×2147483647). ${limit}`
    );
  });
});
