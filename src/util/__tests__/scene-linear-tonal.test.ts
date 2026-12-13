import { describe, expect, it } from 'vitest';

import {
  SHOULDER_KNEE,
  angleDiffDeg,
  applyToneToRgba8,
  dodgeBurnLinear,
  exposeLinearRgb,
  filmicShoulder,
  filmicShoulderInverse,
  gamutClipAtLightness,
  gamutClipChromaScale,
  gamutClipOklab,
  linearLuminance,
  linearRgbToOklab,
  linearToSrgb8,
  oklabToLinearRgb,
  oklabToOklch,
  oklchToOklab,
  skinProtection,
  smoothstep,
  spongeLinear,
  srgb8ToLinear,
  tonalRangeWeights,
  type LinearRgb,
} from '../scene-linear-tonal.ts';

/** Hue the Sponge's clip may move a colour by: asin(CLIP_DRIFT_FRACTION), with a little room. */
const CLIP_HUE_BOUND_DEG = 3;

const fromSrgb8 = (r: number, g: number, b: number): LinearRgb => ({
  r: srgb8ToLinear(r),
  g: srgb8ToLinear(g),
  b: srgb8ToLinear(b),
});

const oklch = (rgb: LinearRgb) => oklabToOklch(linearRgbToOklab(rgb));
const hueDrift = (a: LinearRgb, b: LinearRgb) => angleDiffDeg(oklch(a).h, oklch(b).h);
const maxChannel = (rgb: LinearRgb) => Math.max(rgb.r, rgb.g, rgb.b);
const inUnitCube = (rgb: LinearRgb) => [rgb.r, rgb.g, rgb.b].every((v) => v >= -1e-6 && v <= 1 + 1e-6);
const fromOklch = (L: number, C: number, h: number) => oklabToLinearRgb(oklchToOklab({ L, C, h }));

/** Deterministic 32-bit LCG so the sweep fixtures never change between runs. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Macbeth "light skin" patch #c29682, as linear light. */
const SKIN = fromSrgb8(0xc2, 0x96, 0x82);

describe('colour plumbing', () => {
  it('sRGB bytes survive the linear round trip exactly', () => {
    for (let v = 0; v < 256; v++) expect(linearToSrgb8(srgb8ToLinear(v))).toBe(v);
  });

  it('matches Ottosson reference values for white, black and sRGB red', () => {
    const white = linearRgbToOklab({ r: 1, g: 1, b: 1 });
    expect(white.L).toBeCloseTo(1, 4);
    expect(Math.hypot(white.a, white.b)).toBeLessThan(1e-4);
    const red = linearRgbToOklab({ r: 1, g: 0, b: 0 });
    expect(red.L).toBeCloseTo(0.62796, 4);
    expect(red.a).toBeCloseTo(0.22486, 4);
    expect(red.b).toBeCloseTo(0.12585, 4);
  });

  it('round-trips linear RGB through Oklab and Oklch', () => {
    const rgb = { r: 0.31, g: 0.62, b: 0.08 };
    const back = oklabToLinearRgb(oklchToOklab(oklch(rgb)));
    expect(back.r).toBeCloseTo(rgb.r, 6);
    expect(back.g).toBeCloseTo(rgb.g, 6);
    expect(back.b).toBeCloseTo(rgb.b, 6);
  });

  it('angleDiffDeg takes the short way round', () => {
    expect(angleDiffDeg(350, 10)).toBe(20);
    expect(angleDiffDeg(10, 350)).toBe(20);
    expect(angleDiffDeg(90, 270)).toBe(180);
  });

  it('smoothstep is 0/1 outside and handles a degenerate edge', () => {
    expect(smoothstep(0.2, 0.8, 0.1)).toBe(0);
    expect(smoothstep(0.2, 0.8, 0.9)).toBe(1);
    expect(smoothstep(0.2, 0.8, 0.5)).toBeCloseTo(0.5, 12);
    expect(smoothstep(0.5, 0.5, 0.4)).toBe(0);
    expect(smoothstep(0.5, 0.5, 0.6)).toBe(1);
  });
});

describe('gamutClipOklab', () => {
  it('pulls an out-of-gamut colour in along chroma at the same lightness and hue', () => {
    const L = 0.6;
    const a = 0.3;
    const b = 0.2;
    const rgb = gamutClipOklab(L, a, b);
    expect(inUnitCube(rgb)).toBe(true);
    const lab = linearRgbToOklab(rgb);
    expect(lab.L).toBeCloseTo(L, 5);
    expect(Math.atan2(lab.b, lab.a)).toBeCloseTo(Math.atan2(b, a), 5);
    // And it is the largest chroma that fits, not an arbitrary shrink: a channel sits on a face.
    expect(Math.min(rgb.r, rgb.g, rgb.b) < 1e-4 || maxChannel(rgb) > 1 - 1e-4).toBe(true);
  });

  it('leaves an in-gamut colour alone and clamps a lightness beyond white to grey white', () => {
    const lab = linearRgbToOklab({ r: 0.2, g: 0.4, b: 0.6 });
    const same = gamutClipOklab(lab.L, lab.a, lab.b);
    expect(same.r).toBeCloseTo(0.2, 6);
    expect(same.g).toBeCloseTo(0.4, 6);
    expect(same.b).toBeCloseTo(0.6, 6);
    const over = gamutClipOklab(1.2, 0.05, 0.02);
    expect(over).toEqual({ r: 1, g: 1, b: 1 });
  });

  it('with an infinite ceiling only the lower bound is enforced', () => {
    const rgb = gamutClipOklab(1.2, 0, 0, Infinity);
    expect(rgb.r).toBeGreaterThan(1.5);
    expect(gamutClipOklab(0.5, 0.4, -0.3, Infinity).r).toBeGreaterThanOrEqual(0);
  });
});

describe('tonalRangeWeights', () => {
  it('is a partition of unity with non-negative parts, SDR and HDR', () => {
    for (let L = 0; L <= 1.5; L += 0.001) {
      const w = tonalRangeWeights(L);
      expect(w.shadows).toBeGreaterThanOrEqual(0);
      expect(w.midtones).toBeGreaterThanOrEqual(0);
      expect(w.highlights).toBeGreaterThanOrEqual(0);
      expect(w.shadows + w.midtones + w.highlights).toBeCloseTo(1, 12);
    }
  });

  it('puts each band where its name says', () => {
    expect(tonalRangeWeights(0.05).shadows).toBeGreaterThan(0.95);
    expect(tonalRangeWeights(0.5).midtones).toBeGreaterThan(0.95);
    expect(tonalRangeWeights(0.95).highlights).toBeGreaterThan(0.95);
    expect(tonalRangeWeights(0.1)).toEqual({ shadows: 1, midtones: 0, highlights: 0 });
  });
});

