// Goes to: src/contexts/__tests__/raster-density.property.test.ts
// Registration: none (src/ test, not scripts/__tests__).
//
// Round trips of the resolution through PNG pHYs and JPEG JFIF, against an independent encoder that builds the
// expected bytes field by field (its own CRC-32, its own chunk layout) and never calls the code under test.
// Values are fixed and seeded, nothing depends on the clock or the machine.
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { MAX_PPI, toDocumentResolution } from '../document-resolution.ts';
import { readRasterResolution, withRasterResolution } from '../raster-density.ts';

const METRE = 0.0254;
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const u16 = (value: number) => [value >>> 8, value & 255];

/** CRC-32 of PNG (polynomial 0xEDB88320), bit by bit. */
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
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = chunk('IHDR', [...u32(1), ...u32(1), 8, 6, 0, 0, 0]);
/** A real 1x1 RGBA image: one filter byte and one pixel, deflated. */
const IDAT = chunk('IDAT', [...deflateSync(Buffer.from([0, 200, 100, 50, 255]))]);
const IEND = chunk('IEND', []);
const physChunk = (x: number, y: number, unit = 1) => chunk('pHYs', [...u32(x), ...u32(y), unit]);
const pngBytes = (...before: number[][]) => [...SIGNATURE, ...IHDR, ...before.flat(), ...IDAT, ...IEND];
const pngBlob = (...before: number[][]) => new Blob([new Uint8Array(pngBytes(...before))], { type: 'image/png' });

const SCAN = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0xff, 0xd9];
const jfifBytes = (unit: number, x: number, y: number, version = [1, 1]) => [
  ...[0xff, 0xd8, 0xff, 0xe0, 0, 16, ...ascii('JFIF'), 0, ...version, unit, ...u16(x), ...u16(y), 0, 0],
];
const jpegBlob = (unit: number, x: number, y: number) =>
  new Blob([new Uint8Array([...jfifBytes(unit, x, y), ...SCAN])], { type: 'image/jpeg' });

const bytesOf = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())];

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The values a document can hold: the named ones, then 150 seeded ones spread evenly on a log scale. */
const VALUES = (() => {
  const named = [1, 1.5, 71.9, 72, 72.5, 96, 118.11, 150, 299.5, 300, 600, 2400, 11811 * METRE, 32766.5, MAX_PPI];
  const next = mulberry32(20261225);
  const seeded = Array.from({ length: 150 }, () => Math.exp(next() * Math.log(MAX_PPI)));
  return [...named, ...seeded].map((value) => toDocumentResolution(value)!).filter((value) => value !== null);
})();
const NOT_RESOLUTIONS = [
  0,
  0.99,
  -1,
  -300,
  NaN,
  Infinity,
  -Infinity,
  32767.5,
  32768,
  1e9,
  Number.MAX_VALUE,
  '300',
  null,
];

describe('PNG pHYs', () => {
  it('writes the chunk an independent encoder writes for every resolution, and leaves the other bytes alone', async () => {
    for (const value of VALUES) {
      const perMetre = Math.round(value / METRE);
      const written = await bytesOf(await withRasterResolution(pngBlob(), value));
      expect(written, `${value} ppi`).toEqual(pngBytes(physChunk(perMetre, perMetre)));
    }
  });

  it('reads every whole resolution back as itself, not as the 72.009 that 2835 per metre is', async () => {
    for (let ppi = 1; ppi <= MAX_PPI; ppi += 13) {
      const read = await readRasterResolution(await withRasterResolution(pngBlob(), ppi));
      expect(read, `${ppi} ppi`).toBe(ppi);
    }
    // Includes the ends and the three that matter on screen.
    for (const ppi of [1, 72, 96, 150, 300, 600, 2400, MAX_PPI]) {
      expect(await readRasterResolution(await withRasterResolution(pngBlob(), ppi))).toBe(ppi);
    }
    expect(Math.round(72 / METRE)).toBe(2835);
    expect(await readRasterResolution(pngBlob(physChunk(2835, 2835)))).toBe(72);
    expect(await readRasterResolution(pngBlob(physChunk(3780, 3780)))).toBe(96);
    expect(await readRasterResolution(pngBlob(physChunk(11811, 11811)))).toBe(300);
    // The smallest the snap reaches: 39 per metre is 1 ppi, 38 is below the limit.
    expect(await readRasterResolution(pngBlob(physChunk(39, 39)))).toBe(1);
  });

  it('reads a value that is not whole to within half a pixel per metre, and keeps it there on every later save', async () => {
    for (const value of VALUES) {
      const first = await withRasterResolution(pngBlob(), value);
      const read = (await readRasterResolution(first))!;
      expect(Math.abs(read - value), `${value} ppi`).toBeLessThanOrEqual(METRE / 2 + 1 / 65536);
      const again = await withRasterResolution(first, read);
      expect(await bytesOf(again)).toEqual(await bytesOf(first));
      expect(await readRasterResolution(again)).toBe(read);
    }
  });

  it('puts exactly one pHYs in front of the pixels, replacing the one the encoder wrote', async () => {
    const encoderWrote = pngBlob(chunk('gAMA', [0, 1, 134, 160]), physChunk(1, 1, 0));
    const written = await bytesOf(await withRasterResolution(encoderWrote, 300));
    const types: string[] = [];
    for (let offset = 8; offset < written.length;) {
      const length =
        (written[offset]! << 24) | (written[offset + 1]! << 16) | (written[offset + 2]! << 8) | written[offset + 3]!;
      types.push(String.fromCharCode(...written.slice(offset + 4, offset + 8)));
      offset += 12 + length;
    }
    expect(types).toEqual(['IHDR', 'gAMA', 'pHYs', 'IDAT', 'IEND']);
  });

  it.each(NOT_RESOLUTIONS)('writes nothing for %s', async (value) => {
    const file = pngBlob();
    expect(await withRasterResolution(file, value as number)).toBe(file);
  });

  it.each([
    ['unit 0, the shape of a pixel', physChunk(11811, 11811, 0)],
    ['unit 2', physChunk(11811, 11811, 2)],
    ['zero per metre', physChunk(0, 0)],
    ['less than one ppi per metre', physChunk(38, 38)],
    ['more than a PSD holds', physChunk(1_300_000, 1_300_000)],
    ['every bit set', physChunk(0xffffffff, 0xffffffff)],
    ['axes 2 per metre apart', physChunk(11811, 11813)],
    ['axes 25 per metre apart', physChunk(11811, 11836)],
  ])('is unknown for %s', async (_label, phys) => {
    expect(await readRasterResolution(pngBlob(phys))).toBeNull();
  });

  it('reads no resolution from a pHYs that is not nine bytes, or one that comes after the pixels', async () => {
    const tenBytes = chunk('pHYs', [...u32(11811), ...u32(11811), 1, 0]);
    expect(await readRasterResolution(pngBlob(tenBytes))).toBeNull();
    const afterPixels = new Blob([
      new Uint8Array([...SIGNATURE, ...IHDR, ...IDAT, ...physChunk(11811, 11811), ...IEND]),
    ]);
    expect(await readRasterResolution(afterPixels)).toBeNull();
  });

  it('finds a pHYs behind up to 63 other chunks, and gives up on one behind more', async () => {
    const filler = (count: number) =>
      Array.from({ length: count }, (_, index) => chunk('tEXt', [...ascii(`k${index}`), 0, 65]));
    expect(await readRasterResolution(pngBlob(...filler(63), physChunk(11811, 11811)))).toBe(300);
    expect(await readRasterResolution(pngBlob(...filler(64), physChunk(11811, 11811)))).toBeNull();
    const written = await bytesOf(await withRasterResolution(pngBlob(...filler(5), physChunk(1, 1, 0)), 150));
    expect(written).toEqual(pngBytes(...filler(5), physChunk(5906, 5906)));
  });

  it('takes axes one pixel per metre apart as one resolution, the horizontal one', async () => {
    expect(await readRasterResolution(pngBlob(physChunk(11811, 11812)))).toBe(300);
    // 11812 per metre is 300.0248, which is not whole, so it is kept as it is.
    expect(await readRasterResolution(pngBlob(physChunk(11812, 11811)))).toBeCloseTo(300.0248, 3);
  });
});

