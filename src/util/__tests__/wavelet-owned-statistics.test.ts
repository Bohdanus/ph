import { describe, expect, it, vi } from 'vitest';
import { bayesShrinkThreshold, madSigma, swtDenoise } from '../wavelet-denoise.ts';

describe('wavelet statistics scratch', () => {
  it('does not sort or otherwise modify caller-owned MAD inputs', () => {
    const inputs = [[9, 2, 4, -0, NaN], new Float64Array([9, 2, 4, -0, NaN])];
    for (const input of inputs) {
      const before = Array.from(input);
      madSigma(input);
      expect(Array.from(input)).toEqual(before);
    }
    expect(bayesShrinkThreshold([], 2)).toBe(0);
    expect(Number.isNaN(bayesShrinkThreshold([NaN], 2))).toBe(true);
  });

  it('does not allocate channel-slice Float32 arrays during thresholding', () => {
    const Base = globalThis.Float32Array;
    const made: number[] = [];
    vi.stubGlobal('Float32Array', class extends Base {
      constructor(length: number) {
        super(length);
        made.push(length);
      }
    });
    try {
      const data = Base.from({ length: 4 * 3 * 3 }, (_, i) => i % 17);
      swtDenoise({ width: 4, height: 3, channels: 3, data }, { levels: 1, noiseSigma: 2, threshold: 'bayes' });
      expect(made.filter((length) => length === 12)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