describe('filmicShoulder', () => {
  it('is the identity up to the knee and continuous with slope 1 at it', () => {
    expect(filmicShoulder(0.3)).toBe(0.3);
    expect(filmicShoulder(SHOULDER_KNEE)).toBe(SHOULDER_KNEE);
    const h = 1e-6;
    expect((filmicShoulder(SHOULDER_KNEE + h) - SHOULDER_KNEE) / h).toBeCloseTo(1, 3);
  });

  it('is strictly increasing, stays below 1 and tends to 1', () => {
    let previous = filmicShoulder(SHOULDER_KNEE);
    for (let Y = SHOULDER_KNEE + 0.01; Y < 50; Y *= 1.05) {
      const next = filmicShoulder(Y);
      expect(next).toBeGreaterThan(previous);
      expect(next).toBeLessThan(1);
      previous = next;
    }
    expect(filmicShoulder(1000)).toBeGreaterThan(0.99);
  });

  it('has an inverse, identity below the knee, and keeps white finite', () => {
    for (const Y of [0, 0.3, SHOULDER_KNEE, 0.8, 0.87, 0.95, 0.99]) {
      expect(filmicShoulder(filmicShoulderInverse(Y))).toBeCloseTo(Y, 9);
    }
    expect(filmicShoulderInverse(0.5)).toBe(0.5);
    expect(Number.isFinite(filmicShoulderInverse(1))).toBe(true);
    expect(filmicShoulderInverse(1)).toBeGreaterThan(50);
    expect(filmicShoulder(1)).toBeCloseTo(0.78 + 0.22 * (0.22 / 0.44), 12);
  });
});

describe('exposeLinearRgb: hue-locked exposure', () => {
  it('spec gate 1: skin patch at +/-1.5 EV keeps its hue (< 1.2 deg) and never reaches a hard channel clip', () => {
    for (const ev of [1.5, -1.5]) {
      const out = exposeLinearRgb(SKIN, ev, { protectTones: true });
      expect(hueDrift(SKIN, out), `ev ${ev}`).toBeLessThan(1.2);
      expect(Math.max(out.r, out.g, out.b), `ev ${ev}`).toBeLessThan(0.999);
      expect(Math.min(out.r, out.g, out.b), `ev ${ev}`).toBeGreaterThan(0);
    }
  });

  it('control: a plain per-channel linear gain at +1.5 EV clips red and swings the hue by tens of degrees', () => {
    const naive = exposeLinearRgb(SKIN, 1.5, { protectTones: false });
    expect(naive.r).toBe(1);
    expect(hueDrift(SKIN, naive)).toBeGreaterThan(20);
  });

  it('dodge raises and burn lowers lightness, monotonically in the stops', () => {
    let previous = -Infinity;
    for (let ev = -2; ev <= 2.0001; ev += 0.25) {
      const L = linearRgbToOklab(exposeLinearRgb(SKIN, ev)).L;
      expect(L).toBeGreaterThan(previous);
      previous = L;
    }
  });

  it('is exact in stops on a neutral grey below the knee, and rolls off above it', () => {
    const grey = { r: 0.18, g: 0.18, b: 0.18 };
    const doubled = exposeLinearRgb(grey, 1);
    expect(doubled.g).toBeCloseTo(0.36, 5);
    const half = exposeLinearRgb({ r: 0.5, g: 0.5, b: 0.5 }, 1);
    expect(half.g).toBeCloseTo(0.89, 5); // Y1 = 1.0 -> shoulder -> 0.78 + 0.22 * 0.22 / 0.44
    expect(half.g).toBeLessThan(1);
  });

  it('keeps the hue across a seeded sweep of colours and +/-2 EV', () => {
    const random = seeded(42);
    let checked = 0;
    for (let i = 0; i < 1500; i++) {
      const rgb = fromSrgb8(Math.floor(random() * 256), Math.floor(random() * 256), Math.floor(random() * 256));
      const ev = (random() - 0.5) * 4;
      const before = oklch(rgb);
      const out = exposeLinearRgb(rgb, ev);
      const after = oklch(out);
      expect(inUnitCube(out)).toBe(true);
      if (before.C < 0.03 || after.C < 0.01) continue; // hue is ill-defined near grey
      checked++;
      expect(angleDiffDeg(before.h, after.h)).toBeLessThan(0.5);
    }
    expect(checked).toBeGreaterThan(800);
  });

  it('applies the Hunt chroma damping: chroma follows (L1 / L0)^0.35, not the full gamut-free scale', () => {
    const rgb = fromSrgb8(0x60, 0x70, 0x90);
    const before = oklch(rgb);
    const after = oklch(exposeLinearRgb(rgb, 0.5));
    const expected = before.C * (after.L / before.L) ** 0.35;
    expect(after.C).toBeCloseTo(expected, 5);
    expect(after.C).toBeLessThan(before.C * (after.L / before.L)); // the full scale would add more
  });

  it('highlight chroma roll-off is continuous in the exposure (no ring where the weight tends to 0)', () => {
    const bright = fromSrgb8(252, 240, 220);
    const before = oklch(bright);
    expect(before.L).toBeGreaterThan(0.9);
    expect(before.L).toBeLessThan(0.97);
    const tiny = oklch(exposeLinearRgb(bright, 1e-6));
    expect(Math.abs(tiny.C - before.C) / before.C).toBeLessThan(1e-3);
    // Control: the spec's literal absolute factor would already have removed this much chroma.
    const literal = 1 - smoothstep(0.85, 1, before.L);
    expect(1 - literal).toBeGreaterThan(0.3);
  });

  it('luminance is continuous in the exposure even above the knee (no step where the weight tends to 0)', () => {
    const grey = { r: 0.87, g: 0.87, b: 0.87 };
    const tiny = exposeLinearRgb(grey, 1e-6);
    expect(Math.abs(linearLuminance(tiny) - 0.87)).toBeLessThan(1e-5);
    // Control: the spec's literal shoulder(Y1) already pulls this pixel down by about 3 percent.
    expect(0.87 - filmicShoulder(0.87 * 2 ** 1e-6)).toBeGreaterThan(0.02);
  });

  it('dodges compose: two half-stops land where one full stop does', () => {
    const grey = { r: 0.5, g: 0.5, b: 0.5 };
    const once = exposeLinearRgb(grey, 1);
    const twice = exposeLinearRgb(exposeLinearRgb(grey, 0.5), 0.5);
    expect(twice.g).toBeCloseTo(once.g, 4);
    const high = { r: 0.9, g: 0.9, b: 0.9 };
    expect(exposeLinearRgb(exposeLinearRgb(high, 0.5), 0.5).g).toBeCloseTo(exposeLinearRgb(high, 1).g, 4);
  });

  it('a burn is not shouldered: highlights stay burnable', () => {
    const nearWhite = { r: 0.99, g: 0.99, b: 0.99 };
    expect(exposeLinearRgb(nearWhite, -1).g).toBeCloseTo(0.495, 4);
    expect(exposeLinearRgb(nearWhite, 1).g).toBeLessThan(1);
    expect(exposeLinearRgb(nearWhite, 1).g).toBeGreaterThan(0.99);
  });

  it('scene-referred mode does not shoulder, clip or desaturate an HDR pixel', () => {
    const hdr = { r: 2, g: 1.2, b: 0.6 };
    const out = exposeLinearRgb(hdr, 1, { sceneReferred: true });
    expect(maxChannel(out)).toBeGreaterThan(2);
    expect(hueDrift(hdr, out)).toBeLessThan(0.05);
    expect(exposeLinearRgb({ r: 0.18, g: 0.18, b: 0.18 }, 1, { sceneReferred: true }).g).toBeCloseTo(0.36, 6);
  });

  it('returns the very same object for a zero or non-finite exposure, and survives black', () => {
    expect(exposeLinearRgb(SKIN, 0)).toBe(SKIN);
    expect(exposeLinearRgb(SKIN, NaN)).toBe(SKIN);
    const black = { r: 0, g: 0, b: 0 };
    expect(exposeLinearRgb(black, 2)).toEqual(black);
    expect(exposeLinearRgb(black, -2)).toEqual(black);
  });
});

