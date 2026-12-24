/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1114 (437937f06), pinning a ranking line the commit kept but the landed tests do not exercise:
 * a directory width or height byte of 0 means 256, so a 0 x 0 entry (256 x 256) outranks a 255 x 256 or 256 x 255 one.
 *
 *
 * Mutants this kills (ids are the review's): IC18 (`|| 256` -> `|| 255` for the width byte) and
 * IC19 (the same for the height byte). With either mutant the two areas tie and the first listed entry wins, so the
 * 255-wide icon below would be opened instead of the 256-wide one.
 *
 * The entries are 1 x 1 DIBs of different colours, so the colour that comes out says which entry was opened; the directory
 * dimensions only drive the ranking, exactly as in the PEWORK-1060 screening.
 */
import { describe, expect, it, vi } from 'vitest';

import { loadIcoFile } from '../ico-utils.ts';

vi.mock('../raster-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../raster-utils.ts')>();
  return { ...actual, imageDataToImage: vi.fn((data: unknown) => Promise.resolve(data)) };
});

type Decoded = { data: Uint8ClampedArray; width: number; height: number };

/** A 1 x 1, 32-bpp BI_RGB DIB whose only pixel has the given colour (stored B, G, R, A), plus a one-row AND mask. */
function dib(red: number, green: number, blue: number): Uint8Array {
  const bytes = new Uint8Array(40 + 4 + 4);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, 1, true);
  view.setInt32(8, 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  bytes.set([blue, green, red, 255], 40);
  return bytes;
}

function ico(entries: Array<{ widthByte: number; heightByte: number; red: number; green: number; blue: number }>) {
  const bodies = entries.map((entry) => dib(entry.red, entry.green, entry.blue));
  const file = new Uint8Array(6 + 16 * entries.length + bodies.reduce((total, body) => total + body.length, 0));
  const view = new DataView(file.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);
  let offset = 6 + 16 * entries.length;
  entries.forEach((entry, index) => {
    const at = 6 + 16 * index;
    file[at] = entry.widthByte;
    file[at + 1] = entry.heightByte;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, 32, true);
    view.setUint32(at + 8, bodies[index]!.length, true);
    view.setUint32(at + 12, offset, true);
    file.set(bodies[index]!, offset);
    offset += bodies[index]!.length;
  });
  return file;
}

const pixel = async (bytes: Uint8Array) =>
  Array.from(((await loadIcoFile(new Blob([bytes as BlobPart]))) as unknown as Decoded).data);

describe('ICO directory: a zero width or height byte means 256 in the ranking', () => {
  const red = { red: 255, green: 0, blue: 0 };
  const blue = { red: 0, green: 0, blue: 255 };

  it('ranks a 0 x 0 entry (256 x 256) above a 255 x 256 one listed first', async () => {
    expect(
      await pixel(
        ico([
          { widthByte: 255, heightByte: 0, ...red },
          { widthByte: 0, heightByte: 0, ...blue },
        ])
      )
    ).toEqual([0, 0, 255, 255]);
  });

  it('ranks a 0 x 0 entry (256 x 256) above a 256 x 255 one listed first', async () => {
    expect(
      await pixel(
        ico([
          { widthByte: 0, heightByte: 255, ...red },
          { widthByte: 0, heightByte: 0, ...blue },
        ])
      )
    ).toEqual([0, 0, 255, 255]);
  });

  it('still lets the first listed entry win a genuine tie (255 x 256 against 255 x 256)', async () => {
    expect(
      await pixel(
        ico([
          { widthByte: 255, heightByte: 0, ...red },
          { widthByte: 255, heightByte: 0, ...blue },
        ])
      )
    ).toEqual([255, 0, 0, 255]);
  });
});
