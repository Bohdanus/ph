import { describe, expect, it } from 'vitest';
import { defringeRgba8 } from '../../util/defringe.ts';
import {
  fringeHalo,
  reduceColorFringing,
  type FringeImage,
  type ReduceColorFringingParams,
} from '../reduce-color-fringing.ts';

const DEFAULTS: ReduceColorFringingParams = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };

/** A dark field with a bright blob; its rim is purple on the left half and green on the right half. */
const scene = (width = 40, height = 32): FringeImage => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const d2 = (x - width / 2) ** 2 + (y - height / 2) ** 2;
      const rgb =
        d2 < 49 ? [250, 250, 245] : d2 < 100 ? (x < width / 2 ? [200, 90, 220] : [90, 210, 110]) : [30, 34, 40];
      data.set([rgb[0], rgb[1], rgb[2], 200 + ((x + y) % 56)], o);
    }
  }
  return { width, height, data };
};

describe('reduceColorFringing', () => {
  it('maps the percent parameters onto the maths exactly', () => {
    const image = scene();
    const direct = defringeRgba8(image, { purpleAmount: 0.5, greenAmount: 0.25, axialRadius: 2, propagationRadius: 3 });
    const viaFilter = reduceColorFringing(image, { purpleAmount: 50, greenAmount: 25, fringeWidth: 2, reach: 3 });
    expect(Array.from(viaFilter)).toEqual(Array.from(direct));
  });

  it('corrects fringes, keeps every alpha byte and never modifies its input', () => {
    const image = scene();
    const before = new Uint8ClampedArray(image.data);
    const out = reduceColorFringing(image, DEFAULTS);
    expect(out).not.toBe(image.data);
    expect(Array.from(image.data)).toEqual(Array.from(before));
    let colourChanged = 0;
    for (let i = 0; i < out.length; i += 4) {
      expect(out[i + 3]).toBe(image.data[i + 3]);
      if (out[i] !== image.data[i] || out[i + 1] !== image.data[i + 1] || out[i + 2] !== image.data[i + 2])
        colourChanged++;
    }
    expect(colourChanged).toBeGreaterThan(10);
  });

  it('is the identity when both amounts are 0', () => {
    const image = scene();
    expect(Array.from(reduceColorFringing(image, { ...DEFAULTS, purpleAmount: 0, greenAmount: 0 }))).toEqual(
      Array.from(image.data)
    );
  });

  it('a lobe set to 0 leaves that colour alone', () => {
    const image = scene();
    const purpleOnly = reduceColorFringing(image, { ...DEFAULTS, greenAmount: 0 });
    const w = image.width;
    const rightRim = (19 * w + 31) * 4; // green rim, right half
    expect(Array.from(purpleOnly.slice(rightRim, rightRim + 4))).toEqual(
      Array.from(image.data.slice(rightRim, rightRim + 4))
    );
  });

  it('rejects every parameter outside its stored range, and non-integers', () => {
    const image = scene(8, 8);
    const bad: Array<Partial<ReduceColorFringingParams>> = [
      { purpleAmount: -1 },
      { purpleAmount: 101 },
      { purpleAmount: 1.5 },
      { greenAmount: NaN },
      { greenAmount: Infinity },
      { fringeWidth: -1 },
      { fringeWidth: 4 },
      { fringeWidth: 0.5 },
      { reach: 0 },
      { reach: 9 },
      { reach: NaN },
    ];
    for (const change of bad) {
      expect(() => reduceColorFringing(image, { ...DEFAULTS, ...change }), JSON.stringify(change)).toThrow(RangeError);
    }
  });

  it('accepts the stored bounds', () => {
    const image = scene(12, 12);
    for (const change of [
      { purpleAmount: 0 },
      { greenAmount: 100 },
      { fringeWidth: 0 },
      { fringeWidth: 3 },
      { reach: 1 },
      { reach: 8 },
    ]) {
      expect(reduceColorFringing(image, { ...DEFAULTS, ...change })).toHaveLength(image.data.length);
    }
  });

  it('refuses an edge mode other than clamp', () => {
    expect(() => reduceColorFringing(scene(8, 8), DEFAULTS, 'wrap')).toThrow(RangeError);
    expect(() => reduceColorFringing(scene(8, 8), DEFAULTS, 'clamp')).not.toThrow();
  });

  it('the halo is sufficient: every rim pixel computed from only `halo` pixels of context equals the whole-image result', () => {
    // A sufficiency check, not a tightness proof. The bound is derived, not measured: the result at a pixel
    // reads neighbours up to `reach` away, and each neighbour's gate reads a window of max(3, fringeWidth + 1)
    // around it (the 7x7 luminance window and the Sobel plus widening). On this scene 3 to 8 pixels were needed.
    for (const params of [
      DEFAULTS,
      { ...DEFAULTS, fringeWidth: 3, reach: 8 },
      { ...DEFAULTS, fringeWidth: 0, reach: 1 },
    ]) {
      const image = scene(48, 40);
      const halo = fringeHalo(params);
      const full = reduceColorFringing(image, params);
      let changed = 0;
      for (let cy = 0; cy < image.height; cy += 1) {
        for (let cx = 0; cx < image.width; cx += 1) {
          const d2 = (cx - image.width / 2) ** 2 + (cy - image.height / 2) ** 2;
          if (d2 < 20 || d2 > 260) continue;
          const x0 = Math.max(0, cx - halo);
          const y0 = Math.max(0, cy - halo);
          const w = Math.min(image.width - 1, cx + halo) - x0 + 1;
          const h = Math.min(image.height - 1, cy + halo) - y0 + 1;
          const crop = new Uint8ClampedArray(w * h * 4);
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const src = ((y0 + y) * image.width + x0 + x) * 4;
              crop.set(image.data.slice(src, src + 4), (y * w + x) * 4);
            }
          }
          const cropped = reduceColorFringing({ width: w, height: h, data: crop }, params);
          const f = (cy * image.width + cx) * 4;
          const c = ((cy - y0) * w + cx - x0) * 4;
          if (full[f] !== image.data[f] || full[f + 1] !== image.data[f + 1] || full[f + 2] !== image.data[f + 2])
            changed++;
          expect(Array.from(cropped.slice(c, c + 4)), `${JSON.stringify(params)} at ${cx},${cy}`).toEqual(
            Array.from(full.slice(f, f + 4))
          );
        }
      }
      expect(changed, JSON.stringify(params)).toBeGreaterThan(50);
    }
  });
});