describe('dodgeBurnLinear: tonal range gating and stroke weight', () => {
  const dark = fromSrgb8(20, 20, 20);
  const bright = fromSrgb8(245, 245, 245);

  it('a band that does not cover the pixel leaves it untouched (same object)', () => {
    expect(dodgeBurnLinear(dark, { tool: 'dodge', range: 'highlights', exposureEV: 1, weight: 1 })).toBe(dark);
    expect(dodgeBurnLinear(bright, { tool: 'burn', range: 'shadows', exposureEV: 1, weight: 1 })).toBe(bright);
  });

  it('the matching band does move it, the right way', () => {
    expect(dodgeBurnLinear(dark, { tool: 'dodge', range: 'shadows', exposureEV: 1, weight: 1 }).g).toBeGreaterThan(
      dark.g
    );
    expect(dodgeBurnLinear(bright, { tool: 'burn', range: 'highlights', exposureEV: 1, weight: 1 }).g).toBeLessThan(
      bright.g
    );
  });

  it('weight is the opacity of the effect: half the weight is the mean of the input and the full result', () => {
    const grey = { r: 0.18, g: 0.18, b: 0.18 };
    const options = { tool: 'dodge', range: 'midtones', exposureEV: 1, sceneReferred: true } as const;
    const full = dodgeBurnLinear(grey, { ...options, weight: 1 }).g;
    const half = dodgeBurnLinear(grey, { ...options, weight: 0.5 }).g;
    expect(full / 0.18).toBeGreaterThan(1.3);
    expect(half).toBeCloseTo((0.18 + full) / 2, 9);
  });

  it('zero, negative or non-finite weight or exposure change nothing; exposure is capped at 2 EV', () => {
    const base = { tool: 'dodge', range: 'midtones', exposureEV: 1, weight: 1 } as const;
    expect(dodgeBurnLinear(SKIN, { ...base, weight: 0 })).toBe(SKIN);
    expect(dodgeBurnLinear(SKIN, { ...base, weight: -1 })).toBe(SKIN);
    expect(dodgeBurnLinear(SKIN, { ...base, weight: NaN })).toBe(SKIN);
    expect(dodgeBurnLinear(SKIN, { ...base, exposureEV: 0 })).toBe(SKIN);
    expect(dodgeBurnLinear(SKIN, { ...base, exposureEV: 9 })).toEqual(
      dodgeBurnLinear(SKIN, { ...base, exposureEV: 2 })
    );
  });

  it('a full-weight protected dodge at the 2 EV cap keeps skin hue', () => {
    const out = dodgeBurnLinear(SKIN, { tool: 'dodge', range: 'midtones', exposureEV: 2, weight: 1 });
    expect(hueDrift(SKIN, out)).toBeLessThan(1.2);
  });
});

describe('spongeLinear', () => {
  const skinTone = fromOklch(0.7, 0.06, 46);
  const blue = fromOklch(0.7, 0.06, 260);
  const chromaGain = (rgb: LinearRgb, mode: 'vibrance' | 'saturate' | 'desaturate', strength = 1) =>
    oklch(spongeLinear(rgb, { mode, strength, weight: 1 })).C / oklch(rgb).C;

  it('vibrance backs off in the skin window and boosts other hues more', () => {
    expect(chromaGain(skinTone, 'vibrance')).toBeCloseTo(1 + 0.35 * (1 - 0.06 / 0.25) ** 2, 3);
    expect(chromaGain(blue, 'vibrance')).toBeGreaterThan(chromaGain(skinTone, 'vibrance') * 1.2);
    expect(skinProtection(46)).toBeCloseTo(0.35, 12);
    expect(skinProtection(46 + 180)).toBeGreaterThan(0.999);
  });

  it('vibrance leaves already vivid colours nearly alone and low-chroma colours the most room', () => {
    const vivid = fromOklch(0.6, 0.2, 260);
    const dull = fromOklch(0.6, 0.03, 260);
    expect(chromaGain(vivid, 'vibrance')).toBeLessThan(1.05);
    expect(chromaGain(dull, 'vibrance')).toBeGreaterThan(1.5);
  });

  it('holds lightness and hue, and stays in gamut', () => {
    for (const mode of ['vibrance', 'saturate', 'desaturate'] as const) {
      const out = spongeLinear(blue, { mode, strength: 0.8, weight: 1 });
      expect(inUnitCube(out)).toBe(true);
      expect(oklch(out).L).toBeCloseTo(oklch(blue).L, 5);
      expect(hueDrift(blue, out)).toBeLessThan(0.01);
    }
    const vividRed = { r: 0.9, g: 0.02, b: 0.02 };
    const saturated = spongeLinear(vividRed, { mode: 'saturate', strength: 1, weight: 1 });
    expect(inUnitCube(saturated)).toBe(true);
    // Past the gamut the clip clamps, within a drift bound: hue moves by at most asin(0.05) degrees.
    expect(hueDrift(vividRed, saturated)).toBeLessThan(CLIP_HUE_BOUND_DEG);
  });

  it('desaturate at full strength goes to grey; a grey is untouched by every mode', () => {
    const grey = spongeLinear(blue, { mode: 'desaturate', strength: 1, weight: 1 });
    expect(Math.abs(grey.r - grey.g)).toBeLessThan(1e-4);
    expect(Math.abs(grey.g - grey.b)).toBeLessThan(1e-4);
    const neutral = { r: 0.3, g: 0.3, b: 0.3 };
    for (const mode of ['vibrance', 'saturate', 'desaturate'] as const) {
      expect(spongeLinear(neutral, { mode, strength: 1, weight: 1 })).toBe(neutral);
    }
  });

  it('zero weight or strength returns the same object', () => {
    expect(spongeLinear(blue, { mode: 'vibrance', strength: 1, weight: 0 })).toBe(blue);
    expect(spongeLinear(blue, { mode: 'vibrance', strength: 0, weight: 1 })).toBe(blue);
    expect(spongeLinear(blue, { mode: 'saturate', strength: NaN, weight: 1 })).toBe(blue);
  });
});

