/**
 * WHERE: src/contexts/__tests__/ico-utils.bitfields12-trailing.open-defect.test.ts (new file; pure jsdom,
 * no git, no hooks, no files).
 *
 * OPEN DEFECT, landed as `it.fails` tripwires (flip each to `it` when the defect is fixed). They fail at 77b23dff8 (both tests fail; the same bytes decode correctly at the parent of
 * 1196f2380, which is the second thing the tests demonstrate: they pass there).
 *
 * The defect: a 32-bpp BI_BITFIELDS DIB entry whose mask block is the 12-byte form (three RGB mask DWORDs, no alpha
 * DWORD) and that carries >= 4 bytes after its AND mask. `decodeBmpIcon` cannot tell the 12-byte form from a 16-byte form
 * with a trailing alpha mask, and defaults to the wide reading whenever XOR + AND still fit behind 16 bytes. PEWORK-1069
 * shrank the AND-mask budget (correctly), so that "still fits" test now passes for entries it used to refuse (the commit
 * message says so). The measured consequence, over 8,658 generated 12-byte-block files (w 1..65 and 127..256, 1..3 rows,
 * 0 .. 8 + (old - new) * rows trailing bytes):
 *   - random bottom-left pixel:  248 files the parent decoded exactly are now REFUSED ("Invalid BMP bitfield mask"),
 *                                6,024 files the parent refused are still refused, 744 (0..3 trailing) now open exactly;
 *   - bottom-left pixel 0x00000000 (a transparent icon corner, the common case): the 248 are now decoded one pixel
 *                                SHIFTED with no error, and the 6,024 the parent refused are decoded shifted too.
 * Only BITFIELDS 12-byte entries wider than 8 px with >= 4 trailing bytes are affected; BI_RGB (what sips and Windows
 * write) is not, and sips' 32 x 32 file (256 mask bytes, 128 needed) is BI_RGB.
 *
 * Suggested fix (a policy, so say which): decide the block size from the entry length when it is an exact fit for one
 * reading, i.e. choose 12 when 40 + 12 + palette + payload === byteLength, choose 16 when 40 + 16 + palette + payload
 * === byteLength, and only fall back to the current default when neither is exact.
 */
import { describe, expect, it, vi } from 'vitest';

import { loadIcoFile } from '../ico-utils.ts';

vi.mock('../raster-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../raster-utils.ts')>();
  return { ...actual, imageDataToImage: vi.fn((data: unknown) => Promise.resolve(data)) };
});

type Decoded = { data: Uint8ClampedArray; width: number; height: number };

/** 9 x 1, 32-bpp BI_BITFIELDS, the 12-byte mask block, one AND row (DWORD aligned, all opaque), `trailing` stray bytes. */
function bitfields12Entry(firstPixel: [number, number, number, number], trailing: number) {
  const width = 9;
  const dib = new Uint8Array(new ArrayBuffer(40 + 12 + width * 4 + 4 + trailing));
  const view = new DataView(dib.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, width, true);
  view.setInt32(8, 2, true); // one row of XOR plus one of AND
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  view.setUint32(16, 3, true); // BI_BITFIELDS
  view.setUint32(40, 0x00ff0000, true);
  view.setUint32(44, 0x0000ff00, true);
  view.setUint32(48, 0x000000ff, true);
  for (let x = 0; x < width; x++) {
    const [b, g, r, a] = x === 0 ? firstPixel : [10 + x, 20 + x, 30 + x, 255];
    dib.set([b, g, r, a], 52 + x * 4);
  }
  const ico = new Uint8Array(new ArrayBuffer(22 + dib.length));
  const iv = new DataView(ico.buffer);
  iv.setUint16(2, 1, true);
  iv.setUint16(4, 1, true);
  ico[6] = width;
  ico[7] = 1;
  iv.setUint32(14, dib.length, true);
  iv.setUint32(18, 22, true);
  ico.set(dib, 22);
  return ico;
}

const rgba = (image: Decoded, x: number) => Array.from(image.data.slice(x * 4, x * 4 + 4));

describe('OPEN DEFECT (it.fails): 12-byte BITFIELDS mask block with trailing bytes (PEWORK-1069 review)', () => {
  it.fails(
    'decodes a 12-byte-block entry with 4 trailing bytes and an ordinary first pixel (the parent did)',
    async () => {
      const ico = bitfields12Entry([5, 6, 7, 255], 4);
      const image = (await loadIcoFile(new Blob([ico]))) as unknown as Decoded;
      expect([image.width, image.height]).toEqual([9, 1]);
      // pixel x is stored B, G, R, A; this reading has no alpha mask, so alpha is 255
      expect(rgba(image, 0)).toEqual([7, 6, 5, 255]);
      expect(rgba(image, 1)).toEqual([31, 21, 11, 255]);
      expect(rgba(image, 8)).toEqual([38, 28, 18, 255]);
    }
  );

  it.fails(
    'does not shift the picture by a pixel when the bottom-left pixel is 0x00000000 and 4 bytes trail',
    async () => {
      const ico = bitfields12Entry([0, 0, 0, 0], 4);
      const image = (await loadIcoFile(new Blob([ico]))) as unknown as Decoded;
      expect(rgba(image, 0)).toEqual([0, 0, 0, 255]);
      expect(rgba(image, 1)).toEqual([31, 21, 11, 255]);
      expect(rgba(image, 8)).toEqual([38, 28, 18, 255]);
    }
  );
});
