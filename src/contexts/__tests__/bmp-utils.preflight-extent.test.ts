/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1150 (170570a9a).
 *
 * What it pins that the card's own tests do not: the EXACT size of the trailing metadata that preflightBmpFile must
 * keep clear of the pixel offset. The landed tests put pixelOffset exactly at the DIB end (41/51: zero mask bytes) or a
 * full 12 bytes after it; nothing sits one byte inside the mask block, so `metadataEnd += 11` survives.
 *
 * Mutants this kills (ids are the review's): BM05 (mask block 12 -> 11), BM11 (alpha-bitfields +16 -> +15),
 * BM12 (alpha-bitfields 52: +4 -> +3), BM18 (pixel-offset ceiling > -> >=), BM22 (pixel ceiling > -> >=),
 * BM26 (palette entry 4 -> 3 bytes), BM33 (prefix ceiling > -> >=).
 */
import { describe, expect, it } from 'vitest';

import { decodeBmp, preflightBmpFile } from '../bmp-utils.ts';

const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

type Spec = {
  dibSize: number;
  pixelOffset: number;
  compression: number;
  bitsPerPixel: number;
  colorsUsed?: number;
  width?: number;
  height?: number;
  masks?: number[];
  /** Pixel bytes written at pixelOffset (default 4). */
  pixelBytes?: number;
};

/** A 1x1 BMP whose masks (when the header does not hold them) follow the DIB header, as decodeBmp reads them. */
function bmp(spec: Spec): Uint8Array {
  const { dibSize, pixelOffset, compression, bitsPerPixel } = spec;
  const width = spec.width ?? 1;
  const height = spec.height ?? 1;
  const masks = spec.masks ?? [0xf800, 0x07e0, 0x001f, 0];
  const total = Math.max(pixelOffset + (spec.pixelBytes ?? 4), 14 + dibSize + 16);
  const bytes = new Uint8Array(total);
  const put = (offset: number, values: number[]) => values.forEach((v, i) => (bytes[offset + i] = v));
  put(0, [0x42, 0x4d, ...u32(total), 0, 0, 0, 0, ...u32(pixelOffset)]);
  put(14, u32(dibSize));
  put(18, u32(width));
  put(22, u32(height));
  put(26, u16(1));
  put(28, u16(bitsPerPixel));
  put(30, u32(compression));
  put(46, u32(spec.colorsUsed ?? 0));
  // masks: inside the header from 52 bytes on, otherwise directly after it
  const maskAt = dibSize >= 52 ? 54 : 14 + dibSize;
  put(maskAt, [...u32(masks[0]), ...u32(masks[1]), ...u32(masks[2])]);
  // BI_ALPHABITFIELDS: the alpha mask is the fourth DWORD, at 66 for both the 40- and the 52-byte header
  if (compression === 6) put(66, u32(masks[3]));
  return bytes;
}

const preflight = (bytes: Uint8Array, allowNativeCompression = false, declaredSize?: number) => {
  const blob = new Blob([bytes as BlobPart], { type: 'image/bmp' });
  // The prefix ceiling is 400 MB: report that size without allocating it (only the first bytes are ever read or sliced).
  if (declaredSize !== undefined) Object.defineProperty(blob, 'size', { value: declaredSize });
  return preflightBmpFile(blob, { allowNativeCompression });
};
const decodeVerdict = (bytes: Uint8Array) => {
  try {
    decodeBmp(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  }
};

describe('preflightBmpFile: the exact extent of the trailing BI_BITFIELDS masks (PEWORK-1150)', () => {
  it.each([40, 41, 45, 51])(
    'dibSize %i: one byte inside the 12-byte mask block is refused, the 12th byte clears it',
    async (dibSize) => {
      const end = 14 + dibSize;
      const inside = bmp({ dibSize, pixelOffset: end + 11, compression: 3, bitsPerPixel: 16 });
      await expect(preflight(inside)).rejects.toThrow('Invalid BMP pixel data offset');
      expect(decodeVerdict(inside)).toBe('Invalid BMP pixel data offset');

      const clear = bmp({ dibSize, pixelOffset: end + 12, compression: 3, bitsPerPixel: 16 });
      await expect(preflight(clear)).resolves.toBeInstanceOf(Blob);
      expect(decodeVerdict(clear)).toBe('ok');
    }
  );

  it('preflight and decodeBmp agree on the offset for every pixelOffset around the mask block', async () => {
    for (const dibSize of [40, 41, 51, 52]) {
      for (let offset = 14 + dibSize - 2; offset <= 14 + dibSize + 14; offset++) {
        const bytes = bmp({ dibSize, pixelOffset: offset, compression: 3, bitsPerPixel: 16 });
        let preflightOk = true;
        try {
          await preflight(bytes);
        } catch {
          preflightOk = false;
        }
        // whatever preflight lets through, decodeBmp must never refuse for the pixel data offset
        if (preflightOk)
          expect(decodeVerdict(bytes), `dibSize ${dibSize} offset ${offset}`).not.toBe('Invalid BMP pixel data offset');
      }
    }
  });

  it.each([
    [40, 15, 16],
    [52, 3, 4],
  ])(
    'BI_ALPHABITFIELDS dibSize %i: %i trailing mask bytes are refused, %i are accepted',
    async (dibSize, tooFew, enough) => {
      const masks = [0x7c00, 0x03e0, 0x001f, 0x8000];
      const end = 14 + dibSize;
      const refused = bmp({ dibSize, pixelOffset: end + tooFew, compression: 6, bitsPerPixel: 16, masks });
      await expect(preflight(refused, true)).rejects.toThrow('Invalid BMP pixel data offset');
      const accepted = bmp({ dibSize, pixelOffset: end + enough, compression: 6, bitsPerPixel: 16, masks });
      await expect(preflight(accepted, true)).resolves.toBeInstanceOf(Blob);
    }
  );

  it('budgets a 4-byte palette entry per colour', async () => {
    const end = 14 + 40;
    // colorsUsed 2 -> 8 palette bytes
    const refused = bmp({ dibSize: 40, pixelOffset: end + 7, compression: 0, bitsPerPixel: 8, colorsUsed: 2 });
    await expect(preflight(refused)).rejects.toThrow('Invalid BMP pixel data offset');
    const accepted = bmp({ dibSize: 40, pixelOffset: end + 8, compression: 0, bitsPerPixel: 8, colorsUsed: 2 });
    await expect(preflight(accepted)).resolves.toBeInstanceOf(Blob);
  });
});

describe('preflightBmpFile: ceilings are inclusive at exactly the limit (header-only blobs, nothing large is allocated)', () => {
  it('a pixelOffset of exactly 1 MiB passes the offset ceiling and fails only for missing pixel bytes; one more is "too large"', async () => {
    const atCeiling = bmp({ dibSize: 40, pixelOffset: 1_048_576, compression: 0, bitsPerPixel: 24, pixelBytes: 0 });
    await expect(preflight(atCeiling)).rejects.toThrow('Invalid BMP pixel data range');
    const over = bmp({ dibSize: 40, pixelOffset: 1_048_577, compression: 0, bitsPerPixel: 24, pixelBytes: 0 });
    await expect(preflight(over)).rejects.toThrow('BMP pixel data offset is too large');
  });

  it('accepts a pixel range that ends exactly at the prefix ceiling (100,000,000 x 4 bytes + the 1 MiB offset allowance)', async () => {
    const ceiling = 100_000_000 * 4 + 1_048_576;
    const bytes = bmp({
      dibSize: 40,
      pixelOffset: 1_048_576,
      compression: 0,
      bitsPerPixel: 32,
      width: 10_000,
      height: 10_000,
      pixelBytes: 0,
    });
    await expect(preflight(bytes, false, ceiling)).resolves.toBeInstanceOf(Blob);
    await expect(preflight(bytes, false, ceiling - 1)).rejects.toThrow('Invalid BMP pixel data range');
  });

  it('exactly 100,000,000 pixels is not "too large to open" (it is refused later, for its missing payload)', async () => {
    const atLimit = bmp({
      dibSize: 40,
      pixelOffset: 54,
      compression: 0,
      bitsPerPixel: 32,
      width: 10_000,
      height: 10_000,
      pixelBytes: 0,
    });
    await expect(preflight(atLimit)).rejects.toThrow('Invalid BMP pixel data range');
    const over = bmp({
      dibSize: 40,
      pixelOffset: 54,
      compression: 0,
      bitsPerPixel: 32,
      width: 10_001,
      height: 10_000,
      pixelBytes: 0,
    });
    await expect(preflight(over)).rejects.toThrow('BMP image is too large to open (10001×10000)');
  });
});