describe('applyToneToRgba8', () => {
  const skinBytes = [0xc2, 0x96, 0x82, 255];
  const buildImage = () => {
    const data = new Uint8ClampedArray([
      ...skinBytes, // 0: weight 0
      ...skinBytes, // 1: weight 1
      0x20,
      0x40,
      0x60,
      0, // 2: fully transparent, weight 1
      ...skinBytes, // 3: weight 0.5
      12,
      12,
      12,
      255, // 4: deep black-ish, highlights range, weight 1
    ]);
    return { data, size: { width: 5, height: 1 }, weights: new Float32Array([0, 1, 1, 0.5, 1]) };
  };

  it('leaves zero-weight, transparent and out-of-band pixels byte-identical and never writes alpha', () => {
    const { data, size, weights } = buildImage();
    const before = Array.from(data);
    applyToneToRgba8(data, size, weights, { kind: 'dodgeBurn', tool: 'dodge', range: 'highlights', exposureEV: 1.5 });
    expect(Array.from(data.slice(0, 4))).toEqual(before.slice(0, 4));
    expect(Array.from(data.slice(8, 12))).toEqual(before.slice(8, 12));
    expect(Array.from(data.slice(16, 20))).toEqual(before.slice(16, 20));
    for (let i = 3; i < data.length; i += 4) expect(data[i]).toBe(before[i]);
    expect(data[4]).toBeGreaterThan(before[4]!); // the skin pixel at weight 1 did brighten
  });

  it('brightens in proportion to the weight, keeping skin hue to within byte rounding', () => {
    const { data, size, weights } = buildImage();
    applyToneToRgba8(data, size, weights, { kind: 'dodgeBurn', tool: 'dodge', range: 'midtones', exposureEV: 1.5 });
    const full = data.slice(4, 8);
    const half = data.slice(12, 16);
    expect(full[1]).toBeGreaterThan(half[1]!);
    expect(half[1]).toBeGreaterThan(skinBytes[1]!);
    expect(hueDrift(SKIN, fromSrgb8(full[0]!, full[1]!, full[2]!))).toBeLessThan(2);
  });

  it('runs the sponge through the same path', () => {
    const data = new Uint8ClampedArray([90, 110, 150, 255]);
    applyToneToRgba8(data, { width: 1, height: 1 }, [1], { kind: 'sponge', mode: 'saturate', strength: 0.6 });
    expect(data[2]! - data[0]!).toBeGreaterThan(60);
    expect(data[3]).toBe(255);
  });

  it('never reads or writes past the buffer when the stated size is larger than the data', () => {
    const data = new Uint8ClampedArray([0xc2, 0x96, 0x82, 255, 0xc2, 0x96, 0x82, 255]);
    const weights = new Float32Array(1000).fill(1);
    expect(() =>
      applyToneToRgba8(data, { width: 1000, height: 1000 }, weights, {
        kind: 'dodgeBurn',
        tool: 'dodge',
        range: 'midtones',
        exposureEV: 1,
      })
    ).not.toThrow();
    expect(data.length).toBe(8);
    // Both pixels were processed and none was turned into NaN-as-zero.
    for (const o of [0, 4]) {
      expect(data[o]).toBeGreaterThan(0xc2);
      expect(data[o + 1]).toBeGreaterThan(0x96);
      expect(data[o + 2]).toBeGreaterThan(0x82);
      expect(data[o + 3]).toBe(255);
    }
  });

  it('stops at the end of the pixel buffer instead of walking the whole stated size', () => {
    const data = new Uint8ClampedArray([0xc2, 0x96, 0x82, 255, 0xc2, 0x96, 0x82, 255]);
    let highestIndexRead = -1;
    const weights = new Proxy({ length: 1_000_000 } as unknown as ArrayLike<number>, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          highestIndexRead = Math.max(highestIndexRead, Number(key));
          return 1;
        }
        return Reflect.get(target, key);
      },
    });
    applyToneToRgba8(data, { width: 1000, height: 1000 }, weights, {
      kind: 'dodgeBurn',
      tool: 'dodge',
      range: 'midtones',
      exposureEV: 1,
    });
    expect(highestIndexRead).toBe(1);
  });

  it('ignores a non-finite or negative size', () => {
    for (const size of [
      { width: NaN, height: 4 },
      { width: -3, height: 4 },
      { width: Infinity, height: 0 },
    ]) {
      const data = new Uint8ClampedArray(64).fill(100);
      applyToneToRgba8(data, size, new Float32Array(64).fill(1), { kind: 'sponge', mode: 'saturate', strength: 1 });
      expect(Array.from(data)).toEqual(new Array(64).fill(100));
    }
  });

  it('treats a weight field shorter than the size as zero weight instead of throwing', () => {
    const data = new Uint8ClampedArray(16).fill(100);
    expect(() =>
      applyToneToRgba8(data, { width: 2, height: 2 }, [0, 0], { kind: 'sponge', mode: 'saturate', strength: 1 })
    ).not.toThrow();
    expect(Array.from(data)).toEqual(new Array(16).fill(100));
  });
});

/**
 * Review finding PEMSG-509: a saturated-blue pixel at low stroke coverage jumped in chroma and
 * its linear luminance went UP under Burn. The sRGB gamut is not star-shaped around the grey
 * axis near the blue primary, so a bisection from the axis chose the wrong branch.
 */
describe('tone direction and continuity at the gamut boundary', () => {
  const corners: LinearRgb[] = [
    [0, 0, 1],
    [1, 0, 0],
    [0, 1, 0],
    [0, 1, 1],
    [1, 0, 1],
    [1, 1, 0],
    [0, 0.05, 1],
    [0.05, 0, 1],
    [0.02, 0.02, 0.9],
    [0, 0, 0.6],
    [0, 0, 0.3],
    [0.3, 0, 1],
    [0, 0.3, 1],
    [1, 0.2, 0],
    [0.9, 0.1, 0.05],
  ].map(([r, g, b]) => ({ r, g, b }));

  const ranges = ['shadows', 'midtones', 'highlights'] as const;
  const weights = Array.from({ length: 50 }, (_, i) => (i + 1) / 50);

  for (const tool of ['burn', 'dodge'] as const) {
    it(`${tool}: luminance moves the right way for every weight on boundary colours`, () => {
      const sign = tool === 'burn' ? -1 : 1;
      for (const rgb of corners) {
        const Y0 = linearLuminance(rgb);
        for (const range of ranges) {
          let previous = Y0;
          for (const weight of [0.001, 0.005, ...weights]) {
            const out = dodgeBurnLinear(rgb, { tool, range, exposureEV: 1.5, weight });
            const Y = linearLuminance(out);
            expect(sign * (Y - previous), `${tool} ${range} ${JSON.stringify(rgb)} w=${weight}`).toBeGreaterThanOrEqual(
              -1e-6
            );
            expect(inUnitCube(out)).toBe(true);
            previous = Y;
          }
        }
      }
    });

    it(`${tool}: the output is continuous in coverage near zero (no jump at the boundary)`, () => {
      for (const rgb of corners) {
        for (const range of ranges) {
          const a = dodgeBurnLinear(rgb, { tool, range, exposureEV: 1.5, weight: 0.001 });
          const labIn = linearRgbToOklab(rgb);
          const labOut = linearRgbToOklab(a);
          // 0.001 of a 1.5 stop edit is a ~0.1 % lightness move; chroma may not move more than that
          // by much more than the same order of magnitude.
          expect(
            Math.hypot(labOut.a - labIn.a, labOut.b - labIn.b),
            `${tool} ${range} ${JSON.stringify(rgb)}`
          ).toBeLessThan(0.01);
          expect(Math.abs(labOut.L - labIn.L)).toBeLessThan(0.01);
        }
      }
    });
  }

  it('negative control: the grey-axis bisection really does jump on the blue primary', () => {
    const blue = { r: 0, g: 0, b: 1 };
    const lab = linearRgbToOklab(blue);
    const k = 2 ** -0.0015;
    const L1 = lab.L * Math.cbrt(k);
    const scale = (L1 / lab.L) ** 0.35;
    const naive = gamutClipOklab(L1, lab.a * scale, lab.b * scale, 1);
    expect(linearLuminance(naive)).toBeGreaterThan(linearLuminance(blue) * 1.03);
  });
});

