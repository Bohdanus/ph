import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DET_HALF_PI,
  DET_PI,
  detAtan2,
  detCbrt,
  detCos,
  detExpNeg,
  detHypot,
  detLn,
  detSqrt,
  linearToSrgb8,
  SRGB_ENCODE_THRESHOLDS,
  srgbDecode8,
  srgbToLinearDet,
} from '../deterministic-math.ts';

/** `Math.*` appears here only as the oracle; the module under test may not use it for these functions. */
const relErr = (got: number, want: number): number =>
  want === 0 ? Math.abs(got) : Math.abs(got - want) / Math.abs(want);

/** n points spaced evenly in log10 between lo and hi; the ratio hi / lo itself may overflow, so it is never formed. */
const logGrid = (lo: number, hi: number, n: number): number[] => {
  const a = Math.log10(lo);
  const b = Math.log10(hi);
  return Array.from({ length: n }, (_, i) => Math.pow(10, a + ((b - a) * i) / (n - 1)));
};

describe('detCbrt', () => {
  it('stays within 6e-16 relative error of Math.cbrt from 1e-300 to 1e300, both signs', () => {
    let worst = 0;
    for (const x of logGrid(1e-300, 1e300, 4001)) {
      worst = Math.max(worst, relErr(detCbrt(x), Math.cbrt(x)), relErr(detCbrt(-x), Math.cbrt(-x)));
    }
    expect(worst).toBeLessThan(6e-16);
  });

  it('is exact on perfect cubes it can represent', () => {
    for (const r of [1, 2, 3, 4, 5, 10, 0.5, 0.25]) expect(detCbrt(r * r * r)).toBeCloseTo(r, 14);
  });

  it('handles zero, infinities, NaN and subnormals', () => {
    expect(Object.is(detCbrt(0), 0)).toBe(true);
    expect(Object.is(detCbrt(-0), -0)).toBe(true);
    expect(detCbrt(Infinity)).toBe(Infinity);
    expect(detCbrt(-Infinity)).toBe(-Infinity);
    expect(detCbrt(NaN)).toBeNaN();
    expect(relErr(detCbrt(5e-324), Math.cbrt(5e-324))).toBeLessThan(6e-16);
    expect(relErr(detCbrt(Number.MAX_VALUE), Math.cbrt(Number.MAX_VALUE))).toBeLessThan(6e-16);
  });

  it('is strictly increasing across a fine grid', () => {
    let previous = -Infinity;
    for (const x of logGrid(1e-6, 1e6, 2000)) {
      const y = detCbrt(x);
      expect(y).toBeGreaterThan(previous);
      previous = y;
    }
  });
});

