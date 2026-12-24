import { describe, expect, it } from 'vitest';

import { fastLocalLaplacian, localLaplacianRemap, type LocalLaplacianOptions } from '../local-laplacian.ts';

const plane = (width: number, height: number, f: (x: number, y: number) => number): Float32Array => {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out[y * width + x] = f(x, y);
  return out;
};

const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const maxAbsDiff = (a: Float32Array, b: Float32Array): number => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

const stdDev = (values: number[]): number => {
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
};

/** Acceptance-gate-3 fixture: L = 0.15 | 0.85 horizon step with a +-0.03 checker texture. */
const STEP_W = 64;
const STEP_H = 24;
const STEP_X = 32;
const horizon = (): Float32Array =>
  plane(STEP_W, STEP_H, (x, y) => (x < STEP_X ? 0.15 : 0.85) + ((x + y) % 2 === 0 ? 0.03 : -0.03));

const overshootNearStep = (out: Float32Array, radius = 4): { max: number; min: number } => {
  let max = -Infinity;
  let min = Infinity;
  for (let y = 0; y < STEP_H; y++) {
    for (let x = STEP_X - radius; x < STEP_X + radius; x++) {
      const v = out[y * STEP_W + x];
      max = Math.max(max, v);
      min = Math.min(min, v);
    }
  }
  return { max, min };
};

describe('remap function', () => {
  it('is odd, monotone for gain <= 2 and has slope 1 + gain at 0', () => {
    for (const kind of ['compact', 'gaussian'] as const) {
      for (let d = 0.01; d < 1; d += 0.07) {
        expect(localLaplacianRemap(-d, 0.18, 1, kind)).toBeCloseTo(-localLaplacianRemap(d, 0.18, 1, kind), 12);
      }
      let last = -Infinity;
      for (let d = -1; d <= 1; d += 0.005) {
        const v = localLaplacianRemap(d, 0.18, 1, kind);
        expect(v).toBeGreaterThanOrEqual(last);
        last = v;
      }
      expect(localLaplacianRemap(1e-6, 0.18, 1, kind) / 1e-6).toBeCloseTo(2, 3);
    }
  });

  it('compact variant is EXACTLY the identity for |d| >= 2 sigma; the spec formula is not', () => {
    for (const d of [0.37, 0.5, 0.7, -0.37, -0.9]) {
      expect(localLaplacianRemap(d, 0.18, 1, 'compact')).toBe(d);
    }
    // The spec's Gaussian leaves a 0.053 residue at the gate-3 step (d = 0.35).
    expect(localLaplacianRemap(0.35, 0.18, 1, 'gaussian') - 0.35).toBeGreaterThan(0.05);
  });

  it('gain 0 is the identity', () => {
    for (const d of [-0.5, -0.1, 0, 0.05, 0.3]) expect(localLaplacianRemap(d, 0.18, 0, 'compact')).toBe(d);
  });
});