describe('spongeLinear at the gamut boundary', () => {
  const colours = [
    { r: 0, g: 0, b: 1 },
    { r: 0.02, g: 0.02, b: 0.9 },
    { r: 0.05, g: 0, b: 0.8 },
    { r: 1, g: 0, b: 0.05 },
    { r: 0, g: 1, b: 0 },
    { r: 0.8, g: 0.1, b: 0.1 },
  ];
  const modes = ['saturate', 'vibrance', 'desaturate'] as const;
  const maxStepJump = (rgb: { r: number; g: number; b: number }, mode: (typeof modes)[number]) => {
    let prev = spongeLinear(rgb, { mode, weight: 1, strength: 0 });
    let worst = 0;
    for (let strength = 0.01; strength <= 1.0001; strength += 0.01) {
      const out = spongeLinear(rgb, { mode, weight: 1, strength });
      worst = Math.max(worst, Math.hypot(out.r - prev.r, out.g - prev.g, out.b - prev.b));
      prev = out;
    }
    return worst;
  };

  for (const mode of modes) {
    it(`${mode}: is continuous in strength on boundary colours and stays in gamut`, () => {
      for (const rgb of colours) {
        expect(maxStepJump(rgb, mode), `${mode} ${JSON.stringify(rgb)}`).toBeLessThan(0.03);
        for (const strength of [0.25, 0.5, 1]) {
          const out = spongeLinear(rgb, { mode, weight: 1, strength });
          for (const c of [out.r, out.g, out.b]) {
            expect(c).toBeGreaterThanOrEqual(0);
            expect(c).toBeLessThanOrEqual(1);
          }
        }
      }
    });
  }

  it('negative control: the grey-axis clip jumps on the blue primary when saturating', () => {
    const blue = { r: 0, g: 0, b: 1 };
    const lab = linearRgbToOklab(blue);
    let prev = blue;
    let worst = 0;
    for (let amount = 0.01; amount <= 1.0001; amount += 0.01) {
      const out = gamutClipOklab(lab.L, lab.a * (1 + amount), lab.b * (1 + amount), 1);
      worst = Math.max(worst, Math.hypot(out.r - prev.r, out.g - prev.g, out.b - prev.b));
      prev = out;
    }
    expect(worst).toBeGreaterThan(0.1);
  });

  it('negative control: a hue-exact anchored clip sticks on the blue primary when desaturating', () => {
    const lab = linearRgbToOklab({ r: 0, g: 0, b: 1 });
    const stuck = gamutClipOklab(lab.L, lab.a * 0.88, lab.b * 0.88, 1, lab);
    const walked = gamutClipChromaScale(lab, 0.88);
    expect(stuck.b).toBeGreaterThan(0.99);
    expect(walked.b).toBeLessThan(0.9);
  });

  it('a mild desaturation of the blue primary actually moves it', () => {
    const out = spongeLinear({ r: 0, g: 0, b: 1 }, { mode: 'desaturate', weight: 1, strength: 0.3 });
    expect(out.b).toBeLessThan(0.7);
    expect(out.g).toBeGreaterThan(0.03);
  });
});

describe('protected dodge on saturated colours', () => {
  const dodge = (rgb: LinearRgb, range: 'shadows' | 'midtones' | 'highlights', weight = 1, exposureEV = 2) =>
    dodgeBurnLinear(rgb, { tool: 'dodge', range, exposureEV, weight });
  const inCube = (c: LinearRgb) => [c.r, c.g, c.b].every((v) => v >= 0 && v <= 1);

  // [colour, the range that actually covers its lightness]
  const primaries: Array<[LinearRgb, 'midtones' | 'highlights']> = [
    [{ r: 1, g: 0, b: 0 }, 'midtones'],
    [{ r: 0, g: 0, b: 1 }, 'midtones'],
    [fromSrgb8(100, 150, 255), 'midtones'],
    [{ r: 0, g: 1, b: 0 }, 'highlights'],
    [{ r: 1, g: 1, b: 0 }, 'highlights'],
    [{ r: 0, g: 1, b: 1 }, 'highlights'],
  ];

  it('strictly lightens every saturated primary instead of leaving it unchanged', () => {
    for (const [rgb, range] of primaries) {
      const out = dodge(rgb, range);
      expect(inCube(out), JSON.stringify(rgb)).toBe(true);
      expect(linearLuminance(out) - linearLuminance(rgb), JSON.stringify(rgb)).toBeGreaterThan(0.03);
    }
  });

  it('keeps the hue while it gives up chroma', () => {
    for (const [rgb, range] of primaries) {
      const before = oklabToOklch(linearRgbToOklab(rgb));
      const after = oklabToOklch(linearRgbToOklab(dodge(rgb, range)));
      expect(after.C, JSON.stringify(rgb)).toBeLessThanOrEqual(before.C + 1e-6);
      if (after.C > 0.03) expect(angleDiffDeg(before.h, after.h), JSON.stringify(rgb)).toBeLessThan(6);
    }
  });

  it('negative control: an anchored clip leaves a saturated red exactly where it was', () => {
    const red = { r: 1, g: 0, b: 0 };
    const lab = linearRgbToOklab(red);
    const out = gamutClipOklab(lab.L * 1.4, lab.a * 1.2, lab.b * 1.2, 1, lab);
    expect(linearLuminance(out) - linearLuminance(red)).toBeLessThan(1e-3);
  });

  it('changes the bytes of a saturated pixel through the adapter, and never touches alpha', () => {
    for (const [r, g, b] of [
      [255, 0, 0],
      [0, 0, 255],
      [100, 150, 255],
    ]) {
      const data = new Uint8ClampedArray([r!, g!, b!, 200]);
      applyToneToRgba8(data, { width: 1, height: 1 }, [1], {
        kind: 'dodgeBurn',
        tool: 'dodge',
        range: 'midtones',
        exposureEV: 2,
      });
      expect(Array.from(data.slice(0, 3)), `${r},${g},${b}`).not.toEqual([r, g, b]);
      expect(data[3]).toBe(200);
    }
  });

  it('is continuous in coverage at the gamut corners, down to a vanishing edit', () => {
    const corners: LinearRgb[] = [
      { r: 0, g: 0, b: 1 },
      { r: 0, g: 0, b: 0.6 },
      { r: 0, g: 0, b: 0.3 },
      { r: 1, g: 0, b: 0 },
      { r: 0, g: 1, b: 0 },
      { r: 1, g: 1, b: 0 },
      { r: 0, g: 1, b: 1 },
      { r: 1, g: 0, b: 1 },
      { r: 0.02, g: 0.02, b: 0.9 },
      { r: 0.3, g: 0, b: 1 },
    ];
    for (const rgb of corners) {
      for (const range of ['shadows', 'midtones', 'highlights'] as const) {
        const input = linearRgbToOklab(rgb);
        let previous = input;
        let worst = 0;
        for (let i = 0; i <= 600; i++) {
          const weight = Math.min(1, 1e-6 * 10 ** (i / 100));
          const lab = linearRgbToOklab(dodge(rgb, range, weight));
          worst = Math.max(worst, Math.hypot(lab.L - previous.L, lab.a - previous.a, lab.b - previous.b));
          previous = lab;
        }
        expect(worst, `${JSON.stringify(rgb)} ${range}`).toBeLessThan(0.015);
        const tiny = linearRgbToOklab(dodge(rgb, range, 1e-5));
        expect(Math.hypot(tiny.L - input.L, tiny.a - input.a, tiny.b - input.b)).toBeLessThan(0.005);
      }
    }
  });

  it('negative control: clipping at the target lightness alone jumps on the blue primary', () => {
    const lab = linearRgbToOklab({ r: 0, g: 0, b: 1 });
    const tiny = gamutClipAtLightness(lab.L + 0.0002, lab.a, lab.b, 1);
    const moved = linearRgbToOklab(tiny);
    expect(Math.hypot(moved.a - lab.a, moved.b - lab.b)).toBeGreaterThan(0.03);
  });

  it('never lowers luminance on the way up, for the saturated primaries', () => {
    for (const [rgb, range] of primaries) {
      let previous = linearLuminance(rgb);
      for (let i = 1; i <= 100; i++) {
        const y = linearLuminance(dodge(rgb, range, i / 100));
        expect(y, `${JSON.stringify(rgb)} w=${i / 100}`).toBeGreaterThanOrEqual(previous - 1e-6);
        previous = y;
      }
    }
  });
});

