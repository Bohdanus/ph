import { describe, expect, it } from 'vitest';

import { BLEND_MODE_IDS, getBlendMode, type BlendModeId, type Rgb } from '../blend-mode-registry.ts';
import vectors from './compositor-errata.vectors.json';

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const rgb = (values: number[]): Rgb => {
  expect(values).toHaveLength(3);
  return [values[0], values[1], values[2]];
};

// These are the rejected *proposal* equations from text 13, not proposed replacements for the renderer.
const proposalHardMix = (b: number, s: number, f: number) =>
  clamp01((b + f * (2 * s - 1) - 0.5 * (1 - f)) / Math.max(1 - f, 1e-4));

const proposalDodgeBurn = (mode: string, b: number, s: number, f: number) => {
  if (mode === 'color-dodge') {
    const faded = f * s;
    return faded >= 1 - 1e-5 ? Math.max(1, b) : Math.min(1, Math.max(0, b) / (1 - faded));
  }
  expect(mode).toBe('color-burn');
  const faded = 1 - f * (1 - s);
  return faded <= 1e-5 ? 0 : 1 - Math.min(1, Math.max(0, 1 - b) / faded);
};

// One straight channel, returned in premultiplied form in the same transfer domain.
const sourceOver = (b: number, s: number, ab: number, t: number, mixed: number) => ({
  premul: (1 - t) * ab * b + t * (1 - ab) * s + t * ab * mixed,
  alpha: ab + t * (1 - ab),
});

describe('PEWORK-208 compositor errata', () => {
  it.each(vectors.standardChannels)('pins W3C $mode at b=$b and s=$s', ({ mode, b, s, expected }) => {
    const channel = getBlendMode(mode as BlendModeId).channel!;
    expect(channel(b, s)).toBeCloseTo(expected, 9);
  });

  it.each(vectors.standardRgb)('pins W3C $mode for asymmetric RGB', ({ mode, b, s, expected }) => {
    const result = getBlendMode(mode as BlendModeId).blend!(rgb(b), rgb(s));
    result.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 9));
  });

  it.each(vectors.proposalDodgeBurn)('exposes proposal $mode divergence at b=$b, s=$s, Fill=$f', (row) => {
    const { mode, b, s, f, formula } = row;
    expect(proposalDodgeBurn(mode, b, s, f)).toBeCloseTo(formula, 9);
    if ('standardAtFullFill' in row && row.standardAtFullFill !== undefined) {
      expect(getBlendMode(mode as BlendModeId).channel!(b, s)).toBeCloseTo(row.standardAtFullFill, 9);
      expect(Math.abs(formula - row.standardAtFullFill)).toBeGreaterThan(0.1);
    } else {
      expect(row.claimedIdentity).toBe(b);
      expect(formula).not.toBe(b);
    }
  });

  it.each(vectors.proposalHardMix.rows)('records the rejected Hard Mix ramp for b=$b, s=$s', (row) => {
    vectors.proposalHardMix.fills.forEach((f, index) => {
      expect(proposalHardMix(row.b, row.s, f)).toBeCloseTo(row.formula[index], 9);
    });
    expect(Number(row.b + row.s >= 1)).toBe(row.claimedFullFill);
    expect(row.formula[0]).not.toBe(row.b);
  });

  it('distinguishes the written ramp from the prose threshold and keeps the mode unqualified', () => {
    expect(vectors.proposalHardMix.rows.some((row) => row.formula[3] !== row.claimedFullFill)).toBe(true);
    expect(proposalHardMix(0.50005, 0.25, 1)).toBeCloseTo(0.5, 9);
    expect(getBlendMode('hard-mix').blend).toBeNull();
    expect(vectors.nativeCapture.observations).toBeNull();
  });

  it.each(vectors.proposalZeroFill)('checks zero-Fill compositing with backdrop alpha $ab', (row) => {
    const { b, s, ab, as, mixed, expectedPremul, expectedAlpha } = row;
    const result = sourceOver(b, s, ab, as, mixed);
    expect(result.premul).toBeCloseTo(expectedPremul, 9);
    expect(result.alpha).toBeCloseTo(expectedAlpha, 9);
    // Intrinsic B=b is sufficient for an opaque backdrop only. The proposed outer weight omits Fill.
    expect(result.alpha === ab).toBe(ab === 1);
    if (ab !== 1) expect(result.premul).not.toBe(b * ab);
  });

  it('agrees with W3C source-over in a single domain when standard Fill scales coverage', () => {
    const { b, s, ab, as, fill, expectedPremul, expectedAlpha } = vectors.standardSourceOver;
    const mixed = getBlendMode('multiply').channel!(b, s);
    const t = as * fill;
    const result = sourceOver(b, s, ab, t, mixed);
    const blendedSource = (1 - ab) * s + ab * mixed;
    expect(t * blendedSource + (1 - t) * ab * b).toBeCloseTo(expectedPremul, 9);
    expect(result.premul).toBeCloseTo(expectedPremul, 9);
    expect(result.alpha).toBeCloseTo(expectedAlpha, 9);
  });

  it('exposes the Difference exception to the standard Fill/Opacity equivalence claim', () => {
    const { b, s, f, standardComposite, proposalTslOffMixed } = vectors.differenceTsl;
    expect((1 - f) * b + f * getBlendMode('difference').channel!(b, s)).toBeCloseTo(standardComposite, 9);
    expect(Math.abs(b - f * s)).toBeCloseTo(proposalTslOffMixed, 9);
    expect(standardComposite).not.toBe(proposalTslOffMixed);
  });

  it('measures both one-sided values and derivatives of the proposed sRGB transfer', () => {
    const { toe, linearValue, powerValue, linearSlope, powerSlope, unitSlope } = vectors.transfer;
    expect(12.92 * toe).toBeCloseTo(linearValue, 13);
    expect(1.055 * toe ** (1 / 2.4) - 0.055).toBeCloseTo(powerValue, 13);
    expect(linearValue - powerValue).toBeGreaterThan(2.8e-8);
    expect(linearSlope).toBe(12.92);
    expect((1.055 / 2.4) * toe ** (1 / 2.4 - 1)).toBeCloseTo(powerSlope, 12);
    expect(linearSlope - powerSlope).toBeGreaterThan(0.2);
    expect(1.055 * 1 ** (1 / 2.4) - 0.055).toBeCloseTo(1, 13);
    expect(1.055 / 2.4).toBeCloseTo(unitSlope, 13);
  });

  it('preserves the separate group-only identifier in the proposal', () => {
    expect(BLEND_MODE_IDS).toHaveLength(vectors.modeCount.layer);
    expect(BLEND_MODE_IDS).not.toContain(vectors.modeCount.groupOnly);
    expect(vectors.modeCount.proposalNumericGroupId).toBe(0);
  });
});