describe('JPEG JFIF density', () => {
  it('writes the header an independent encoder writes, whole pixels per inch, for every resolution', async () => {
    for (const value of VALUES) {
      const whole = Math.round(value);
      const written = await bytesOf(await withRasterResolution(jpegBlob(0, 1, 1), value));
      expect(written, `${value} ppi`).toEqual([...jfifBytes(1, whole, whole), ...SCAN]);
    }
  });

  it('reads every whole resolution back as itself and a half as the next whole one', async () => {
    for (let ppi = 1; ppi <= MAX_PPI; ppi += 13) {
      expect(await readRasterResolution(await withRasterResolution(jpegBlob(0, 1, 1), ppi))).toBe(ppi);
    }
    expect(await readRasterResolution(await withRasterResolution(jpegBlob(0, 1, 1), 299.5))).toBe(300);
    expect(await readRasterResolution(await withRasterResolution(jpegBlob(0, 1, 1), 72.4))).toBe(72);
  });

  it('keeps the version and the pixels of a JFIF header that is already there', async () => {
    const file = new Blob([new Uint8Array([...jfifBytes(2, 10, 10, [1, 2]), ...SCAN])], { type: 'image/jpeg' });
    expect(await bytesOf(await withRasterResolution(file, 300))).toEqual([...jfifBytes(1, 300, 300, [1, 2]), ...SCAN]);
  });

  it('puts a header in front of a JPEG that has none, after SOI and before everything else', async () => {
    const exif = [0xff, 0xe1, 0, 8, ...ascii('Exif'), 0, 0];
    const file = new Blob([new Uint8Array([0xff, 0xd8, ...exif, ...SCAN])], { type: 'image/jpeg' });
    expect(await bytesOf(await withRasterResolution(file, 150))).toEqual([...jfifBytes(1, 150, 150), ...exif, ...SCAN]);
  });

  it.each([
    ['inches', 1, 1, 240, 240, 240],
    ['centimetres', 2, 1, 118, 118, 118 * 2.54],
    ['centimetres, 100', 2, 1, 100, 100, 254],
  ])('reads %s', async (_label, unit, _scale, x, y, expected) => {
    expect(await readRasterResolution(jpegBlob(unit, x, y))).toBeCloseTo(expected, 4);
  });

  it.each([
    ['unit 0, the shape of a pixel', jpegBlob(0, 300, 300)],
    ['unit 3', jpegBlob(3, 300, 300)],
    ['zero density', jpegBlob(1, 0, 0)],
    ['one axis zero', jpegBlob(1, 300, 0)],
    ['axes one apart', jpegBlob(1, 300, 301)],
    ['centimetres that are more than a PSD holds', jpegBlob(2, 65535, 65535)],
  ])('is unknown for %s', async (_label, file) => {
    expect(await readRasterResolution(file)).toBeNull();
  });

  it.each(NOT_RESOLUTIONS)('writes nothing for %s', async (value) => {
    const file = jpegBlob(0, 1, 1);
    expect(await withRasterResolution(file, value as number)).toBe(file);
  });
});