describe('pinned reference values', () => {
  it('matches the published Oklab coordinates of the sRGB primaries and white', () => {
    const cases: Array<[LinearRgb, number, number, number]> = [
      [{ r: 1, g: 0, b: 0 }, 0.62796, 0.22486, 0.12585],
      [{ r: 0, g: 1, b: 0 }, 0.86644, -0.23389, 0.1795],
      [{ r: 0, g: 0, b: 1 }, 0.45201, -0.03246, -0.31153],
      [{ r: 1, g: 1, b: 1 }, 1, 0, 0],
    ];
    for (const [rgb, L, a, b] of cases) {
      const lab = linearRgbToOklab(rgb);
      expect(lab.L).toBeCloseTo(L, 4);
      expect(lab.a).toBeCloseTo(a, 4);
      expect(lab.b).toBeCloseTo(b, 4);
    }
  });

  it('matches the IEC 61966-2-1 sRGB curve at pinned bytes', () => {
    expect(srgb8ToLinear(0)).toBe(0);
    expect(srgb8ToLinear(255)).toBeCloseTo(1, 12);
    expect(srgb8ToLinear(128)).toBeCloseTo(0.215861, 5);
    expect(srgb8ToLinear(10)).toBeCloseTo(0.003035, 6);
    expect(srgb8ToLinear(188)).toBeCloseTo(0.502886, 5);
    expect(linearToSrgb8(0.215861)).toBe(128);
  });
});

describe('dodge and burn are monotone in the input tone', () => {
  const ramp = (
    tool: 'dodge' | 'burn',
    range: 'shadows' | 'midtones' | 'highlights',
    exposureEV: number,
    weight = 1
  ) => {
    const out: number[] = [];
    for (let v = 0; v <= 255; v++) {
      const c = srgb8ToLinear(v);
      out.push(linearLuminance(dodgeBurnLinear({ r: c, g: c, b: c }, { tool, range, exposureEV, weight })));
    }
    return out;
  };

  it('never lets a brighter grey come out darker than a dimmer one, at any exposure and range', () => {
    for (const tool of ['dodge', 'burn'] as const) {
      for (const range of ['shadows', 'midtones', 'highlights'] as const) {
        for (const ev of [0.25, 0.5, 1, 1.3, 1.5, 1.75, 2]) {
          for (const weight of [1, 0.5]) {
            const y = ramp(tool, range, ev, weight);
            for (let i = 1; i < y.length; i++) {
              expect(y[i]!, `${tool} ${range} ev=${ev} w=${weight} @${i}`).toBeGreaterThanOrEqual(y[i - 1]! - 1e-9);
            }
          }
        }
      }
    }
  });

  it('negative control: the unmodified band reverses the order at high exposure', () => {
    // The pre-fix transfer, rebuilt here: stops = EV * band(L) with the plain tonal weight.
    let reversals = 0;
    let previous = 0;
    for (let v = 0; v <= 255; v++) {
      const c = srgb8ToLinear(v);
      const lab = linearRgbToOklab({ r: c, g: c, b: c });
      const band = tonalRangeWeights(lab.L).midtones;
      const out = linearLuminance(exposeLinearRgb({ r: c, g: c, b: c }, 2 * band));
      if (out < previous - 1e-9) reversals++;
      previous = out;
    }
    expect(reversals).toBeGreaterThan(10);
  });

  it('leaves a low exposure untouched by the tilt: the plain band still decides the stops', () => {
    for (const v of [30, 90, 128, 180, 230]) {
      const c = srgb8ToLinear(v);
      const lab = linearRgbToOklab({ r: c, g: c, b: c });
      const plain = exposeLinearRgb({ r: c, g: c, b: c }, 0.5 * tonalRangeWeights(lab.L).midtones);
      const actual = dodgeBurnLinear(
        { r: c, g: c, b: c },
        { tool: 'dodge', range: 'midtones', exposureEV: 0.5, weight: 1 }
      );
      expect(actual.g, `grey ${v}`).toBeCloseTo(plain.g, 3);
    }
  });
});

describe('a soft brush edge on saturated colours', () => {
  const dodge = (rgb: LinearRgb, range: 'midtones' | 'highlights', weight: number, exposureEV = 2) =>
    dodgeBurnLinear(rgb, { tool: 'dodge', range, exposureEV, weight });

  it('fades in smoothly instead of jumping: every channel moves in proportion to the coverage', () => {
    const cases: Array<[LinearRgb, 'midtones' | 'highlights']> = [
      [{ r: 0, g: 1, b: 0 }, 'highlights'],
      [{ r: 1, g: 0.78, b: 0 }, 'highlights'],
      [{ r: 0, g: 0, b: 1 }, 'midtones'],
      [{ r: 1, g: 0, b: 0 }, 'midtones'],
    ];
    for (const [rgb, range] of cases) {
      const full = dodge(rgb, range, 1);
      for (const weight of [0.005, 0.02, 0.1, 0.5]) {
        const out = dodge(rgb, range, weight);
        for (const key of ['r', 'g', 'b'] as const) {
          expect(out[key] - rgb[key], `${JSON.stringify(rgb)} ${key} w=${weight}`).toBeCloseTo(
            (full[key] - rgb[key]) * weight,
            9
          );
        }
      }
    }
  });

  it('keeps blue from dipping below its starting value on the way to full coverage', () => {
    const blue = { r: 0, g: 0, b: 1 };
    let previousB = 1;
    for (let w = 0.02; w <= 1.0001; w += 0.02) {
      const b = dodge(blue, 'midtones', w, 1.5).b;
      expect(b).toBeLessThanOrEqual(1 + 1e-12);
      expect(b).toBeGreaterThanOrEqual(0.0);
      expect(b).toBeLessThanOrEqual(previousB + 1e-12);
      previousB = b;
    }
  });
});