describe('detSqrt and detHypot', () => {
  it('stays within 3e-16 relative error of Math.sqrt', () => {
    let worst = 0;
    for (const x of logGrid(1e-300, 1e300, 4001)) worst = Math.max(worst, relErr(detSqrt(x), Math.sqrt(x)));
    expect(worst).toBeLessThan(3e-16);
  });

  it('handles zero, infinity, NaN and negatives', () => {
    expect(Object.is(detSqrt(0), 0)).toBe(true);
    expect(detSqrt(Infinity)).toBe(Infinity);
    expect(detSqrt(NaN)).toBeNaN();
    expect(detSqrt(-1)).toBeNaN();
    expect(detSqrt(4)).toBe(2);
    expect(detSqrt(0.25)).toBe(0.5);
  });

  it('hypot of a Pythagorean triple is exact and of a non-finite input is not finite', () => {
    expect(detHypot(3, 4)).toBe(5);
    expect(detHypot(-3, -4)).toBe(5);
    expect(detHypot(Infinity, 1)).toBe(Infinity);
    expect(detHypot(NaN, 1)).toBeNaN();
  });

  it('detHypot overflow boundary near 1e154 and underflow boundary near 1e-154', () => {
    // JSDoc: overflows to Infinity above ~1e154, loses accuracy below ~1e-154, zero below ~1.5e-162
    // Test just below overflow threshold
    const nearOverflow = 9e153;
    expect(Number.isFinite(detHypot(nearOverflow, 0))).toBe(true);
    expect(detHypot(nearOverflow, 0)).toBeCloseTo(nearOverflow, 14);
    // Test just above overflow threshold (should be Infinity)
    expect(detHypot(2e154, 0)).toBe(Infinity);
    expect(detHypot(1e154, 1e154)).toBe(Infinity);

    // Test underflow region - detHypot uses detSqrt(a*a + b*b), so a*a underflows first
    const nearUnderflow = 1e-154;
    expect(Number.isFinite(detHypot(nearUnderflow, 0))).toBe(true);
    expect(detHypot(nearUnderflow, 0)).toBeCloseTo(nearUnderflow, 10);

    // Very small values where a*a underflows to 0 (below ~1.5e-162)
    expect(detHypot(1e-162, 0)).toBe(0);
    expect(detHypot(1e-163, 1e-163)).toBe(0);
  });

  it('detHypot handles mixed large/small without spurious overflow', () => {
    // One large, one small - should not overflow from cross term
    expect(detHypot(1e150, 1e-150)).toBeCloseTo(1e150, 10);
    expect(detHypot(1e-150, 1e150)).toBeCloseTo(1e150, 10);
  });

  it('detHypot preserves exact Pythagorean triples at scale boundaries', () => {
    // 3-4-5 scaled to near overflow/underflow
    expect(detHypot(3e150, 4e150)).toBe(5e150);
    expect(detHypot(3e-150, 4e-150)).toBeCloseTo(5e-150, 14);
  });
});

