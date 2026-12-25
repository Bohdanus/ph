import { describe, expect, it } from 'vitest';

import { readRasterResolution, withRasterResolution } from '../raster-density.ts';

const text = (value: string) => [...value].map((char) => char.charCodeAt(0));
const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
/** The readers do not check a CRC, so the fixtures leave it zero. */
const chunk = (type: string, data: number[], length = data.length) => [
  ...u32(length),
  ...text(type),
  ...data,
  0,
  0,
  0,
  0,
];
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = chunk('IHDR', [...u32(1), ...u32(1), 8, 6, 0, 0, 0]);
const PIXELS = [...chunk('IDAT', [1, 2, 3]), ...chunk('IEND', [])];
const png = (...before: number[][]) =>
  new Blob([new Uint8Array([...SIGNATURE, ...IHDR, ...before.flat(), ...PIXELS])], { type: 'image/png' });
const phys = (x: number, y: number, unit = 1) => chunk('pHYs', [...u32(x), ...u32(y), unit]);
const SCAN = [0xff, 0xda, 9, 8, 7, 0xff, 0xd9];
const jpeg = (unit: number, x: number, y: number) =>
  new Blob([
    new Uint8Array([
      ...[0xff, 0xd8, 0xff, 0xe0, 0, 16, ...text('JFIF'), 0, 1, 2, unit, x >> 8, x & 255, y >> 8, y & 255, 0, 0],
      ...SCAN,
    ]),
  ]);
const bytes = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())];

describe('the resolution of a PNG or JPEG', () => {
  it.each([
    ['PNG in metres', png(phys(11811, 11811)), 300],
    ['PNG behind another chunk', png(chunk('gAMA', [0, 0, 1, 2]), phys(2835, 2835)), 72],
    ['JPEG per inch', jpeg(1, 240, 240), 240],
    ['JPEG per centimetre', jpeg(2, 100, 100), 254],
  ])('reads a %s', async (_label, file, expected) => {
    expect(await readRasterResolution(file)).toBe(expected);
  });

  it.each([
    ['a PNG without one', png()],
    ['a PNG that gives only the pixel shape', png(phys(1, 1, 0))],
    ['zero', png(phys(0, 0))],
    ['a huge value', png(phys(0xffffffff, 0xffffffff))],
    ['different axes', png(phys(11811, 5906))],
    ['a pHYs of the wrong length', png(chunk('pHYs', [1, 2, 3]))],
    ['a chunk longer than the file', png(chunk('tEXt', [], 0xfffffff0), phys(11811, 11811))],
    ['a pHYs behind too many chunks', png(...Array.from({ length: 70 }, () => chunk('tEXt', [])), phys(11811, 11811))],
    ['a pHYs after the pixels', new Blob([png(), new Uint8Array(phys(11811, 11811))])],
    ['a JPEG that gives only the pixel shape', jpeg(0, 1, 1)],
    ['a JPEG with zero', jpeg(1, 0, 0)],
    ['a JPEG without JFIF', new Blob([new Uint8Array([0xff, 0xd8, ...SCAN])])],
    ['a file cut short', new Blob([new Uint8Array(SIGNATURE)])],
    ['an empty file', new Blob([])],
  ])('is unknown for %s', async (_label, file) => {
    expect(await readRasterResolution(file)).toBeNull();
  });

  it.each([
    ['PNG', png()],
    ['PNG that had one', png(phys(2835, 2835))],
    ['JFIF', jpeg(0, 1, 1)],
    ['JPEG without JFIF', new Blob([new Uint8Array([0xff, 0xd8, ...SCAN])], { type: 'image/jpeg' })],
  ])('is written once into a %s, with the image data untouched', async (_label, file) => {
    const written = await withRasterResolution(file, 300);
    expect(written.type).toBe(file.type);
    expect(await readRasterResolution(written)).toBe(300);
    const tail = file.type === 'image/png' ? PIXELS : SCAN;
    expect((await bytes(written)).slice(-tail.length)).toEqual(tail);
    expect(await bytes(await withRasterResolution(written, 300))).toEqual(await bytes(written));
  });

  it('writes the chunk a PNG reader accepts', async () => {
    const written = await bytes(await withRasterResolution(png(), 72));
    // The well-known pHYs of a 72 ppi PNG, CRC included.
    expect(written.slice(33, 54)).toEqual([
      ...[...u32(9), ...text('pHYs'), 0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1],
      ...[0x00, 0x9a, 0x9c, 0x18],
    ]);
  });

  it('leaves a file alone without a resolution, or of another format', async () => {
    const file = png();
    expect(await withRasterResolution(file, null)).toBe(file);
    const other = new Blob(['RIFF____WEBPVP8 ____']);
    expect(await withRasterResolution(other, 300)).toBe(other);
  });
});
