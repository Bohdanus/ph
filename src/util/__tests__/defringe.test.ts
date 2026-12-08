import { describe, expect, it } from 'vitest';

import {
  DEFRINGE_GREEN_HUE,
  DEFRINGE_PURPLE_HUE,
  defringeLikelihood,
  defringeLinear,
  defringeRgba8,
  linearToOklab,
  oklabHueDegrees,
  oklabToLinear,
  smoothstep,
  type LinearRgbaImage,
} from '../defringe.ts';

type Rgb = readonly [number, number, number];

const SKY: Rgb = [0.95, 0.95, 0.95];
const BRANCH: Rgb = [0.05, 0.035, 0.02];
const MAGENTA: Rgb = [0.85, 0.35, 0.9];
const GREEN: Rgb = [0.35, 0.8, 0.3];

function makeImage(width: number, height: number, pixel: (x: number, y: number) => readonly number[]): LinearRgbaImage {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      data.set([p[0], p[1], p[2], p[3] ?? 1], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

const chromaOf = (data: Float32Array, index: number): number => {
  const lab = linearToOklab(data[index * 4], data[index * 4 + 1], data[index * 4 + 2]);
  return Math.hypot(lab.a, lab.b);
};

const hueOf = (data: Float32Array, index: number): number => {
  const lab = linearToOklab(data[index * 4], data[index * 4 + 1], data[index * 4 + 2]);
  return oklabHueDegrees(lab.a, lab.b);
};

const hueDelta = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** A vertical dark branch with a 3 px magenta fringe on its left and a 3 px green one on its right. */
const WIDTH = 48;
const HEIGHT = 24;
const MAGENTA_COLUMNS = [17, 18, 19];
const GREEN_COLUMNS = [24, 25, 26];
const branchScene = (core: Rgb = BRANCH): LinearRgbaImage =>
  makeImage(WIDTH, HEIGHT, (x) => {
    if (MAGENTA_COLUMNS.includes(x)) return MAGENTA;
    if (GREEN_COLUMNS.includes(x)) return GREEN;
    if (x >= 20 && x <= 23) return core;
    return SKY;
  });

const fringeIndices = (columns: number[], rows: number[]): number[] =>
  rows.flatMap((y) => columns.map((x) => y * WIDTH + x));
const MIDDLE_ROWS = [8, 9, 10, 11, 12, 13, 14, 15];

const meanChroma = (data: Float32Array, indices: number[]): number =>
  indices.reduce((sum, i) => sum + chromaOf(data, i), 0) / indices.length;

describe('colour helpers', () => {
  it('smoothstep clamps, is monotone and maps NaN to 0', () => {
    expect(smoothstep(0.2, 0.6, 0.1)).toBe(0);
    expect(smoothstep(0.2, 0.6, 0.9)).toBe(1);
    expect(smoothstep(0.2, 0.6, 0.4)).toBeCloseTo(0.5, 12);
    expect(smoothstep(0.2, 0.6, Number.NaN)).toBe(0);
    let last = -1;
    for (let x = 0; x <= 1; x += 0.05) {
      const v = smoothstep(0, 1, x);
      expect(v).toBeGreaterThanOrEqual(last);
      last = v;
    }
  });

  it('Oklab round-trips linear RGB and puts white at L=1, a=b=0', () => {
    for (const rgb of [SKY, BRANCH, MAGENTA, GREEN, [1, 1, 1], [0.2, 0.5, 0.7]] as Rgb[]) {
      const lab = linearToOklab(...rgb);
      const back = oklabToLinear(lab.L, lab.a, lab.b);
      for (let c = 0; c < 3; c++) expect(back[c]).toBeCloseTo(rgb[c], 5);
    }
    const white = linearToOklab(1, 1, 1);
    expect(white.L).toBeCloseTo(1, 4);
    expect(Math.hypot(white.a, white.b)).toBeLessThan(1e-4);
  });

  it('the fixtures sit inside the spec hue windows', () => {
    const magenta = linearToOklab(...MAGENTA);
    const green = linearToOklab(...GREEN);
    expect(hueDelta(oklabHueDegrees(magenta.a, magenta.b), DEFRINGE_PURPLE_HUE)).toBeLessThan(38);
    expect(hueDelta(oklabHueDegrees(green.a, green.b), DEFRINGE_GREEN_HUE)).toBeLessThan(35);
  });
});

describe('acceptance gate 4: selective defringe specificity', () => {
  it('drops branch fringe chroma by more than 85% (purple = 1, green = 1)', () => {
    const image = branchScene();
    const out = defringeLinear(image, { purpleAmount: 1, greenAmount: 1 });
    const fringe = [...fringeIndices(MAGENTA_COLUMNS, MIDDLE_ROWS), ...fringeIndices(GREEN_COLUMNS, MIDDLE_ROWS)];
    const before = meanChroma(image.data, fringe);
    const after = meanChroma(out, fringe);
    expect(before).toBeGreaterThan(0.1);
    expect(1 - after / before).toBeGreaterThan(0.85);
    // Per pixel as well, not only on average: no fringe pixel may keep more than 25% of its chroma.
    for (const i of fringe) expect(chromaOf(out, i) / chromaOf(image.data, i)).toBeLessThan(0.25);
  });

  it('leaves a solid purple and a solid green patch (L = 0.45, no specular neighbour) untouched', () => {
    for (const hue of [DEFRINGE_PURPLE_HUE, DEFRINGE_GREEN_HUE]) {
      const [r, g, b] = oklabToLinear(
        0.45,
        0.09 * Math.cos((hue * Math.PI) / 180),
        0.09 * Math.sin((hue * Math.PI) / 180)
      );
      expect(Math.min(r, g, b)).toBeGreaterThanOrEqual(0);
      const grey = 0.2;
      const image = makeImage(40, 40, (x, y) =>
        x >= 10 && x < 30 && y >= 10 && y < 30 ? [r, g, b] : [grey, grey, grey]
      );
      const out = defringeLinear(image, { purpleAmount: 1, greenAmount: 1 });
      const patchCentre = 20 * 40 + 20;
      const patchEdge = 10 * 40 + 10;
      for (const i of [patchCentre, patchEdge]) {
        expect(Math.abs(chromaOf(out, i) / chromaOf(image.data, i) - 1)).toBeLessThan(0.02);
      }
      // Stronger than the spec's 2%: nothing moves at all.
      expect(Array.from(out)).toEqual(Array.from(image.data));
    }
  });

  it('does not damage a LARGE purple object next to the bright sky: its edge stays purple', () => {
    const purple: Rgb = [0.3, 0.1, 0.45];
    const image = makeImage(48, 24, (x) => (x < 24 ? purple : SKY));
    const out = defringeLinear(image);
    for (const x of [21, 22, 23]) {
      const i = 12 * 48 + x;
      expect(chromaOf(out, i) / chromaOf(image.data, i)).toBeGreaterThan(0.7);
      expect(hueDelta(hueOf(out, i), hueOf(image.data, i))).toBeLessThan(15);
    }
  });
});

describe('fringe gate', () => {
  it('phiAxial is zero in the middle of a flat 3 px fringe unless dilated (spec-literal gap)', () => {
    const image = branchScene();
    const middle = 12 * WIDTH + 18; // centre of the magenta fringe
    const literal = defringeLikelihood(image, { axialRadius: 0 });
    const dilated = defringeLikelihood(image);
    expect(literal[middle]).toBe(0);
    expect(dilated[middle]).toBeGreaterThan(0.5);
    const outLiteral = defringeLinear(image, { axialRadius: 0 });
    expect(Array.from(outLiteral.subarray(middle * 4, middle * 4 + 3))).toEqual(
      Array.from(image.data.subarray(middle * 4, middle * 4 + 3))
    );
  });

  it('is exactly 0 away from edges and for neutral pixels, and stays within 0..1', () => {
    const image = branchScene();
    const gate = defringeLikelihood(image);
    for (let i = 0; i < gate.length; i++) {
      expect(gate[i]).toBeGreaterThanOrEqual(0);
      expect(gate[i]).toBeLessThanOrEqual(1);
    }
    expect(gate[12 * WIDTH + 2]).toBe(0); // sky far from the branch
    expect(gate[12 * WIDTH + 21]).toBe(0); // dark neutral branch core
  });

  it('ignores near-neutral pixels whose hue is numerically meaningless', () => {
    // A barely tinted grey (Oklab chroma ~0.003) sitting in the purple window beside a hard edge.
    const tint: Rgb = [0.3, 0.2985, 0.3];
    // The pixel sits between two real fringe pixels, so the dilated axial gate and the edge gate
    // both fire for it; only the chroma floor keeps it out.
    const image = makeImage(WIDTH, HEIGHT, (x) => {
      if (x === 18) return tint;
      if (x === 16 || x === 17 || x === 19) return MAGENTA;
      if (x >= 20 && x <= 23) return BRANCH;
      return SKY;
    });
    const lab = linearToOklab(...tint);
    expect(Math.hypot(lab.a, lab.b)).toBeLessThan(0.01);
    expect(hueDelta(oklabHueDegrees(lab.a, lab.b), DEFRINGE_PURPLE_HUE)).toBeLessThan(38);
    const gate = defringeLikelihood(image);
    expect(gate[12 * WIDTH + 17]).toBeGreaterThan(0.5); // neighbours are fringe, so the scene is live
    expect(gate[12 * WIDTH + 18]).toBe(0);
  });

  it('purpleAmount and greenAmount are independent lobes', () => {
    const image = branchScene();
    const purpleOnly = defringeLinear(image, { purpleAmount: 1, greenAmount: 0 });
    const greenOnly = defringeLinear(image, { purpleAmount: 0, greenAmount: 1 });
    const magenta = fringeIndices(MAGENTA_COLUMNS, MIDDLE_ROWS);
    const green = fringeIndices(GREEN_COLUMNS, MIDDLE_ROWS);
    expect(meanChroma(purpleOnly, magenta) / meanChroma(image.data, magenta)).toBeLessThan(0.15);
    expect(meanChroma(purpleOnly, green) / meanChroma(image.data, green)).toBeCloseTo(1, 6);
    expect(meanChroma(greenOnly, green) / meanChroma(image.data, green)).toBeLessThan(0.15);
    expect(meanChroma(greenOnly, magenta) / meanChroma(image.data, magenta)).toBeCloseTo(1, 6);
    const none = defringeLinear(image, { purpleAmount: 0, greenAmount: 0 });
    expect(Array.from(none)).toEqual(Array.from(image.data));
  });

  it('attenuates by alpha: a translucent rim is not corrected, an opaque one is (spec 6.3)', () => {
    const at = (alpha: number): number => {
      const image = makeImage(WIDTH, HEIGHT, (x) => {
        if (MAGENTA_COLUMNS.includes(x)) return [...MAGENTA, alpha];
        if (x >= 20 && x <= 23) return BRANCH;
        return SKY;
      });
      return defringeLikelihood(image)[12 * WIDTH + 18];
    };
    expect(at(0.01)).toBe(0);
    expect(at(0.05)).toBeLessThan(0.1 * at(1));
    expect(at(1)).toBeGreaterThan(0.5);
    expect(at(0.5)).toBeCloseTo(at(1), 6);
  });
});

describe('chroma replacement, not desaturation', () => {
  it('carries the neighbouring hair colour into the fringe instead of leaving grey', () => {
    const hair: Rgb = [0.75, 0.55, 0.2]; // blond
    const image = makeImage(WIDTH, HEIGHT, (x) => {
      if (MAGENTA_COLUMNS.includes(x)) return MAGENTA;
      if (x >= 20 && x <= 30) return hair;
      return SKY;
    });
    const out = defringeLinear(image);
    const i = 12 * WIDTH + 19; // fringe pixel touching the hair
    const hairChroma = chromaOf(image.data, 12 * WIDTH + 25);
    expect(chromaOf(out, i)).toBeGreaterThan(0.2 * hairChroma);
    expect(hueDelta(hueOf(out, i), hueOf(image.data, 12 * WIDTH + 25))).toBeLessThan(35);
    expect(chromaOf(out, i)).toBeLessThan(chromaOf(image.data, i));
  });

  it('keeps lightness: Oklab L of every pixel is unchanged by the correction', () => {
    const image = branchScene();
    const out = defringeLinear(image);
    for (let i = 0; i < WIDTH * HEIGHT; i++) {
      const before = linearToOklab(image.data[i * 4], image.data[i * 4 + 1], image.data[i * 4 + 2]).L;
      const after = linearToOklab(out[i * 4], out[i * 4 + 1], out[i * 4 + 2]).L;
      // A pixel clamped at 0 may shift L a little; everything else is exact.
      expect(Math.abs(after - before)).toBeLessThan(0.03);
    }
  });
});

describe('brush weights', () => {
  it('weight 0 changes nothing, weight 1 matches the unweighted result, 0.5 lands in between', () => {
    const image = branchScene();
    const count = WIDTH * HEIGHT;
    const zero = defringeLinear(image, { weights: new Float32Array(count) });
    expect(Array.from(zero)).toEqual(Array.from(image.data));
    const one = defringeLinear(image, { weights: new Float32Array(count).fill(1) });
    expect(Array.from(one)).toEqual(Array.from(defringeLinear(image)));
    const half = defringeLinear(image, { weights: new Float32Array(count).fill(0.5) });
    const i = 12 * WIDTH + 18;
    const c0 = chromaOf(image.data, i);
    const c1 = chromaOf(one, i);
    const ch = chromaOf(half, i);
    expect(ch).toBeLessThan(c0);
    expect(ch).toBeGreaterThan(c1);
  });

  it('a pixel the brush does not cover still counts as a fringe pixel, not as clean chroma', () => {
    // Weight only the left half of the fringe: the unweighted right half must not leak its
    // magenta into the weighted pixels as "clean" colour.
    const image = branchScene();
    const weights = new Float32Array(WIDTH * HEIGHT);
    for (let y = 0; y < HEIGHT; y++) for (const x of [17, 18]) weights[y * WIDTH + x] = 1;
    const out = defringeLinear(image, { weights });
    expect(chromaOf(out, 12 * WIDTH + 17) / chromaOf(image.data, 12 * WIDTH + 17)).toBeLessThan(0.3);
    expect(Array.from(out.subarray((12 * WIDTH + 19) * 4, (12 * WIDTH + 19) * 4 + 4))).toEqual(
      Array.from(image.data.subarray((12 * WIDTH + 19) * 4, (12 * WIDTH + 19) * 4 + 4))
    );
  });

  it('rejects a weights array of the wrong length', () => {
    expect(() => defringeLinear(branchScene(), { weights: new Float32Array(3) })).toThrow(RangeError);
  });
});

describe('robustness', () => {
  it('never mutates its input and preserves alpha and untouched pixels bit-exact', () => {
    const image = branchScene();
    const snapshot = new Float32Array(image.data);
    const out = defringeLinear(image);
    expect(Array.from(image.data)).toEqual(Array.from(snapshot));
    for (let i = 0; i < WIDTH * HEIGHT; i++) {
      expect(out[i * 4 + 3]).toBe(image.data[i * 4 + 3]);
    }
    expect(out[(12 * WIDTH + 2) * 4]).toBe(image.data[(12 * WIDTH + 2) * 4]);
  });

  it('handles empty, 1x1 and 2x2 images', () => {
    expect(defringeLinear({ width: 0, height: 0, data: new Float32Array(0) }).length).toBe(0);
    const one = makeImage(1, 1, () => MAGENTA);
    expect(Array.from(defringeLinear(one))).toEqual(Array.from(one.data));
    const two = makeImage(2, 2, (x) => (x === 0 ? MAGENTA : SKY));
    const out = defringeLinear(two);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('survives NaN and Infinity pixels without throwing or spreading them', () => {
    const image = branchScene();
    image.data[(5 * WIDTH + 3) * 4] = Number.NaN;
    image.data[(6 * WIDTH + 40) * 4 + 1] = Number.POSITIVE_INFINITY;
    const out = defringeLinear(image);
    const i = 12 * WIDTH + 18;
    expect(Number.isFinite(out[i * 4])).toBe(true);
    expect(chromaOf(out, i) / chromaOf(image.data, i)).toBeLessThan(0.25);
  });

  it('rejects inconsistent dimensions', () => {
    expect(() => defringeLinear({ width: 2, height: 2, data: new Float32Array(3) })).toThrow(RangeError);
    expect(() => defringeLinear({ width: 1.5, height: 2, data: new Float32Array(12) })).toThrow(RangeError);
  });

  it('keeps arbitrary noisy input finite, non-negative, alpha-preserving and idempotent-ish', () => {
    let state = 12345;
    const rand = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    const image = makeImage(40, 40, () => [rand() * 1.4, rand() * 1.4, rand() * 1.4, rand()]);
    const out = defringeLinear(image);
    for (let i = 0; i < 40 * 40; i++) {
      for (let c = 0; c < 3; c++) {
        expect(Number.isFinite(out[i * 4 + c])).toBe(true);
        expect(out[i * 4 + c]).toBeGreaterThanOrEqual(0);
      }
      expect(out[i * 4 + 3]).toBe(image.data[i * 4 + 3]);
    }
  });

  it('a second pass removes still more fringe and never adds chroma back', () => {
    const image = branchScene();
    const once = defringeLinear(image);
    const twice = defringeLinear({ ...image, data: once });
    const fringe = fringeIndices(MAGENTA_COLUMNS, MIDDLE_ROWS);
    expect(meanChroma(twice, fringe)).toBeLessThanOrEqual(meanChroma(once, fringe) + 1e-6);
  });
});

describe('8-bit sRGB wrapper', () => {
  const toRgba8 = (image: LinearRgbaImage): Uint8ClampedArray => {
    const out = new Uint8ClampedArray(image.data.length);
    const enc = (v: number): number => {
      const c = Math.min(1, Math.max(0, v));
      return Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255);
    };
    for (let i = 0; i < image.width * image.height; i++) {
      out[i * 4] = enc(image.data[i * 4]);
      out[i * 4 + 1] = enc(image.data[i * 4 + 1]);
      out[i * 4 + 2] = enc(image.data[i * 4 + 2]);
      out[i * 4 + 3] = Math.round(image.data[i * 4 + 3] * 255);
    }
    return out;
  };

  it('rewrites only the gated pixels and removes the fringe', () => {
    const image = branchScene();
    const bytes = toRgba8(image);
    const out = defringeRgba8({ width: WIDTH, height: HEIGHT, data: bytes });
    let changed = 0;
    for (let i = 0; i < WIDTH * HEIGHT; i++) {
      const same = [0, 1, 2, 3].every((c) => out[i * 4 + c] === bytes[i * 4 + c]);
      if (!same) changed++;
    }
    expect(changed).toBeGreaterThan(0);
    expect(changed).toBeLessThan(WIDTH * HEIGHT * 0.3);
    const i = 12 * WIDTH + 18;
    const spread = (a: Uint8ClampedArray): number =>
      Math.max(a[i * 4], a[i * 4 + 1], a[i * 4 + 2]) - Math.min(a[i * 4], a[i * 4 + 1], a[i * 4 + 2]);
    expect(spread(out)).toBeLessThan(spread(bytes) * 0.4);
  });

  it('rejects a mis-sized buffer', () => {
    expect(() => defringeRgba8({ width: 2, height: 2, data: new Uint8ClampedArray(7) })).toThrow(RangeError);
  });
});
