import { describe, expect, it } from 'vitest';

import { decodeBmp } from '../bmp-utils.ts';

// PEWORK-2319: each mask's shift and range are read once. The decoded bytes stay what the per-pixel formula gave,
// for every unbroken run of bits.
const channel = (value: number, mask: number) => {
  if (!mask) return 0;
  let shift = 0;
  while (((mask >>> shift) & 1) === 0 && shift < 32) shift++;
  return Math.round((((value & mask) >>> shift) * 255) / (mask >>> shift));
};

const bitfields = (bitsPerPixel: 16 | 32, masks: number[], pixels: number[]) => {
  const dibSize = 56;
  const offset = 14 + dibSize;
  const stride = Math.ceil((pixels.length * bitsPerPixel) / 32) * 4;
  const buffer = new ArrayBuffer(offset + stride);
  const view = new DataView(buffer);
  view.setUint16(0, 0x4d42, true);
  view.setUint32(10, offset, true);
  view.setUint32(14, dibSize, true);
  view.setInt32(18, pixels.length, true);
  view.setInt32(22, 1, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, bitsPerPixel, true);
  view.setUint32(30, 3, true);
  masks.forEach((mask, i) => view.setUint32(54 + i * 4, mask, true));
  pixels.forEach((value, i) => {
    if (bitsPerPixel === 16) view.setUint16(offset + i * 2, value, true);
    else view.setUint32(offset + i * 4, value, true);
  });
  return buffer;
};

const VALUES = [0, 0xffffffff, 0x80000000, 0x7fffffff, 0x12345678, 0xfedcba98, 0x000f000f, 0xa5a5a5a5];

const expected = (pixels: number[], [r, g, b, a = 0]: number[]) =>
  Uint8ClampedArray.from(pixels.flatMap((v) => [channel(v, r), channel(v, g), channel(v, b), a ? channel(v, a) : 255]));

describe('decodeBmp bitfield channels', () => {
  it('matches the formula for every unbroken 32-bit mask in the red and the alpha place', () => {
    for (let low = 0; low < 32; low++) {
      for (let high = low; high < 32; high++) {
        const mask = (high - low === 31 ? 0xffffffff : ((1 << (high - low + 1)) - 1) << low) >>> 0;
        for (const masks of [
          [mask, 0, 0, 0],
          [0, 0, 0, mask],
        ]) {
          expect(decodeBmp(bitfields(32, masks, VALUES)).data, `${low}..${high}`).toEqual(expected(VALUES, masks));
        }
      }
    }
  });

  it.each([
    [16, [0xf800, 0x07e0, 0x001f, 0]],
    [16, [0x0f00, 0x00f0, 0x000f, 0xf000]],
    [32, [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000]],
    [32, [0x3ff00000, 0x000ffc00, 0x000003ff, 0xc0000000]],
  ] as const)('decodes %i-bit pixels with masks %j', (bits, masks) => {
    const pixels = VALUES.map((v) => (bits === 16 ? v & 0xffff : v));
    // An alpha mask is read from 32-bit pixels only; a 16-bit image stays opaque.
    const read = bits === 16 ? [...masks.slice(0, 3), 0] : [...masks];
    expect(decodeBmp(bitfields(bits, [...masks], pixels)).data).toEqual(expected(pixels, read));
  });
});
