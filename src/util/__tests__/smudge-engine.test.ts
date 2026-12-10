import { describe, expect, it } from 'vitest';
import { smudgeDabs, type FloatRaster, type SmudgeEngineParams } from '../smudge-engine.ts';
import { linearRgbToOklab } from '../smudge-linear-color.ts';
import { emitStrokeDabs, type StrokePoint } from '../smudge-spline.ts';

const makeRaster = (width: number, height: number, fill: (x: number, y: number) => readonly number[]): FloatRaster => {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(fill(x, y), (y * width + x) * 4);
  }

  return { width, height, data };
};

const clone = (raster: FloatRaster): FloatRaster => ({ ...raster, data: raster.data.slice() });

const stroke = (raster: FloatRaster, points: StrokePoint[], params: SmudgeEngineParams, spacing = 0.04) =>
  smudgeDabs(raster, emitStrokeDabs(points, { diameter: params.diameter, spacing }), params);

const at = (raster: FloatRaster, x: number, y: number, channel = 0): number =>
  raster.data[(y * raster.width + x) * 4 + channel];

const rms = (a: Float32Array, b: Float32Array): number => {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += (a[index] - b[index]) ** 2;

  return Math.sqrt(sum / a.length);
};

const expectValidPremultiplied = (raster: FloatRaster) => {
  // One assertion over a counted violation total: an `expect` per pixel makes this helper the slowest part of the suite.
  let violations = 0;
  for (let pixel = 0; pixel < raster.width * raster.height; pixel += 1) {
    const a = raster.data[pixel * 4 + 3];
    if (!Number.isFinite(a) || a < 0 || a > 1 + 1e-6) violations += 1;
    for (let channel = 0; channel < 3; channel += 1) {
      const value = raster.data[pixel * 4 + channel];
      if (!Number.isFinite(value) || value < 0 || value > a + 1e-6) violations += 1;
    }
  }
  expect(violations).toBe(0);
};

const redBlue = (width = 400, height = 120, boundary = 100) =>
  makeRaster(width, height, (x) => (x < boundary ? [1, 0, 0, 1] : [0, 0, 1, 1]));

describe('identities', () => {
  it('does nothing for no dabs, strength 0, flow 0, or an empty raster', () => {
    const base = redBlue();
    const params = { diameter: 30, hardness: 100, strength: 0.8 };
    for (const [dabs, overrides] of [
      [[], {}],
      [
        emitStrokeDabs(
          [
            { x: 50, y: 60 },
            { x: 300, y: 60 },
          ],
          { diameter: 30 }
        ),
        { strength: 0 },
      ],
      [
        emitStrokeDabs(
          [
            { x: 50, y: 60 },
            { x: 300, y: 60 },
          ],
          { diameter: 30 }
        ),
        { flow: 0 },
      ],
    ] as const) {
      const raster = clone(base);
      const result = smudgeDabs(raster, dabs, { ...params, ...overrides });
      expect(result.dirty).toBeNull();
      expect(Array.from(raster.data)).toEqual(Array.from(base.data));
    }
    expect(
      smudgeDabs({ width: 0, height: 0, data: new Float32Array(0) }, [{ x: 0, y: 0, step: 0 }], params).dirty
    ).toBeNull();
  });

  it('leaves a plain click untouched, bit for bit (no double resample of the canvas)', () => {
    const base = redBlue();
    const raster = clone(base);
    const result = smudgeDabs(raster, [{ x: 100.37, y: 60.62, step: 0 }], {
      diameter: 40,
      hardness: 50,
      strength: 0.9,
    });
    expect(result.dirty).toBeNull();
    expect(Array.from(raster.data)).toEqual(Array.from(base.data));
  });
});

