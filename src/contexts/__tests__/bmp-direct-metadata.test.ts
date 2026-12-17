import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeBmp } from '../bmp-utils.ts';

/** A 1x1 BMP laid out by hand, so each test can lie about one field and leave the rest valid. */
const bmp = ({
  bitsPerPixel = 24,
  compression = 0,
  dibSize = 40,
  masks = [] as number[],
  palette = [] as number[][],
  colorsUsed = 0,
  pixel = [30, 20, 10],
  pixelOffset,
}: {
  bitsPerPixel?: number;
  compression?: number;
  dibSize?: number;
  masks?: number[];
  palette?: number[][];
  colorsUsed?: number;
  pixel?: number[];
  pixelOffset?: number;
} = {}): ArrayBuffer => {
  // Masks sit inside a 52-byte-or-larger header, and right after a smaller one.
  const trailingMasks = dibSize < 52 ? masks.length * 4 : 0;
  const honestOffset = 14 + dibSize + trailingMasks + palette.length * 4;
  const buffer = new ArrayBuffer(honestOffset + 4);
  const view = new DataView(buffer);
  view.setUint16(0, 0x4d42, true);
  view.setUint32(2, buffer.byteLength, true);
  view.setUint32(10, pixelOffset ?? honestOffset, true);
  view.setUint32(14, dibSize, true);
  view.setInt32(18, 1, true);
  view.setInt32(22, 1, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, bitsPerPixel, true);
  view.setUint32(30, compression, true);
  view.setUint32(46, colorsUsed, true);
  masks.forEach((mask, index) => view.setUint32(14 + 40 + index * 4, mask, true));
  palette.forEach((entry, index) => new Uint8Array(buffer, 14 + dibSize + trailingMasks + index * 4, 4).set(entry));
  new Uint8Array(buffer, honestOffset, pixel.length).set(pixel);
  return buffer;
};

const rgbMasks = [0x00ff0000, 0x0000ff00, 0x000000ff];
const twoColours = [
  [1, 2, 3, 0],
  [4, 5, 6, 0],
];

describe('decodeBmp refuses pixel data that starts inside the metadata', () => {
  it.each([0, 2, 14, 53])(
    'BI_RGB with pixelOffset %i reads header bytes as pixels, so it is refused',
    (pixelOffset) => {
      expect(() => decodeBmp(bmp({ pixelOffset }))).toThrow('Invalid BMP pixel data offset');
    }
  );

  it('refuses a pixel offset inside the trailing bitfield masks', () => {
    const spec = { bitsPerPixel: 32, compression: 3, masks: rgbMasks, pixel: [30, 20, 10, 0] };
    expect(() => decodeBmp(bmp({ ...spec, pixelOffset: 62 }))).toThrow('Invalid BMP pixel data offset');
  });

  it('refuses a pixel offset inside the palette', () => {
    const spec = { bitsPerPixel: 8, palette: twoColours, colorsUsed: 2, pixel: [1] };
    expect(() => decodeBmp(bmp({ ...spec, pixelOffset: 58 }))).toThrow('Invalid BMP pixel data offset');
  });

  it('refuses a header that claims to reach past the pixel data', () => {
    expect(() => decodeBmp(bmp({ dibSize: 108, pixelOffset: 54 }))).toThrow('Invalid BMP pixel data offset');
  });
});

describe('decodeBmp refuses malformed bitfield masks', () => {
  const spec = { bitsPerPixel: 32, compression: 3, pixel: [30, 20, 10, 0] };

  afterEach(() => vi.unstubAllGlobals());

  it('refuses a bad mask before the output buffer is allocated', () => {
    let allocations = 0;
    const Original = Uint8ClampedArray;
    vi.stubGlobal(
      'Uint8ClampedArray',
      class extends Original {
        constructor(...args: ConstructorParameters<typeof Original>) {
          super(...args);
          allocations += 1;
        }
      }
    );
    expect(() => decodeBmp(bmp({ ...spec, masks: [0x00ff0000, 0x00ff0000, 0x000000ff] }))).toThrow(
      'Invalid BMP bitfield mask'
    );
    expect(allocations).toBe(0);
    // Control: a valid file does allocate through the same stub, so the count above can be nonzero.
    decodeBmp(bmp({ ...spec, masks: [0x00ff0000, 0x0000ff00, 0x000000ff] }));
    expect(allocations).toBeGreaterThan(0);
  });

  it('refuses overlapping masks', () => {
    expect(() => decodeBmp(bmp({ ...spec, masks: [0x00ff0000, 0x00ff0000, 0x000000ff] }))).toThrow(
      'Invalid BMP bitfield mask'
    );
  });

  it('refuses a mask with a gap in it', () => {
    expect(() => decodeBmp(bmp({ ...spec, masks: [0x00ff0000, 0x0000ff00, 0x00000005] }))).toThrow(
      'Invalid BMP bitfield mask'
    );
  });

  it('refuses a mask wider than a 16-bit pixel', () => {
    expect(() =>
      decodeBmp(bmp({ bitsPerPixel: 16, compression: 3, masks: [0x1f0000, 0x07e0, 0x001f], pixel: [0, 0] }))
    ).toThrow('Invalid BMP bitfield mask');
  });
});

describe('decodeBmp still accepts well-formed layouts', () => {
  it('BI_RGB 24bpp', () => {
    expect(Array.from(decodeBmp(bmp()).data)).toEqual([10, 20, 30, 255]);
  });

  it('32bpp with three masks after a 40-byte header', () => {
    const buffer = bmp({ bitsPerPixel: 32, compression: 3, masks: rgbMasks, pixel: [30, 20, 10, 0] });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([10, 20, 30, 255]);
  });

  it('32bpp with four masks inside a 108-byte header', () => {
    const buffer = bmp({
      bitsPerPixel: 32,
      compression: 3,
      dibSize: 108,
      masks: [...rgbMasks, 0xff000000],
      pixel: [30, 20, 10, 128],
    });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([10, 20, 30, 128]);
  });

  it('16bpp 565 with three masks after a 40-byte header', () => {
    const buffer = bmp({ bitsPerPixel: 16, compression: 3, masks: [0xf800, 0x07e0, 0x001f], pixel: [0x00, 0xf8] });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([255, 0, 0, 255]);
  });

  it('32bpp with the masks inside a 124-byte V5 header', () => {
    const buffer = bmp({ bitsPerPixel: 32, compression: 3, dibSize: 124, masks: rgbMasks, pixel: [30, 20, 10, 0] });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([10, 20, 30, 255]);
  });

  it('an 8bpp file with colorsUsed 0 takes a full 256-entry palette', () => {
    const palette = Array.from({ length: 256 }, (_, index) => (index === 3 ? [1, 2, 3, 0] : [0, 0, 0, 0]));
    const buffer = bmp({ bitsPerPixel: 8, palette, colorsUsed: 0, pixel: [3] });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([3, 2, 1, 255]);
  });

  it('an 8bpp palette that ends exactly where the pixels begin', () => {
    const buffer = bmp({ bitsPerPixel: 8, palette: twoColours, colorsUsed: 2, pixel: [1] });
    expect(Array.from(decodeBmp(buffer).data)).toEqual([6, 5, 4, 255]);
  });
});