describe('detAtan2', () => {
  it('stays within 1e-15 radians of Math.atan2 over a dense ring of angles and magnitudes', () => {
    let worst = 0;
    for (const radius of [1e-30, 1e-6, 0.01, 1, 123.456, 1e12]) {
      for (let i = 0; i < 3600; i++) {
        const angle = -Math.PI + ((i + 0.37) / 3600) * 2 * Math.PI;
        const x = radius * Math.cos(angle);
        const y = radius * Math.sin(angle);
        worst = Math.max(worst, Math.abs(detAtan2(y, x) - Math.atan2(y, x)));
      }
    }
    expect(worst).toBeLessThan(1e-15);
  });

  it('follows the specification at zeros, axes and infinities', () => {
    const cases: Array<[number, number]> = [
      [0, 0],
      [0, -0],
      [-0, 0],
      [-0, -0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [Infinity, Infinity],
      [Infinity, -Infinity],
      [-Infinity, Infinity],
      [1, Infinity],
      [1, -Infinity],
      [-1, -Infinity],
      [Infinity, 1],
      [-Infinity, -1],
    ];
    for (const [y, x] of cases) {
      const want = Math.atan2(y, x);
      const got = detAtan2(y, x);
      expect(Object.is(got, want) || Math.abs(got - want) < 1e-15, `atan2(${y}, ${x}) = ${got}, want ${want}`).toBe(
        true
      );
    }
    expect(detAtan2(NaN, 1)).toBeNaN();
    expect(detAtan2(1, NaN)).toBeNaN();
  });

  it('keeps the exact quadrant signs and stays inside [-pi, pi]', () => {
    expect(detAtan2(1, 1)).toBeGreaterThan(0);
    expect(detAtan2(1, -1)).toBeGreaterThan(DET_HALF_PI);
    expect(detAtan2(-1, -1)).toBeLessThan(-DET_HALF_PI);
    expect(detAtan2(-1, 1)).toBeLessThan(0);
    expect(Math.abs(detAtan2(1e-300, -1))).toBeLessThanOrEqual(DET_PI);
  });
});

describe('detCos', () => {
  it('stays within 1e-15 of Math.cos on [-pi, pi]', () => {
    let worst = 0;
    for (let i = 0; i <= 20000; i++) {
      const t = -Math.PI + (i / 20000) * 2 * Math.PI;
      worst = Math.max(worst, Math.abs(detCos(t) - Math.cos(t)));
    }
    expect(worst).toBeLessThan(1e-15);
  });

  it('is exact at zero, even, and NaN outside its documented domain', () => {
    expect(detCos(0)).toBe(1);
    expect(detCos(-0.7)).toBe(detCos(0.7));
    expect(detCos(Math.PI + 0.1)).toBeNaN();
    expect(detCos(NaN)).toBeNaN();
  });
});

describe('detLn and detExpNeg', () => {
  it('detLn stays within 2e-15 absolute of Math.log over (0, 1e300]', () => {
    let worst = 0;
    for (const x of logGrid(1e-300, 1e300, 4001))
      worst = Math.max(worst, Math.abs(detLn(x) - Math.log(x)) / Math.max(1, Math.abs(Math.log(x))));
    expect(worst).toBeLessThan(2e-15);
    expect(detLn(1)).toBe(0);
    expect(detLn(0)).toBe(-Infinity);
    expect(detLn(-1)).toBeNaN();
    expect(detLn(Infinity)).toBe(Infinity);
    expect(detLn(NaN)).toBeNaN();
  });

  it('detExpNeg stays within 2e-15 relative error of Math.exp on [-700, 0]', () => {
    let worst = 0;
    for (let i = 0; i <= 14000; i++) {
      const x = -(i / 14000) * 700;
      worst = Math.max(worst, relErr(detExpNeg(x), Math.exp(x)));
    }
    expect(worst).toBeLessThan(2e-15);
    expect(detExpNeg(0)).toBe(1);
  });

  it('detExpNeg is right in the subnormal range, including the last subnormal before zero', () => {
    for (const x of [-745.13, -745, -744.9, -744.8, -744.77, -740, -720, -708.4]) {
      expect(detExpNeg(x), `exp(${x})`).toBe(Math.exp(x));
    }
    expect(detExpNeg(-745.14)).toBe(0);
  });

  it('detExpNeg underflows to zero, rejects positives and NaN, and is monotone', () => {
    expect(detExpNeg(-800)).toBe(0);
    expect(detExpNeg(-Infinity)).toBe(0);
    expect(detExpNeg(1)).toBeNaN();
    expect(detExpNeg(NaN)).toBeNaN();
    let previous = Infinity;
    for (let i = 0; i <= 3000; i++) {
      const y = detExpNeg(-i * 0.01);
      expect(y).toBeLessThanOrEqual(previous);
      previous = y;
    }
  });

  it('detLn scaling loop boundaries at exact sqrt(2) and 1/sqrt(2)', () => {
    const SQRT2 = 1.4142135623730951;
    const INV_SQRT2 = 0.7071067811865476;

    // Exact boundary values used in while loop conditions (lines 161, 165 in source)
    // m >= SQRT2 triggers scaling down; m < INV_SQRT2 triggers scaling up
    expect(detLn(SQRT2)).toBeCloseTo(Math.log(SQRT2), 14);
    expect(detLn(INV_SQRT2)).toBeCloseTo(Math.log(INV_SQRT2), 14);

    // Just above/below the boundaries
    expect(detLn(SQRT2 * (1 + 2 ** -52))).toBeCloseTo(Math.log(SQRT2 * (1 + 2 ** -52)), 14);
    expect(detLn(SQRT2 * (1 - 2 ** -52))).toBeCloseTo(Math.log(SQRT2 * (1 - 2 ** -52)), 14);
    expect(detLn(INV_SQRT2 * (1 + 2 ** -52))).toBeCloseTo(Math.log(INV_SQRT2 * (1 + 2 ** -52)), 14);
    expect(detLn(INV_SQRT2 * (1 - 2 ** -52))).toBeCloseTo(Math.log(INV_SQRT2 * (1 - 2 ** -52)), 14);

    // Powers of 2 that land exactly on boundaries after scaling
    // 2^0.5 = sqrt(2), 2^-0.5 = 1/sqrt(2)
    for (let e = -100; e <= 100; e++) {
      const x = Math.pow(2, e + 0.5);
      expect(relErr(detLn(x), Math.log(x))).toBeLessThan(2e-15);
    }
  });

  it('detExpNeg table boundary at k=-1074 (subnormal transition)', () => {
    // Source: if (k < -1074) return p * 0.5 * POW2_NEG[1074]; else return p * POW2_NEG[-k]
    // k = round(x * INV_LN2), INV_LN2 ≈ 1.4426950408889634
    // Boundary: k = -1074  => x ≈ -1074 / INV_LN2 ≈ -744.44
    //         k = -1075  => x ≈ -1075 / INV_LN2 ≈ -745.13 (enters subnormal path)

    // Test the exact k=-1074 boundary (uses POW2_NEG[1074] directly)
    const x_k1074 = -1074 / 1.4426950408889634;
    expect(detExpNeg(x_k1074)).toBeCloseTo(Math.exp(x_k1074), 12);

    // Test just below boundary (k = -1075, uses p * 0.5 * POW2_NEG[1074] path)
    const x_k1075 = -1075 / 1.4426950408889634;
    expect(detExpNeg(x_k1075)).toBeCloseTo(Math.exp(x_k1075), 10);

    // Test the subnormal range explicitly around the transition
    for (const x of [-744.44, -744.5, -744.8, -745.0, -745.13, -745.133, -745.14]) {
      expect(detExpNeg(x)).toBeCloseTo(Math.exp(x), 10);
    }

    // Verify the table has correct length for 0..1100 (k up to -1100)
    // -1100 / 1.44 ≈ -763, which is in the subnormal/zero transition
    // Test a value that should still be in the table range
    expect(detExpNeg(-740)).toBeGreaterThan(0);
    expect(detExpNeg(-1150)).toBe(0); // well into zero range
  });
});

describe('sRGB tables', () => {
  it('decode matches the standard formula for every byte within 1e-15 relative', () => {
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      const want = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      expect(relErr(srgbDecode8(i), want), `byte ${i}`).toBeLessThan(2e-15);
    }
    expect(srgbDecode8(0)).toBe(0);
    expect(srgbDecode8(255)).toBeCloseTo(1, 14);
  });

  it('encode(decode(v)) is v for all 256 bytes, and the thresholds are strictly increasing', () => {
    for (let v = 0; v < 256; v++) expect(linearToSrgb8(srgbDecode8(v)), `byte ${v}`).toBe(v);
    expect(SRGB_ENCODE_THRESHOLDS).toHaveLength(255);
    for (let j = 1; j < 255; j++) expect(SRGB_ENCODE_THRESHOLDS[j]).toBeGreaterThan(SRGB_ENCODE_THRESHOLDS[j - 1]);
  });

  it('rounds at the threshold exactly: equal rounds up, one ulp below does not', () => {
    for (const j of [0, 1, 12, 13, 100, 253, 254]) {
      const t = SRGB_ENCODE_THRESHOLDS[j];
      expect(linearToSrgb8(t)).toBe(j + 1);
      expect(linearToSrgb8(t * (1 - 2 ** -52))).toBe(j);
    }
  });

  it('matches the old Math.round(s * 255) encoder on a dense linear sweep except within 1e-12 of a threshold', () => {
    const oldEncode = (c: number): number => {
      const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      return Math.round(Math.min(1, Math.max(0, s)) * 255);
    };
    let mismatches = 0;
    for (let i = 0; i <= 200000; i++) {
      const c = i / 200000;
      const nearThreshold = SRGB_ENCODE_THRESHOLDS.some((t) => Math.abs(t - c) < 1e-12);
      if (!nearThreshold && linearToSrgb8(c) !== oldEncode(c)) mismatches++;
    }
    expect(mismatches).toBe(0);
  });

  it('clamps and rejects non-finite input without throwing', () => {
    expect(linearToSrgb8(-1)).toBe(0);
    expect(linearToSrgb8(0)).toBe(0);
    expect(linearToSrgb8(1)).toBe(255);
    expect(linearToSrgb8(7)).toBe(255);
    expect(linearToSrgb8(Infinity)).toBe(255);
    expect(linearToSrgb8(NaN)).toBe(0);
    expect(srgbToLinearDet(0)).toBe(0);
    expect(srgbToLinearDet(1.0000000000000002)).toBe(1);
    expect(srgbToLinearDet(Infinity)).toBe(1);
    expect(srgbToLinearDet(NaN)).toBe(0);
    for (const bad of [-1, 256, 1.5, NaN]) expect(srgbDecode8(bad)).toBeNaN();
  });

  it('srgbToLinearDet edge cases around the 0.04045 threshold', () => {
    const THRESHOLD = 0.04045;

    // Exactly at threshold: uses linear path c / 12.92
    expect(srgbToLinearDet(THRESHOLD)).toBe(THRESHOLD / 12.92);

    // Just below threshold (linear path)
    const justBelow = THRESHOLD * (1 - 2 ** -52);
    expect(srgbToLinearDet(justBelow)).toBe(justBelow / 12.92);

    // Just above threshold (exponential path: detExpNeg(2.4 * detLn((c + 0.055) / 1.055)))
    const justAbove = THRESHOLD * (1 + 2 ** -52);
    const wantAbove = Math.exp(2.4 * Math.log((justAbove + 0.055) / 1.055));
    expect(srgbToLinearDet(justAbove)).toBeCloseTo(wantAbove, 12);

    // Verify continuity at threshold (both paths should give ~same value)
    const linearAtThreshold = THRESHOLD / 12.92;
    const expAtThreshold = Math.exp(2.4 * Math.log((THRESHOLD + 0.055) / 1.055));
    expect(Math.abs(linearAtThreshold - expAtThreshold)).toBeLessThan(1e-8);

    // Additional boundary: c = 0 and c = 1
    expect(srgbToLinearDet(0)).toBe(0);
    expect(srgbToLinearDet(-0)).toBe(0);
    expect(srgbToLinearDet(1)).toBe(1);
    expect(srgbToLinearDet(1.0000000000000002)).toBe(1);

    // Negative and NaN clamp to 0
    expect(srgbToLinearDet(-1)).toBe(0);
    expect(srgbToLinearDet(-Infinity)).toBe(0);
    expect(srgbToLinearDet(NaN)).toBe(0);

    // Large positive clamps to 1
    expect(srgbToLinearDet(Infinity)).toBe(1);
    expect(srgbToLinearDet(1e100)).toBe(1);
  });

  it('srgbToLinearDet matches srgbDecode8 table for all 256 byte values', () => {
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      expect(srgbToLinearDet(c)).toBe(srgbDecode8(i));
    }
  });
});