describe('carrying colour along the stroke', () => {
  const dragAcross = (strength: number, extra: Partial<SmudgeEngineParams> = {}, length = 300) => {
    const raster = redBlue(520, 120, 100);
    stroke(
      raster,
      [
        { x: 60, y: 60 },
        { x: 60 + length, y: 60 },
      ],
      { diameter: 40, hardness: 100, strength, ...extra }
    );

    return raster;
  };

  it('drags the red well past the boundary, far beyond one dab step (the shipped tool stops at ~10px)', () => {
    const raster = dragAcross(0.98);
    // The red/blue boundary is at x=100. A 40 px tip with 25% spacing (the old tool) can carry red
    // about 10 px past it. Here the retention is 0.98 per 2 px, so 80 px on it is 0.98^40 = 0.45.
    expect(at(raster, 180, 60, 0)).toBeGreaterThan(0.35);
    expect(at(raster, 180, 60, 0)).toBeLessThan(0.55);
    expect(at(raster, 106, 60, 0)).toBeGreaterThan(0.85);
  });

  it('fades monotonically with distance and a lower strength gives a shorter trail', () => {
    const strong = dragAcross(0.92);
    const weak = dragAcross(0.6);
    let previous = Infinity;
    for (let x = 110; x < 300; x += 10) {
      const value = at(strong, x, 60, 0);
      expect(value).toBeLessThanOrEqual(previous + 1e-4);
      previous = value;
    }
    for (const x of [120, 140, 170]) expect(at(weak, x, 60, 0)).toBeLessThan(at(strong, x, 60, 0));
    expect(at(weak, 200, 60, 0)).toBeLessThan(0.02);
  });

  it('infinite carry at strength 1 never fades; without it the same stroke does', () => {
    const forever = dragAcross(1, { infiniteCarry: true }, 360);
    const capped = dragAcross(1, {}, 360);
    expect(at(forever, 420, 60, 0)).toBeGreaterThan(0.95);
    expect(at(capped, 420, 60, 0)).toBeLessThan(at(forever, 420, 60, 0) - 0.03);
  });

  it('keeps colour valid and finite everywhere', () => {
    expectValidPremultiplied(dragAcross(0.95));
  });
});

describe('Finger Painting', () => {
  it('deposits the foreground on a click, mixed by strength, in LINEAR light', () => {
    const raster = makeRaster(60, 60, () => [0, 0, 0, 1]);
    smudgeDabs(raster, [{ x: 30, y: 30, step: 0 }], {
      diameter: 30,
      hardness: 100,
      strength: 0.5,
      fingerPainting: true,
      foreground: [1, 1, 1, 1],
    });
    // Half white in linear light: 0.5. (Half white in gamma-encoded bytes would be 0.21 linear.)
    expect(at(raster, 30, 30, 0)).toBeCloseTo(0.5, 5);
    expect(at(raster, 30, 30, 3)).toBeCloseTo(1, 6);
    expect(at(raster, 5, 5, 0)).toBe(0);
  });

  it('starts the trail from the foreground and lets it fade into the canvas under it', () => {
    const raster = makeRaster(500, 100, () => [0.05, 0.05, 0.05, 1]);
    stroke(
      raster,
      [
        { x: 40, y: 50 },
        { x: 420, y: 50 },
      ],
      {
        diameter: 30,
        hardness: 100,
        strength: 0.9,
        fingerPainting: true,
        foreground: [0.9, 0.1, 0.1, 1],
      }
    );
    const early = at(raster, 50, 50, 0);
    const late = at(raster, 300, 50, 0);
    // A pixel keeps what the LAST dab covering it left: x=50 is last covered by the dab at x=65,
    // 25 px (0.9^17 = 0.17 of the foreground) after the click.
    expect(early).toBeGreaterThan(0.15);
    expect(at(raster, 90, 50, 0)).toBeLessThan(early);
    expect(late).toBeLessThan(at(raster, 90, 50, 0));
    // 260 px on, 0.9^173 of the foreground is left: the trail has faded back into the canvas.
    expect(late).toBeCloseTo(0.05, 2);
    expectValidPremultiplied(raster);
  });

  it('without Finger Painting the foreground is ignored', () => {
    const a = makeRaster(200, 60, (x) => (x < 80 ? [0.8, 0.2, 0.2, 1] : [0.1, 0.1, 0.6, 1]));
    const b = clone(a);
    const path = [
      { x: 30, y: 30 },
      { x: 170, y: 30 },
    ];
    stroke(a, path, { diameter: 20, hardness: 100, strength: 0.8, foreground: [0, 1, 0, 1] });
    stroke(b, path, { diameter: 20, hardness: 100, strength: 0.8 });
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
  });
});