describe('pinned exposure scale and tonal bands', () => {
  it('Exposure 100 is 2 EV and Exposure 50 is 1 EV on a mid grey, through the grey axis', () => {
    // Plain 18 % grey, scene-referred so the shoulder does not enter: the gain is exactly 2^(EV * band).
    const grey = { r: 0.18, g: 0.18, b: 0.18 };
    const band = tonalRangeWeights(linearRgbToOklab(grey).L).midtones;
    for (const ev of [1, 2]) {
      const out = dodgeBurnLinear(grey, {
        tool: 'dodge',
        range: 'midtones',
        exposureEV: ev,
        weight: 1,
        sceneReferred: true,
      });
      expect(out.g / 0.18).toBeCloseTo(2 ** (ev * band), 2);
    }
  });

  it('the three bands cover the lightness axis with the stated widths', () => {
    expect(tonalRangeWeights(0.1).shadows).toBeCloseTo(1, 12);
    expect(tonalRangeWeights(0.15).shadows).toBeCloseTo(1, 12);
    expect(tonalRangeWeights(0.55).shadows).toBeCloseTo(0, 12);
    expect(tonalRangeWeights(0.45).highlights).toBeCloseTo(0, 12);
    expect(tonalRangeWeights(0.88).highlights).toBeCloseTo(1, 12);
    expect(tonalRangeWeights(0.665).highlights).toBeCloseTo(0.25, 6);
    expect(tonalRangeWeights(0.35).shadows).toBeCloseTo(0.25, 6);
  });
});

describe('near-neutral colours keep their faint hue', () => {
  it('a barely tinted grey stays tinted, in the same direction, through a dodge', () => {
    const tinted = { r: 0.3, g: 0.3, b: 0.3012 };
    const before = oklabToOklch(linearRgbToOklab(tinted));
    expect(before.C).toBeGreaterThan(1e-4);
    expect(before.C).toBeLessThan(5e-3);
    const out = dodgeBurnLinear(tinted, { tool: 'dodge', range: 'midtones', exposureEV: 1, weight: 1 });
    const after = oklabToOklch(linearRgbToOklab(out));
    expect(after.C).toBeGreaterThan(1e-4);
    expect(angleDiffDeg(before.h, after.h)).toBeLessThan(8);
  });
});

describe('applyToneToRgba8 is the per-pixel rule, nothing more', () => {
  it('is byte-identical to dodgeBurnLinear plus rounding over a large mixed image', () => {
    let seed = 7;
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    const width = 300;
    const height = 300;
    const data = new Uint8ClampedArray(width * height * 4);
    const weights = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) {
      // Every fourth pixel repeats an earlier colour, so the image has repeats as well as new colours.
      const source = i % 4 === 3 && i >= 4 ? (i - 3) * 4 : i * 4;
      for (let c = 0; c < 3; c++) data[i * 4 + c] = source < i * 4 ? data[source + c]! : Math.floor(random() * 256);
      data[i * 4 + 3] = i % 97 === 0 ? 0 : 255;
      weights[i] = i % 5 === 0 ? 0 : i % 3 === 0 ? 1 : random();
    }
    for (const operation of [
      { kind: 'dodgeBurn', tool: 'dodge', range: 'midtones', exposureEV: 1.7 },
      { kind: 'dodgeBurn', tool: 'burn', range: 'highlights', exposureEV: 0.9 },
    ] as const) {
      const cached = new Uint8ClampedArray(data);
      applyToneToRgba8(cached, { width, height }, weights, operation);
      const reference = new Uint8ClampedArray(data);
      for (let i = 0; i < width * height; i++) {
        const o = i * 4;
        if (!(weights[i]! > 0) || data[o + 3] === 0) continue;
        const next = dodgeBurnLinear(
          { r: srgb8ToLinear(data[o]!), g: srgb8ToLinear(data[o + 1]!), b: srgb8ToLinear(data[o + 2]!) },
          { ...operation, weight: weights[i]! }
        );
        reference[o] = linearToSrgb8(next.r);
        reference[o + 1] = linearToSrgb8(next.g);
        reference[o + 2] = linearToSrgb8(next.b);
      }
      expect(Array.from(cached)).toEqual(Array.from(reference));
    }
  });
});

describe('a dodge never darkens, white included (independent review PEMSG-659)', () => {
  const ranges = ['shadows', 'midtones', 'highlights'] as const;
  const exposures = [0.02, 0.1, 0.5, 1, 2];
  const whites: LinearRgb[] = [
    { r: 1, g: 1, b: 1 },
    fromSrgb8(255, 255, 254),
    fromSrgb8(254, 254, 254),
    fromSrgb8(250, 250, 250),
  ];

  it.each(whites.map((rgb, i) => [i, rgb] as const))('white-ish pixel %i keeps or raises luminance', (_i, rgb) => {
    for (const range of ranges) {
      for (const exposureEV of exposures) {
        const out = dodgeBurnLinear(rgb, { tool: 'dodge', range, exposureEV, weight: 1 });
        expect(linearLuminance(out)).toBeGreaterThanOrEqual(linearLuminance(rgb));
        expect(out.r).toBeLessThanOrEqual(1);
        expect(out.g).toBeLessThanOrEqual(1);
        expect(out.b).toBeLessThanOrEqual(1);
      }
    }
  });

  it('pure white is returned exactly, at any opacity', () => {
    const white = { r: 1, g: 1, b: 1 };
    for (const weight of [0.25, 1]) {
      const out = dodgeBurnLinear(white, { tool: 'dodge', range: 'highlights', exposureEV: 0.02, weight });
      expect(out).toEqual(white);
    }
  });
});