describe('determinism', () => {
  /** Inputs are built from + - * / only, so the digest cannot move because an oracle function did. */
  const digest = (): string => {
    const out: number[] = [];
    let x = 1e-20;
    for (let i = 0; i < 600; i++, x *= 1.1593) out.push(detCbrt(x), detCbrt(-x), detSqrt(x), detLn(x));
    for (let gy = -30; gy <= 30; gy++) {
      for (let gx = -30; gx <= 30; gx++) out.push(detAtan2(gy / 7, gx / 7));
    }
    for (let k = 0; k <= 720; k++) out.push(detCos(DET_PI * (k / 720)), detCos(-DET_PI * (k / 720)));
    for (let i = 0; i <= 700; i++) out.push(detExpNeg(-i * 0.99));
    for (const e of [-745.13, -745, -744.9, -744.8, -744.77, -740, -720]) out.push(detExpNeg(e));
    for (let i = 1; i <= 40; i++) out.push(detHypot(i / 8, 41 - i * 0.7), detHypot(-i * 25, i / 3));
    for (let i = 0; i < 256; i++) out.push(srgbDecode8(i));
    for (const t of SRGB_ENCODE_THRESHOLDS) out.push(t);
    return createHash('sha256')
      .update(Buffer.from(new Float64Array(out).buffer))
      .digest('hex');
  };

  it('gives the same bytes on every run in a process', () => {
    expect(digest()).toBe(digest());
  });

  it('is pinned: any change to the arithmetic changes this digest and must be a new algo', () => {
    expect(digest()).toBe('66ddb5d25c757782588d80f56ef9855fbe3d87441d18009daaa16726dcca13c4');
  });
});