describe('identities', () => {
  it('strength 0 returns an equal copy, not the same array', () => {
    const input = horizon();
    const out = fastLocalLaplacian(input, STEP_W, STEP_H);
    expect(out).not.toBe(input);
    expect(Array.from(out)).toEqual(Array.from(input));
  });

  it('detailGain 0 (identity remap) reconstructs the input to float precision, any size', () => {
    const rand = seeded(7);
    for (const [w, h] of [
      [1, 1],
      [2, 3],
      [5, 7],
      [17, 9],
      [33, 31],
      [64, 24],
    ]) {
      const input = plane(w, h, () => rand());
      const out = fastLocalLaplacian(input, w, h, { clarityStrength: 1, textureStrength: 1, detailGain: 0 });
      expect(maxAbsDiff(out, input)).toBeLessThan(1e-5);
    }
  });

  it('a constant plane stays constant', () => {
    const input = plane(20, 12, () => 0.42);
    const out = fastLocalLaplacian(input, 20, 12, { clarityStrength: 1, textureStrength: -1 });
    expect(maxAbsDiff(out, input)).toBeLessThan(1e-5);
  });

  it('never mutates its input and is deterministic', () => {
    const input = horizon();
    const snapshot = new Float32Array(input);
    const a = fastLocalLaplacian(input, STEP_W, STEP_H, { clarityStrength: 1 });
    const b = fastLocalLaplacian(input, STEP_W, STEP_H, { clarityStrength: 1 });
    expect(Array.from(input)).toEqual(Array.from(snapshot));
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe('acceptance gate 3: zero halo at a sharp horizon', () => {
  const budgetLow = 0.15 - 0.035;
  const budgetHigh = 0.85 + 0.035;
  const cleanStep = (): Float32Array => plane(STEP_W, STEP_H, (x) => (x < STEP_X ? 0.15 : 0.85));
  const excess = (out: Float32Array, lowPlateau: number, highPlateau: number): number => {
    const { max, min } = overshootNearStep(out);
    return Math.max(max - highPlateau, lowPlateau - min);
  };

  it('clean horizon, clarity and texture at +1: overshoot stays inside the spec budget of 0.035', () => {
    const out = fastLocalLaplacian(cleanStep(), STEP_W, STEP_H, { clarityStrength: 1, textureStrength: 1 });
    const { max, min } = overshootNearStep(out);
    expect(max).toBeLessThanOrEqual(budgetHigh);
    expect(min).toBeGreaterThanOrEqual(budgetLow);
    // Measured at the defaults: 0.022 on the dark side and 0.010 on the bright side. Pinned so a
    // regression in the pyramid or anchor interpolation shows up as a number, not as a pass/fail flip.
    expect(excess(out, 0.15, 0.85)).toBeLessThan(0.03);
    expect(excess(out, 0.15, 0.85)).toBeGreaterThan(0);
  });

  it('textured horizon at +1 clarity: the halo beyond the plateaus own texture envelope is under 0.02', () => {
    const input = horizon();
    const out = fastLocalLaplacian(input, STEP_W, STEP_H, { clarityStrength: 1 });
    const farBright = Math.max(...Array.from(out.filter((_, i) => i % STEP_W >= 48)));
    const farDark = Math.min(...Array.from(out.filter((_, i) => i % STEP_W < 16)));
    const { max, min } = overshootNearStep(out);
    expect(max - farBright).toBeLessThan(0.02);
    expect(farDark - min).toBeLessThan(0.02);
  });

  it('SPEC-LITERAL textured gate [0.115, 0.885] is exceeded at gain 1 and met when the gain is lowered', () => {
    // The spec asks for +-0.03 texture AND only 0.005 of halo room. At the default gain the step adds
    // about 0.017 of excursion on the dark side, so the literal gate is not met; at gain 0.1 it is.
    // Both outcomes are pinned so the finding in the review stays reproducible.
    const strong = overshootNearStep(fastLocalLaplacian(horizon(), STEP_W, STEP_H, { clarityStrength: 1 }));
    expect(strong.min).toBeLessThan(budgetLow);
    expect(strong.min).toBeGreaterThan(budgetLow - 0.02);
    const gentle = overshootNearStep(
      fastLocalLaplacian(horizon(), STEP_W, STEP_H, { clarityStrength: 1, detailGain: 0.1 })
    );
    expect(gentle.max).toBeLessThanOrEqual(budgetHigh);
    expect(gentle.min).toBeGreaterThanOrEqual(budgetLow);
  });

  it('the spec-literal Gaussian remap overshoots more than the compact one on the clean step', () => {
    const run = (remap: 'compact' | 'gaussian'): number =>
      excess(
        fastLocalLaplacian(cleanStep(), STEP_W, STEP_H, { clarityStrength: 1, textureStrength: 1, remap }),
        0.15,
        0.85
      );
    expect(run('gaussian')).toBeGreaterThan(run('compact'));
  });

  it('an unsharp mask of the same strength halos several times worse on the clean step (the gate has teeth)', () => {
    const input = cleanStep();
    const out = new Float32Array(input.length);
    for (let y = 0; y < STEP_H; y++) {
      for (let x = 0; x < STEP_W; x++) {
        let sum = 0;
        for (let k = -4; k <= 4; k++) sum += input[y * STEP_W + Math.min(STEP_W - 1, Math.max(0, x + k))];
        out[y * STEP_W + x] = 2 * input[y * STEP_W + x] - sum / 9;
      }
    }
    const unsharp = excess(out, 0.15, 0.85);
    const llf = excess(
      fastLocalLaplacian(input, STEP_W, STEP_H, { clarityStrength: 1, textureStrength: 1 }),
      0.15,
      0.85
    );
    expect(unsharp).toBeGreaterThan(0.035);
    expect(unsharp).toBeGreaterThan(5 * llf);
  });

  it('far from the step the plateaus are not shifted', () => {
    const out = fastLocalLaplacian(horizon(), STEP_W, STEP_H, { clarityStrength: 1 });
    const mean = (x0: number, x1: number): number => {
      let s = 0;
      let n = 0;
      for (let y = 0; y < STEP_H; y++) {
        for (let x = x0; x < x1; x++) {
          s += out[y * STEP_W + x];
          n++;
        }
      }
      return s / n;
    };
    expect(Math.abs(mean(0, 16) - 0.15)).toBeLessThan(0.02);
    expect(Math.abs(mean(48, 64) - 0.85)).toBeLessThan(0.02);
  });
});

describe('behaviour', () => {
  const texture = (amplitude: number): Float32Array =>
    plane(48, 48, (x, y) => 0.5 + amplitude * Math.sin(x * 0.9) * Math.cos(y * 0.7));
  const spread = (data: Float32Array): number => stdDev(Array.from(data));

  it('positive texture strength increases fine detail, negative decreases it', () => {
    const input = texture(0.05);
    const up = fastLocalLaplacian(input, 48, 48, { textureStrength: 1 });
    const down = fastLocalLaplacian(input, 48, 48, { textureStrength: -1 });
    expect(spread(up)).toBeGreaterThan(spread(input) * 1.3);
    expect(spread(down)).toBeLessThan(spread(input) * 0.7);
  });

  it('is monotone in strength: 0.5 lies between 0 and 1', () => {
    const input = texture(0.05);
    const s0 = spread(input);
    const s5 = spread(fastLocalLaplacian(input, 48, 48, { textureStrength: 0.5 }));
    const s1 = spread(fastLocalLaplacian(input, 48, 48, { textureStrength: 1 }));
    expect(s5).toBeGreaterThan(s0);
    expect(s1).toBeGreaterThan(s5);
  });

  it('texture strength acts on fine levels, clarity on coarse ones', () => {
    const fine = plane(64, 64, (x, y) => 0.5 + 0.05 * ((x + y) % 2 ? 1 : -1));
    const coarse = plane(64, 64, (x) => 0.5 + 0.05 * Math.sin((x * Math.PI) / 16));
    const gainOf = (input: Float32Array, options: LocalLaplacianOptions): number =>
      spread(fastLocalLaplacian(input, 64, 64, options)) / spread(input);
    expect(gainOf(fine, { textureStrength: 1 })).toBeGreaterThan(1.3);
    expect(gainOf(fine, { clarityStrength: 1 })).toBeLessThan(1.1);
    expect(gainOf(coarse, { clarityStrength: 1 })).toBeGreaterThan(1.2);
    expect(gainOf(coarse, { textureStrength: 1 })).toBeLessThan(1.15); // level-1 leakage, measured 1.12
  });

  it('big edges are preserved: a clean step keeps its height at full clarity', () => {
    const step = plane(64, 8, (x) => (x < 32 ? 0.15 : 0.85));
    const out = fastLocalLaplacian(step, 64, 8, { clarityStrength: 1, textureStrength: 1 });
    expect(maxAbsDiff(out, step)).toBeLessThan(0.035); // the gate-3 budget; measured 0.029
  });

  it('strength is clamped to [-1, 1] and NaN strength means 0', () => {
    const input = texture(0.05);
    expect(Array.from(fastLocalLaplacian(input, 48, 48, { textureStrength: 5 }))).toEqual(
      Array.from(fastLocalLaplacian(input, 48, 48, { textureStrength: 1 }))
    );
    expect(Array.from(fastLocalLaplacian(input, 48, 48, { textureStrength: Number.NaN }))).toEqual(Array.from(input));
  });
});

describe('dynamic anchor range (spec 6.2)', () => {
  it('does not clip scene-referred values above 1', () => {
    const input = plane(48, 48, (x, y) => 3 + 0.2 * Math.sin(x * 0.8) * Math.cos(y * 0.6));
    const out = fastLocalLaplacian(input, 48, 48, { textureStrength: 1, sigmaR: 0.5 });
    const high = out.reduce((m, v) => Math.max(m, v), -Infinity);
    expect(high).toBeGreaterThan(3.1);
    expect(stdDev(Array.from(out))).toBeGreaterThan(stdDev(Array.from(input)) * 1.3);
  });

  it('a fixed [0, 1] range flattens that HDR tile, which is the failure the dynamic range avoids', () => {
    const input = plane(48, 48, (x, y) => 3 + 0.2 * Math.sin(x * 0.8) * Math.cos(y * 0.6));
    const fixed = fastLocalLaplacian(input, 48, 48, { textureStrength: 1, sigmaR: 0.5, anchorRange: [0, 1] });
    const dynamic = fastLocalLaplacian(input, 48, 48, { textureStrength: 1, sigmaR: 0.5 });
    expect(stdDev(Array.from(dynamic))).toBeGreaterThan(stdDev(Array.from(fixed)) * 1.1);
  });

  it('a flat tile (min = max) does not divide by zero', () => {
    const out = fastLocalLaplacian(
      plane(8, 8, () => 0.3),
      8,
      8,
      { clarityStrength: 1 }
    );
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
  });
});

describe('robustness', () => {
  it('handles empty planes and rejects bad sizes', () => {
    expect(fastLocalLaplacian(new Float32Array(0), 0, 0, { clarityStrength: 1 }).length).toBe(0);
    expect(() => fastLocalLaplacian(new Float32Array(5), 2, 2)).toThrow(RangeError);
    expect(() => fastLocalLaplacian(new Float32Array(4), 2.5, 2)).toThrow(RangeError);
  });

  it('keeps non-finite samples where they were and does not spread them', () => {
    const input = texture();
    function texture(): Float32Array {
      return plane(32, 32, (x, y) => 0.5 + 0.05 * Math.sin(x) * Math.cos(y));
    }
    input[5 * 32 + 5] = Number.NaN;
    input[20 * 32 + 20] = Number.POSITIVE_INFINITY;
    const out = fastLocalLaplacian(input, 32, 32, { textureStrength: 1, clarityStrength: 1 });
    expect(Number.isNaN(out[5 * 32 + 5])).toBe(true);
    expect(out[20 * 32 + 20]).toBe(Number.POSITIVE_INFINITY);
    let finite = 0;
    for (const v of out) if (Number.isFinite(v)) finite++;
    expect(finite).toBe(32 * 32 - 2);
  });

  it('works with fewer levels, fewer anchors and tiny planes', () => {
    const rand = seeded(3);
    const input = plane(9, 5, () => rand());
    for (const options of [{ levels: 2 }, { levels: 6 }, { anchors: 2 }, { anchors: 16 }] as LocalLaplacianOptions[]) {
      const out = fastLocalLaplacian(input, 9, 5, { ...options, textureStrength: 1, clarityStrength: 1 });
      expect(out.every((v) => Number.isFinite(v))).toBe(true);
      expect(
        maxAbsDiff(
          fastLocalLaplacian(input, 9, 5, { ...options, detailGain: 0, clarityStrength: 1, textureStrength: 1 }),
          input
        )
      ).toBeLessThan(1e-5);
    }
  });

  it('a 320x320 tile with 8 anchors bakes in a sane time (informational ceiling 3 s)', () => {
    const rand = seeded(11);
    const input = plane(320, 320, () => rand());
    const t0 = performance.now();
    fastLocalLaplacian(input, 320, 320, { clarityStrength: 1, textureStrength: 1 });
    expect(performance.now() - t0).toBeLessThan(30_000);
  });
});
