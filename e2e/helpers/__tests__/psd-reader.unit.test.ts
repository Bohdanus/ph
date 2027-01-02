import { writePsd } from 'ag-psd';
import { describe, expect, it } from 'vitest';
import { psdInkBands } from '../psd-reader';

describe('recovery PSD composite in a Node worker without a canvas', () => {
  it.each([
    [[], [false, false, false]],
    [[0], [true, false, false]],
    [[5], [false, false, true]],
    [
      [0, 5],
      [true, false, true],
    ],
    [[2], [false, true, false]],
  ] as const)('reads ink at rows %j with a conflicting layer raster', (rows, expected) => {
    const width = 3;
    const height = 6;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const y of rows) {
      const offset = (y * width + 1) * 4;
      data.fill(0, offset, offset + 3);
    }
    const bytes = writePsd({
      width,
      height,
      imageData: { width, height, data },
      children: [
        { name: 'Unrelated', imageData: { width, height, data: data.map((_, i) => (i % 4 === 3 ? 255 : 0)) } },
      ],
    });
    expect(psdInkBands(new Uint8Array(bytes))).toEqual(expected);
  });

  it('rejects undecodable bytes instead of reporting an empty document', () => {
    expect(() => psdInkBands(new Uint8Array(64))).toThrow();
  });
});