describe('spec verification gates', () => {
  it('gate 1, banding: a stroke along a 0.10 -> 0.12 ramp stays a smooth ramp (no quantisation steps)', () => {
    const width = 700;
    const ramp = makeRaster(width, 120, (x) => {
      const v = 0.1 + (0.02 * x) / (width - 1);

      return [v, v, v, 1];
    });
    stroke(
      ramp,
      [
        { x: 60, y: 60 },
        { x: 640, y: 60 },
      ],
      { diameter: 80, hardness: 60, strength: 0.9 },
      0.03
    );
    let worst = 0;
    for (let x = 120; x < 580; x += 1) {
      worst = Math.max(worst, Math.abs(at(ramp, x - 1, 60) - 2 * at(ramp, x, 60) + at(ramp, x + 1, 60)));
    }
    expect(worst).toBeLessThan(2e-4);
    // And the ramp survived: its slope is still there, it was not flattened to a plateau.
    expect(at(ramp, 560, 60) - at(ramp, 160, 60)).toBeGreaterThan(0.0105);
  });

  it('gate 2, monotone stability: 300 overlapping dabs back and forth over a hard alpha edge stay valid', () => {
    const raster = makeRaster(200, 100, (x) => (x < 100 ? [1, 0.9, 0.8, 1] : [0, 0, 0, 0]));
    const params: SmudgeEngineParams = { diameter: 40, hardness: 90, strength: 0.97 };
    for (let pass = 0; pass < 6; pass += 1) {
      const y = 30 + pass * 8;
      stroke(
        raster,
        [
          { x: 40, y },
          { x: 160, y: y + 3 },
          { x: 40, y: y + 6 },
        ],
        params,
        0.04
      );
    }
    expectValidPremultiplied(raster);
  });

  it('gate 3, spacing invariance: dabs 5x denser change the result by under 0.008 RMS', () => {
    const base = makeRaster(500, 160, (x, y) => {
      const patch = y > 40 && y < 120 && x > 60 && x < 100;
      const v = patch ? 0.4 : x < 150 ? 0.9 : 0.05;

      return [v, v * 0.5, v * 0.2, 1];
    });
    const run = (spacing: number) => {
      const raster = clone(base);
      stroke(
        raster,
        [
          { x: 40, y: 80 },
          { x: 400, y: 80 },
        ],
        { diameter: 60, hardness: 80, strength: 0.85 },
        spacing
      );

      return raster;
    };
    expect(rms(run(0.02).data, run(0.1).data)).toBeLessThan(0.008);
  });

  it('gate 4, perceptual modes: Color keeps the canvas lightness, Luminosity keeps the canvas chroma', () => {
    const skin = [0.55, 0.3, 0.2, 1];
    const sky = [0.08, 0.2, 0.6, 1];
    const make = () => makeRaster(420, 100, (x) => (x < 100 ? skin : sky));
    const lab = (raster: FloatRaster, x: number) => {
      const out = new Float64Array(3);
      linearRgbToOklab(at(raster, x, 50, 0), at(raster, x, 50, 1), at(raster, x, 50, 2), out);

      return out;
    };
    const skinLab = new Float64Array(3);
    const skyLab = new Float64Array(3);
    linearRgbToOklab(skin[0], skin[1], skin[2], skinLab);
    linearRgbToOklab(sky[0], sky[1], sky[2], skyLab);

    const color = make();
    stroke(
      color,
      [
        { x: 70, y: 50 },
        { x: 260, y: 50 },
      ],
      { diameter: 30, hardness: 100, strength: 0.995, mode: 'color' }
    );
    const luminosity = make();
    stroke(
      luminosity,
      [
        { x: 70, y: 50 },
        { x: 260, y: 50 },
      ],
      {
        diameter: 30,
        hardness: 100,
        strength: 0.995,
        mode: 'luminosity',
      }
    );

    const chroma = (l: Float64Array) => Math.hypot(l[1], l[2]);
    for (const x of [130, 150, 170]) {
      const c = lab(color, x);
      expect(Math.abs(c[0] - skyLab[0])).toBeLessThan(2e-3);
      expect(Math.hypot(c[1] - skinLab[1], c[2] - skinLab[2])).toBeLessThan(
        Math.hypot(c[1] - skyLab[1], c[2] - skyLab[2])
      );

      const l = lab(luminosity, x);
      expect(Math.abs(chroma(l) - chroma(skyLab))).toBeLessThan(5e-3);
      expect(Math.abs(l[0] - skinLab[0])).toBeLessThan(Math.abs(l[0] - skyLab[0]));
    }
    expectValidPremultiplied(color);
    expectValidPremultiplied(luminosity);
  });
});

