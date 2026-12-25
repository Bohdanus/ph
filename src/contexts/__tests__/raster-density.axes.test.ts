// Goes to: src/contexts/__tests__/raster-density.axes.open-defect.test.ts
// Registration: none (src/ test, not scripts/__tests__).
//
// OPEN DEFECT, pinned with it.fails: it passes while the defect exists and starts failing the day it is fixed;
// then turn it into a plain it.
//
// A PNG whose two pHYs axes are one unit (a pixel per metre) apart is meant to read as that resolution: the
// tolerance that says so is 0.03 ppi. But a value within half a unit of a whole ppi is shown as the whole ppi, and
// when only one of the two axes is that close the gap grows to up to 0.038 ppi, over the tolerance. The file then
// reads as having no resolution. 72 ppi (2835 against 2836 per metre) is one of the affected values.
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { readRasterResolution } from '../raster-density.ts';

const METRE = 0.0254;
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
function crc32(bytes: readonly number[]): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const chunk = (type: string, data: readonly number[]) => {
  const body = [...ascii(type), ...data];
  return [...u32(data.length), ...body, ...u32(crc32(body))];
};
const png = (x: number, y: number) =>
  new Blob(
    [
      new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...chunk('IHDR', [...u32(1), ...u32(1), 8, 6, 0, 0, 0]),
        ...chunk('pHYs', [...u32(x), ...u32(y), 1]),
        ...chunk('IDAT', [...deflateSync(Buffer.from([0, 200, 100, 50, 255]))]),
        ...chunk('IEND', []),
      ]),
    ],
    { type: 'image/png' }
  );

describe('PNG axes one unit apart', () => {
  it.fails('read as the resolution they describe for every whole ppi from 1 to 2400', async () => {
    const unread: number[] = [];
    for (let ppi = 1; ppi <= 2400; ppi += 1) {
      const perMetre = Math.round(ppi / METRE);
      for (const [x, y] of [
        [perMetre, perMetre + 1],
        [perMetre + 1, perMetre],
      ] as const) {
        const read = await readRasterResolution(png(x, y));
        if (read === null || Math.abs(read - ppi) > 0.05) unread.push(ppi);
      }
    }
    expect([...new Set(unread)]).toEqual([]);
  });

  it('reads the common 300 ppi file written one unit apart', async () => {
    expect(await readRasterResolution(png(11811, 11812))).toBeCloseTo(300, 1);
    expect(await readRasterResolution(png(11812, 11811))).toBeCloseTo(300, 1);
  });
});
