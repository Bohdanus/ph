import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { demosaicBayer, type CfaPattern } from '../bayer-demosaic.ts';

describe('Bayer green row storage', () => {
  it('preserves predecessor RGB bytes through all halo and row-wrap positions', () => {
    const hash = createHash('sha256');
    const patterns: CfaPattern[] = ['RGGB', 'BGGR', 'GRBG', 'GBRG'];
    for (const pattern of patterns) {
      for (let width = 2; width < 12; width++) {
        for (let height = 2; height < 10; height++) {
          const data = Float32Array.from({ length: width * height }, (_, i) => ((i * 37 + width * 11 + height * 7) % 101) / 47);
          const before = data.slice();
          const result = demosaicBayer({ width, height, data }, pattern);
          expect(data).toEqual(before);
          hash.update(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
        }
      }
    }
    expect(hash.digest('hex')).toBe('de509b32ebb52b9458edcb5f22605691b03c856d13d3439f56a307af5d021003');
  });

  it('allocates exactly three padded green rows for a non-tiny image', () => {
    const Base = globalThis.Float32Array;
    const sizes: number[] = [];
    vi.stubGlobal('Float32Array', class extends Base {
      constructor(length: number) {
        super(length);
        sizes.push(length);
      }
    });
    try {
      const data = new Base(20 * 16);
      demosaicBayer({ width: 20, height: 16, data }, 'RGGB');
      expect(sizes).toEqual([28 * 24, 3 * 28, 20 * 16 * 3]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