describe('blend modes and alpha', () => {
  it('darken never lightens and lighten never darkens the canvas under the tip', () => {
    const make = () => makeRaster(300, 80, (x) => (x < 100 ? [0.9, 0.9, 0.9, 1] : [0.3, 0.3, 0.3, 1]));
    const darken = make();
    const lighten = make();
    const path = [
      { x: 60, y: 40 },
      { x: 240, y: 40 },
    ];
    const base = make();
    stroke(darken, path, { diameter: 24, hardness: 100, strength: 0.95, mode: 'darken' });
    stroke(lighten, path, { diameter: 24, hardness: 100, strength: 0.95, mode: 'lighten' });
    for (let x = 0; x < 300; x += 1) {
      expect(at(darken, x, 40)).toBeLessThanOrEqual(at(base, x, 40) + 1e-6);
      expect(at(lighten, x, 40)).toBeGreaterThanOrEqual(at(base, x, 40) - 1e-6);
    }
    // Lighten really did carry the bright colour over the dark side; darken did not.
    expect(at(lighten, 108, 40)).toBeGreaterThan(0.5);
    expect(at(darken, 108, 40)).toBeCloseTo(0.3, 3);
  });

  it('preserveAlpha keeps every alpha exactly while colour still moves', () => {
    const base = makeRaster(300, 80, (x) => (x < 100 ? [0.8, 0.1, 0.1, 1] : [0.1, 0.1, 0.4, 0.5]));
    const raster = clone(base);
    stroke(
      raster,
      [
        { x: 50, y: 40 },
        { x: 250, y: 40 },
      ],
      { diameter: 30, hardness: 100, strength: 0.9, preserveAlpha: true }
    );
    for (let pixel = 0; pixel < 300 * 80; pixel += 1)
      expect(raster.data[pixel * 4 + 3]).toBeCloseTo(base.data[pixel * 4 + 3], 6);
    expect(at(raster, 130, 40, 0) / at(raster, 130, 40, 3)).toBeGreaterThan(0.2);
    expectValidPremultiplied(raster);
  });

  it('without preserveAlpha, smudging transparency into an opaque area drags the transparency along', () => {
    const raster = makeRaster(300, 80, (x) => (x < 100 ? [0, 0, 0, 0] : [0.5, 0.5, 0.5, 1]));
    stroke(
      raster,
      [
        { x: 60, y: 40 },
        { x: 240, y: 40 },
      ],
      { diameter: 30, hardness: 100, strength: 0.9 }
    );
    expect(at(raster, 130, 40, 3)).toBeLessThan(0.9);
    expectValidPremultiplied(raster);
  });
});

describe('selection, dirty region and the touched mask', () => {
  it('a zero selection protects the canvas and a half selection moves it half as far', () => {
    const base = redBlue(300, 80, 100);
    const path = [
      { x: 60, y: 40 },
      { x: 240, y: 40 },
    ];
    const params: SmudgeEngineParams = { diameter: 30, hardness: 100, strength: 0.9 };

    const none = clone(base);
    stroke(none, path, { ...params, selection: new Float32Array(300 * 80) });
    expect(Array.from(none.data)).toEqual(Array.from(base.data));

    const half = clone(base);
    stroke(half, path, { ...params, selection: new Float32Array(300 * 80).fill(0.5) });
    const full = clone(base);
    stroke(full, path, params);
    const shiftedHalf = Math.abs(at(half, 112, 40, 0) - at(base, 112, 40, 0));
    const shiftedFull = Math.abs(at(full, 112, 40, 0) - at(base, 112, 40, 0));
    expect(shiftedFull).toBeGreaterThan(0.05);
    // A fractional selection is a mask on the finished stroke: exactly half of the full result.
    expect(shiftedHalf / shiftedFull).toBeCloseTo(0.5, 4);
  });

  it('every changed pixel is marked touched and lies inside the reported dirty rectangle; nothing outside changed', () => {
    const base = redBlue(300, 120, 100);
    const raster = clone(base);
    const touched = new Uint8Array(300 * 120);
    const result = stroke(
      raster,
      [
        { x: 70.4, y: 55.5 },
        { x: 200.2, y: 70.1 },
      ],
      { diameter: 31, hardness: 40, strength: 0.9, touched }
    );
    expect(result.dirty).not.toBeNull();
    const { left, right, top, bottom } = result.dirty!;
    let changed = 0;
    for (let y = 0; y < 120; y += 1) {
      for (let x = 0; x < 300; x += 1) {
        const pixel = y * 300 + x;
        let differs = false;
        for (let channel = 0; channel < 4; channel += 1)
          if (raster.data[pixel * 4 + channel] !== base.data[pixel * 4 + channel]) differs = true;
        if (differs) {
          changed += 1;
          expect(touched[pixel]).toBe(1);
          expect(x >= left && x <= right && y >= top && y <= bottom).toBe(true);
        }
      }
    }
    expect(changed).toBeGreaterThan(500);
  });

  it('a soft tip never reaches outside its radius', () => {
    const base = makeRaster(200, 200, (x) => (x < 100 ? [1, 0, 0, 1] : [0, 0, 1, 1]));
    const raster = clone(base);
    const touched = new Uint8Array(200 * 200);
    smudgeDabs(
      raster,
      [
        { x: 60, y: 100, step: 0 },
        { x: 90, y: 100, step: 30 },
      ],
      {
        diameter: 40,
        hardness: 0,
        strength: 0.9,
        fingerPainting: true,
        foreground: [0, 1, 0, 1],
        touched,
      }
    );
    for (let y = 0; y < 200; y += 1) {
      for (let x = 0; x < 200; x += 1) {
        if (touched[y * 200 + x] === 1)
          expect(Math.min(Math.hypot(x - 60, y - 100), Math.hypot(x - 90, y - 100))).toBeLessThan(20);
      }
    }
  });
});