describe('spongeLinear near a gamut rail (independent review of the Sponge)', () => {
  const modes = ['saturate', 'vibrance'] as const;
  const chromaOf = (rgb: LinearRgb) => oklch(rgb).C;
  // Colours with a channel at or near 0: the hue ray leaves the gamut almost at once.
  const nearRail = [
    fromSrgb8(2, 32, 96),
    fromSrgb8(1, 32, 96),
    fromSrgb8(0, 32, 96),
    fromSrgb8(0, 2, 16),
    fromSrgb8(16, 8, 0),
    fromSrgb8(16, 2, 1),
    fromSrgb8(96, 16, 2),
    fromSrgb8(0, 0, 255),
    fromSrgb8(255, 0, 0),
    fromSrgb8(0, 255, 0),
    fromSrgb8(230, 40, 20),
    fromSrgb8(20, 200, 10),
  ];
  const strengths = Array.from({ length: 41 }, (_, i) => i / 40);

  /** The clip this module shipped with: clamp a hair outside, else the hue-exact anchored clip. */
  const shippedClip = (rgb: LinearRgb, factor: number): LinearRgb => {
    const lab = linearRgbToOklab(rgb);
    const target = { L: lab.L, a: lab.a * factor, b: lab.b * factor };
    const direct = oklabToLinearRgb(target);
    const hair = 2e-3;
    if ([direct.r, direct.g, direct.b].every((v) => v >= -hair && v <= 1 + hair)) {
      return {
        r: Math.min(1, Math.max(0, direct.r)),
        g: Math.min(1, Math.max(0, direct.g)),
        b: Math.min(1, Math.max(0, direct.b)),
      };
    }
    return gamutClipOklab(target.L, target.a, target.b, 1, lab);
  };

  for (const mode of modes) {
    it(`${mode}: a stronger stroke is never less saturated than a gentler one`, () => {
      for (const rgb of nearRail) {
        let prev = chromaOf(rgb);
        for (const strength of strengths) {
          const out = spongeLinear(rgb, { mode, weight: 1, strength });
          const chroma = chromaOf(out);
          expect(chroma, `${mode} ${JSON.stringify(rgb)} at ${strength}`).toBeGreaterThanOrEqual(prev - 1e-3);
          prev = chroma;
        }
      }
    });

    it(`${mode}: never leaves a pixel less saturated than it found it, and stays in gamut`, () => {
      const levels = [0, 3, 12, 40, 90, 140, 200, 255];
      for (const r of levels) {
        for (const g of levels) {
          for (const b of levels) {
            const rgb = fromSrgb8(r, g, b);
            for (const strength of [0.3, 1]) {
              const out = spongeLinear(rgb, { mode, weight: 1, strength });
              expect(chromaOf(out), `${r},${g},${b} at ${strength}`).toBeGreaterThanOrEqual(chromaOf(rgb) - 1e-6);
              expect(inUnitCube(out), `${r},${g},${b} at ${strength}`).toBe(true);
            }
          }
        }
      }
    });
  }

  it('a strong stroke plateaus: past the point the clip stops, every strength gives one colour', () => {
    const rgb = fromSrgb8(1, 32, 96);
    const a = spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 0.8 });
    const b = spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 1 });
    expect(Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b)).toBeLessThan(1e-9);
  });

  it('hue and lightness stay within the clip bound on dark colours (a fixed tolerance rotated shadows)', () => {
    for (const rgb of [
      fromSrgb8(16, 8, 0),
      fromSrgb8(16, 2, 1),
      fromSrgb8(8, 4, 0),
      fromSrgb8(96, 16, 2),
      fromSrgb8(0, 2, 16),
    ]) {
      for (const mode of modes) {
        for (const strength of [0.25, 0.5, 1]) {
          const out = spongeLinear(rgb, { mode, weight: 1, strength });
          expect(hueDrift(rgb, out), `${mode} ${JSON.stringify(rgb)} at ${strength}`).toBeLessThan(CLIP_HUE_BOUND_DEG);
          expect(Math.abs(oklch(out).L - oklch(rgb).L)).toBeLessThan(0.02);
        }
      }
    }
  });

  it('negative control: the shipped clip rotated a dark brown by more than 20 degrees', () => {
    const rgb = fromSrgb8(16, 8, 0);
    expect(hueDrift(rgb, shippedClip(rgb, 2))).toBeGreaterThan(20);
    expect(hueDrift(rgb, spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 1 }))).toBeLessThan(
      CLIP_HUE_BOUND_DEG
    );
  });

  it('negative control: the shipped clip made a dark blue LESS saturated as the stroke got stronger', () => {
    const rgb = fromSrgb8(2, 32, 96);
    const gentle = chromaOf(shippedClip(rgb, 1.35));
    const strong = chromaOf(shippedClip(rgb, 1.45));
    expect(strong).toBeLessThan(gentle - 0.02);
    const gentleNow = chromaOf(spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 0.35 }));
    const strongNow = chromaOf(spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 0.45 }));
    expect(strongNow).toBeGreaterThanOrEqual(gentleNow);
  });

  it('negative control: a hue-exact clip leaves a near-rail dark blue almost unchanged at full strength', () => {
    const rgb = fromSrgb8(2, 32, 96);
    const lab = linearRgbToOklab(rgb);
    const exact = gamutClipOklab(lab.L, lab.a * 2, lab.b * 2, 1, lab);
    expect(chromaOf(exact) / chromaOf(rgb)).toBeLessThan(1.1);
    expect(chromaOf(spongeLinear(rgb, { mode: 'saturate', weight: 1, strength: 1 })) / chromaOf(rgb)).toBeGreaterThan(
      1.3
    );
  });
});

describe('spongeLinear avoidClipping: Adobe Vibrance, "minimize clipping"', () => {
  const levels = [0, 3, 12, 40, 90, 140, 200, 255];
  const nearRail = [
    fromSrgb8(2, 32, 96),
    fromSrgb8(0, 2, 16),
    fromSrgb8(16, 8, 0),
    fromSrgb8(230, 40, 20),
    fromSrgb8(20, 200, 10),
    fromSrgb8(255, 0, 0),
    fromSrgb8(0, 0, 255),
  ];
  const guarded = (rgb: LinearRgb, strength: number) =>
    spongeLinear(rgb, { mode: 'saturate', weight: 1, strength, avoidClipping: true });
  const plain = (rgb: LinearRgb, strength: number) => spongeLinear(rgb, { mode: 'saturate', weight: 1, strength });

  it('never clamps: hue and lightness are exact and the colour stays in gamut', () => {
    for (const r of levels) {
      for (const g of levels) {
        for (const b of levels) {
          const rgb = fromSrgb8(r, g, b);
          if (oklch(rgb).C < 0.02) continue; // hue of a near-grey is noise
          for (const strength of [0.3, 1]) {
            const out = guarded(rgb, strength);
            expect(inUnitCube(out), `${r},${g},${b} at ${strength}`).toBe(true);
            expect(hueDrift(rgb, out), `${r},${g},${b} at ${strength}`).toBeLessThan(0.05);
            expect(Math.abs(oklch(out).L - oklch(rgb).L)).toBeLessThan(1e-4);
          }
        }
      }
    }
  });

  it('never adds chroma over plain Saturate, never loses it, and rises with strength', () => {
    for (const rgb of nearRail) {
      let prev = oklch(rgb).C;
      for (let strength = 0.05; strength <= 1.0001; strength += 0.05) {
        const chroma = oklch(guarded(rgb, strength)).C;
        expect(chroma, `${JSON.stringify(rgb)} at ${strength}`).toBeGreaterThanOrEqual(prev - 1e-6);
        expect(chroma).toBeLessThanOrEqual(oklch(plain(rgb, strength)).C + 1e-6);
        prev = chroma;
      }
    }
  });

  it('a pixel already on a rail does not move: Vibrance refuses to clip rather than discard', () => {
    for (const rgb of [fromSrgb8(255, 0, 0), fromSrgb8(0, 0, 255), fromSrgb8(0, 255, 0)]) {
      expect(oklch(guarded(rgb, 1)).C / oklch(rgb).C).toBeLessThan(1.005);
    }
  });

  it('is inert for Desaturate and for colours that have room', () => {
    const room = fromOklch(0.6, 0.05, 260);
    expect(guarded(room, 1)).toEqual(plain(room, 1));
    // Mild strengths matter: the blue primary's hue ray bows out of gamut just below its own chroma.
    for (const rgb of nearRail) {
      for (const strength of [0.05, 0.12, 0.3, 0.8]) {
        const flagged = spongeLinear(rgb, { mode: 'desaturate', weight: 1, strength, avoidClipping: true });
        expect(flagged, `${JSON.stringify(rgb)} at ${strength}`).toEqual(
          spongeLinear(rgb, { mode: 'desaturate', weight: 1, strength })
        );
      }
    }
  });

  it('negative control: without the flag a near-rail dark blue is clamped and gains far more chroma', () => {
    const rgb = fromSrgb8(2, 32, 96);
    expect(oklch(plain(rgb, 1)).C / oklch(rgb).C).toBeGreaterThan(1.25);
    expect(oklch(guarded(rgb, 1)).C / oklch(rgb).C).toBeLessThan(1.1);
    expect(hueDrift(rgb, plain(rgb, 1))).toBeGreaterThan(1);
  });
});