describe('determinism and robustness', () => {
  it('is bit-for-bit deterministic, so a recorded stroke replays identically', () => {
    const run = () => {
      const raster = redBlue(300, 100, 100);
      stroke(
        raster,
        [
          { x: 50, y: 50 },
          { x: 150, y: 70 },
          { x: 250, y: 40 },
        ],
        { diameter: 33, hardness: 70, strength: 0.88, mode: 'color' }
      );

      return raster.data;
    };
    expect(Array.from(run())).toEqual(Array.from(run()));
  });

  it('a stroke that starts and ends off the canvas edge stays valid and edge-clamped', () => {
    const raster = redBlue(200, 100, 100);
    stroke(
      raster,
      [
        { x: -50, y: 50 },
        { x: 120, y: 50 },
        { x: 260, y: 140 },
      ],
      { diameter: 60, hardness: 80, strength: 0.9 }
    );
    expectValidPremultiplied(raster);
  });

  it('survives hostile parameters without throwing or producing NaN', () => {
    const raster = redBlue(120, 80, 60);
    const dabs = [
      { x: 30, y: 40, step: 0 },
      { x: Number.NaN, y: 3, step: 4 },
      { x: 60, y: 40, step: Number.NaN },
      { x: 90, y: 40, step: -3 },
      { x: 100, y: 40, step: 0 },
    ];
    expect(() =>
      smudgeDabs(raster, dabs, {
        diameter: Number.NaN,
        hardness: Number.POSITIVE_INFINITY,
        strength: 7,
        flow: -2,
        colorRate: Number.NaN,
      })
    ).not.toThrow();
    expect(() =>
      smudgeDabs(raster, dabs, {
        diameter: 1e9,
        hardness: -5,
        strength: 0.9,
        fingerPainting: true,
        foreground: [2, -1, Number.NaN, 1],
      })
    ).not.toThrow();
    for (const value of raster.data) expect(Number.isFinite(value)).toBe(true);
  });

  it('scene-referred values above 1 are carried instead of clamped', () => {
    const raster = makeRaster(300, 80, (x) => (x < 100 ? [6, 6, 6, 1] : [0.2, 0.2, 0.2, 1]));
    stroke(
      raster,
      [
        { x: 60, y: 40 },
        { x: 200, y: 40 },
      ],
      { diameter: 24, hardness: 100, strength: 0.95, sceneReferred: true }
    );
    expect(at(raster, 115, 40, 0)).toBeGreaterThan(2);
    const clamped = makeRaster(300, 80, (x) => (x < 100 ? [0.9, 0.9, 0.9, 1] : [0.2, 0.2, 0.2, 1]));
    stroke(
      clamped,
      [
        { x: 60, y: 40 },
        { x: 200, y: 40 },
      ],
      { diameter: 24, hardness: 100, strength: 0.95 }
    );
    expectValidPremultiplied(clamped);
  });

  it('live pickup is available and differs from the default snapshot pickup', () => {
    const base = redBlue(300, 100, 100);
    const snapshot = clone(base);
    const live = clone(base);
    const path = [
      { x: 50, y: 50 },
      { x: 250, y: 50 },
      { x: 60, y: 56 },
    ];
    stroke(snapshot, path, { diameter: 30, hardness: 100, strength: 0.9 });
    stroke(live, path, { diameter: 30, hardness: 100, strength: 0.9, pickupSource: 'live' });
    expect(rms(snapshot.data, live.data)).toBeGreaterThan(1e-4);
    expectValidPremultiplied(live);
  });
});
