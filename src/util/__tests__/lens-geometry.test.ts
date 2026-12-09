import { describe, expect, it } from 'vitest';

import type { Mat3, Vec2 } from '../develop-color.ts';
import {
  LENS_TAP_COUNTS,
  computeInscribedAutoCrop,
  distortNormalized,
  distortionJacobian,
  sensorPositionsForOutput,
  undistortNormalized,
  vignetteGain,
  warpLensCorrected,
  type LensGeometry,
  type LensRgbImage,
  type LensWarpMethod,
} from '../lens-geometry.ts';

function geometry(overrides: Partial<LensGeometry> = {}): LensGeometry {
  return {
    width: 600,
    height: 400,
    k1: 0,
    k2: 0,
    k3: 0,
    p1: 0,
    p2: 0,
    tcaRedScale: 1,
    tcaBlueScale: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------------
// Independent oracle for the auto-crop: map the candidate rectangle forward through the distortion and
// ask whether it stays on the sensor. It shares no code path with the Newton inverse or the polygon test.
// ---------------------------------------------------------------------------------------------------

function forwardContains(g: LensGeometry, scale: number, upright: Mat3 | null = null): boolean {
  const width = g.width * scale;
  const height = g.height * scale;
  const x0 = (g.width - width) / 2;
  const y0 = (g.height - height) / 2;
  const inverse: Mat3 | null = upright ? invert3(upright) : null;
  const perSide = 600;
  const boundary: Vec2[] = [];
  for (let i = 0; i <= perSide; i += 1) {
    const t = i / perSide;
    boundary.push(
      [x0 + width * t, y0],
      [x0 + width * t, y0 + height],
      [x0, y0 + height * t],
      [x0 + width, y0 + height * t]
    );
  }
  for (const [x, y] of boundary) {
    const [sx, sy] = (() => {
      // Same geometry without the upright, so the homography is applied here, independently of the library.
      if (!inverse) return sensorPositionsForOutput(g, x, y).green;
      const w = inverse[6] * x + inverse[7] * y + inverse[8];
      const px = (inverse[0] * x + inverse[1] * y + inverse[2]) / w;
      const py = (inverse[3] * x + inverse[4] * y + inverse[5]) / w;
      return sensorPositionsForOutput({ ...g, upright: null }, px, py).green;
    })();
    if (sx < -1e-9 || sx > g.width + 1e-9 || sy < -1e-9 || sy > g.height + 1e-9) return false;
  }
  return true;
}

function invert3(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    (e * i - f * h) / det,
    (c * h - b * i) / det,
    (b * f - c * e) / det,
    (f * g - d * i) / det,
    (a * i - c * g) / det,
    (c * d - a * f) / det,
    (d * h - e * g) / det,
    (b * g - a * h) / det,
    (a * e - b * d) / det,
  ];
}

function forwardCropScale(g: LensGeometry, upright: Mat3 | null = null): number {
  if (forwardContains(g, 1, upright)) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 50; i += 1) {
    const mid = (low + high) / 2;
    if (forwardContains(g, mid, upright)) low = mid;
    else high = mid;
  }
  return low;
}

describe('Brown-Conrady model', () => {
  it('is the identity with zero coefficients and scales radially by 1 + k1 r^2', () => {
    expect(distortNormalized([0.4, -0.3], geometry())).toEqual([0.4, -0.3]);
    const [x, y] = distortNormalized([0.5, 0], geometry({ k1: -0.12 }));
    expect(x).toBeCloseTo(0.5 * (1 - 0.12 * 0.25), 12);
    expect(y).toBeCloseTo(0, 12);
  });

  it('applies the tangential terms as the spec writes them', () => {
    // u = (0.3, 0.2): r^2 = 0.13. x_d = 0.3 + 2 p1 xy + p2 (r^2 + 2x^2), y_d = 0.2 + p1 (r^2 + 2y^2) + 2 p2 xy.
    const [x, y] = distortNormalized([0.3, 0.2], geometry({ p1: 0.01, p2: -0.02 }));
    expect(x).toBeCloseTo(0.3 + 2 * 0.01 * 0.06 + -0.02 * (0.13 + 0.18), 12);
    expect(y).toBeCloseTo(0.2 + 0.01 * (0.13 + 0.08) + 2 * -0.02 * 0.06, 12);
  });

  it('has an analytic Jacobian that matches finite differences', () => {
    const g = geometry({ k1: -0.12, k2: 0.03, k3: -0.01, p1: 0.004, p2: -0.006 });
    for (const point of [
      [0.1, 0.2],
      [-0.7, 0.4],
      [0.9, -0.55],
    ] as Vec2[]) {
      const [a, b, c, d] = distortionJacobian(point, g);
      const h = 1e-6;
      const dx = distortNormalized([point[0] + h, point[1]], g);
      const dxm = distortNormalized([point[0] - h, point[1]], g);
      const dy = distortNormalized([point[0], point[1] + h], g);
      const dym = distortNormalized([point[0], point[1] - h], g);
      expect(a).toBeCloseTo((dx[0] - dxm[0]) / (2 * h), 6);
      expect(c).toBeCloseTo((dx[1] - dxm[1]) / (2 * h), 6);
      expect(b).toBeCloseTo((dy[0] - dym[0]) / (2 * h), 6);
      expect(d).toBeCloseTo((dy[1] - dym[1]) / (2 * h), 6);
    }
  });

  it('inverts the distortion to float64 precision across the sensor, including tangential terms', () => {
    const g = geometry({ k1: -0.15, k2: 0.04, k3: -0.01, p1: 0.003, p2: -0.004 });
    for (let i = -10; i <= 10; i += 1) {
      for (let j = -10; j <= 10; j += 1) {
        // The sensor corner is at distorted radius 1; this lens folds past about 1.1, so stay on the sensor.
        const distorted: Vec2 = [i * 0.08, j * 0.06];
        const ideal = undistortNormalized(distorted, g);
        expect(ideal).not.toBeNull();
        const back = distortNormalized(ideal!, g);
        expect(back[0]).toBeCloseTo(distorted[0], 11);
        expect(back[1]).toBeCloseTo(distorted[1], 11);
      }
    }
  });

  it('reports a point the model cannot reach instead of returning a wrong answer', () => {
    // (1 - 1.5 r^2) r peaks at about 0.314, so a distorted radius of 0.9 does not exist.
    expect(undistortNormalized([0.9, 0], geometry({ k1: -1.5 }))).toBeNull();
  });

  it.each([
    // (1 - 0.4 r^2) r peaks at 0.609, so 0.7 is out of reach; Newton used to land past the fold.
    { distorted: [0.7, 0] as Vec2, overrides: { k1: -0.4 } },
    { distorted: [1, 0] as Vec2, overrides: { k1: -0.67, k2: -0.05, k3: 0.01 } },
    // k2 > 0 makes the radial map rise again past its fold; the real branch ends near 0.53, and
    // (2.21, 0) has a positive determinant and the right side, so only the branch test catches it.
    { distorted: [1, 0] as Vec2, overrides: { k1: -0.6, k2: 0.1 } },
  ])('never returns a root past the fold of a barrel model ($overrides)', ({ distorted, overrides }) => {
    const g = geometry(overrides);
    const ideal = undistortNormalized(distorted, g);
    expect(ideal).toBeNull();
  });

  it('matches a ray-walk oracle, including models that rise again past the fold', () => {
    // Oracle independent of the solver: walk outward along the ray until the radial map first stops
    // rising. The inverse exists exactly when the target radius is reached before that.
    for (const k1 of [-0.6, -0.4, -0.2, 0.1]) {
      for (const k2 of [-0.05, 0.1, 0.3]) {
        const g = geometry({ k1, k2, k3: 0 });
        for (const radius of [0.3, 0.5, 0.8, 1, 1.3, 1.6]) {
          let expected: number | null = null;
          let previous = 0;
          for (let u = 1e-3; u < 4; u += 1e-3) {
            const d = distortNormalized([u, 0], g)[0];
            if (d < previous) break;
            previous = d;
            if (d >= radius) {
              expected = u;
              break;
            }
          }
          const ideal = undistortNormalized([radius, 0], g);
          if (expected === null) {
            expect(ideal).toBeNull();
          } else {
            expect(ideal).not.toBeNull();
            expect(Math.abs(ideal![0] - expected)).toBeLessThan(2e-3);
          }
        }
      }
    }
  });

  it('returns only monotone-branch roots across a barrel sweep', () => {
    let rejected = 0;
    for (let k1 = -2; k1 <= 0; k1 += 0.05) {
      for (const k2 of [-0.05, 0, 0.05]) {
        const g = geometry({ k1, k2, k3: 0.01 });
        for (const distorted of [
          [1, 0],
          [0, 0.75],
          [0.8, 0.6],
          [-0.5, 0.3],
        ] as Vec2[]) {
          const ideal = undistortNormalized(distorted, g);
          if (ideal === null) {
            rejected += 1;
            continue;
          }
          const [a, b, c, d] = distortionJacobian(ideal, g);
          expect(a * d - b * c).toBeGreaterThan(0);
          expect(ideal[0] * distorted[0] + ideal[1] * distorted[1]).toBeGreaterThanOrEqual(0);
          const back = distortNormalized(ideal, g);
          expect(Math.hypot(back[0] - distorted[0], back[1] - distorted[1])).toBeLessThan(1e-9);
        }
      }
    }
    // The sweep must actually reach the out-of-range region, or it proves nothing.
    expect(rejected).toBeGreaterThan(20);
  });
});

describe('sensor positions per channel', () => {
  it('maps straight through with an identity lens', () => {
    const { red, green, blue } = sensorPositionsForOutput(geometry(), 123.5, 77.5);
    for (const p of [red, green, blue]) {
      expect(p[0]).toBeCloseTo(123.5, 10);
      expect(p[1]).toBeCloseTo(77.5, 10);
    }
  });

  it('scales red and blue about the optical centre by their lateral dispersion factors', () => {
    const g = geometry({ tcaRedScale: 1.0008, tcaBlueScale: 0.9993 });
    const { red, green, blue } = sensorPositionsForOutput(g, 500.5, 300.5);
    expect(red[0] - 300).toBeCloseTo(1.0008 * (green[0] - 300), 9);
    expect(red[1] - 200).toBeCloseTo(1.0008 * (green[1] - 200), 9);
    expect(blue[0] - 300).toBeCloseTo(0.9993 * (green[0] - 300), 9);
  });

  it('honours an off-centre principal point', () => {
    const g = geometry({ k1: -0.1, principal: [320, 190] });
    const atPrincipal = sensorPositionsForOutput(g, 320, 190).green;
    expect(atPrincipal[0]).toBeCloseTo(320, 10);
    expect(atPrincipal[1]).toBeCloseTo(190, 10);
  });

  it('rejects an invalid geometry', () => {
    expect(() => sensorPositionsForOutput(geometry({ width: 0 }), 1, 1)).toThrow(RangeError);
    expect(() => sensorPositionsForOutput(geometry({ k1: Number.NaN }), 1, 1)).toThrow(RangeError);
    expect(() => sensorPositionsForOutput(geometry({ tcaRedScale: 0 }), 1, 1)).toThrow(RangeError);
  });
});

describe('vignetteGain', () => {
  it('is 1 with no coefficients and 1 at the centre', () => {
    expect(vignetteGain(0.7, { v1: 0, v2: 0, v3: 0 })).toBe(1);
    expect(vignetteGain(0, { v1: -0.5, v2: 0.1, v3: 0.2 })).toBe(1);
  });

  it('brightens toward the corner for a falloff and caps the gain at the spec floor of 0.15', () => {
    expect(vignetteGain(1, { v1: -0.5, v2: 0, v3: 0 })).toBeCloseTo(2, 12);
    expect(vignetteGain(1, { v1: -2, v2: 0, v3: 0 })).toBeCloseTo(1 / 0.15, 12);
    expect(vignetteGain(0.8, { v1: -0.5, v2: 0, v3: 0 })).toBeLessThan(vignetteGain(1, { v1: -0.5, v2: 0, v3: 0 }));
  });
});

describe('computeInscribedAutoCrop', () => {
  it('keeps the whole frame for an identity lens and samples 256 outline points by default', () => {
    const crop = computeInscribedAutoCrop(geometry());
    expect(crop.scale).toBe(1);
    expect(crop.rect).toEqual({ x: 0, y: 0, width: 600, height: 400 });
    expect(crop.polygon).toHaveLength(256);
  });

  it('needs no crop for barrel distortion, whose correction samples inside the sensor', () => {
    expect(computeInscribedAutoCrop(geometry({ k1: -0.12 })).scale).toBe(1);
  });

  it('matches the closed-form answer for pure pincushion: the corner binds, s (1 + k1 s^2) = 1', () => {
    const k1 = 0.12;
    let low = 0;
    let high = 1;
    for (let i = 0; i < 80; i += 1) {
      const mid = (low + high) / 2;
      if (mid * (1 + k1 * mid * mid) <= 1) low = mid;
      else high = mid;
    }
    const crop = computeInscribedAutoCrop(geometry({ k1 }), 256);
    expect(crop.scale).toBeLessThan(1);
    expect(crop.scale).toBeCloseTo(low, 3);
  });

  it('agrees with the independent forward-containment oracle for a general lens with an off-centre principal point', () => {
    const g = geometry({ k1: 0.09, k2: -0.015, p1: 0.004, p2: -0.003, principal: [312, 193] });
    const crop = computeInscribedAutoCrop(g, 128);
    const oracle = forwardCropScale(g);
    expect(oracle).toBeLessThan(1);
    expect(Math.abs(crop.scale - oracle)).toBeLessThan(2e-3);
  });

  it('is maximal and contained against that oracle: slightly smaller fits, slightly larger does not', () => {
    const g = geometry({ k1: 0.1, k2: 0.01, p1: 0.003 });
    const { scale } = computeInscribedAutoCrop(g, 128);
    expect(forwardContains(g, scale * 0.995)).toBe(true);
    expect(forwardContains(g, Math.min(1, scale * 1.01))).toBe(false);
  });

  it('accounts for an Upright keystone homography', () => {
    const upright: Mat3 = [1, 0.02, -6, -0.01, 1.01, 3, 0.00002, 0.00001, 1];
    const g = geometry({ k1: 0.04, upright });
    const crop = computeInscribedAutoCrop(g, 128);
    const oracle = forwardCropScale(g, upright);
    expect(oracle).toBeLessThan(1);
    expect(Math.abs(crop.scale - oracle)).toBeLessThan(3e-3);
  });

  it('converges toward the oracle as the outline gets denser, where the binding point is not an outline sample', () => {
    const g = geometry({ k1: 0.09, k2: -0.015, p1: 0.004, p2: -0.003, principal: [312, 193] });
    const oracle = forwardCropScale(g);
    const coarse = Math.abs(computeInscribedAutoCrop(g, 4).scale - oracle);
    const fine = Math.abs(computeInscribedAutoCrop(g, 128).scale - oracle);
    expect(fine).toBeLessThan(coarse);
    expect(fine).toBeLessThan(2e-3);
  });

  it('keeps the frame aspect ratio and stays centred', () => {
    const crop = computeInscribedAutoCrop(geometry({ k1: 0.12 }));
    expect(crop.rect.width / crop.rect.height).toBeCloseTo(600 / 400, 12);
    expect(crop.rect.x + crop.rect.width / 2).toBeCloseTo(300, 9);
    expect(crop.rect.y + crop.rect.height / 2).toBeCloseTo(200, 9);
  });

  it('matches the resample: every output pixel inside the crop has sensor coverage, the frame corner does not', () => {
    const g = geometry({ width: 120, height: 80, k1: 0.12 });
    const crop = computeInscribedAutoCrop(g, 128);
    const source: LensRgbImage = { width: 120, height: 80, data: new Float32Array(120 * 80 * 3).fill(0.5) };
    const { coverage } = warpLensCorrected(source, g);
    const margin = 1;
    for (let y = 0; y < 80; y += 1) {
      for (let x = 0; x < 120; x += 1) {
        const inside =
          x + 0.5 >= crop.rect.x + margin &&
          x + 0.5 <= crop.rect.x + crop.rect.width - margin &&
          y + 0.5 >= crop.rect.y + margin &&
          y + 0.5 <= crop.rect.y + crop.rect.height - margin;
        if (inside) {
          expect(coverage[y * 120 + x]).toBe(1);
        }
      }
    }
    expect(coverage[0]).toBe(0);
  });

  it('refuses a lens that folds over inside the sensor and bad sampling counts', () => {
    expect(() => computeInscribedAutoCrop(geometry({ k1: -1.5 }))).toThrow(RangeError);
    expect(() => computeInscribedAutoCrop(geometry(), 1)).toThrow(RangeError);
    expect(() => computeInscribedAutoCrop(geometry(), 8.5)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------------------------------
// Single-pass resample
// ---------------------------------------------------------------------------------------------------

/** Smooth step edge: value at output x for an edge located at `edge`. */
function edgeValue(x: number, edge: number): number {
  return 0.5 * (1 + Math.tanh((x - edge) / 0.8));
}

/**
 * Builds a source image that a lens with this geometry would record for a neutral vertical edge at output
 * x = `edge`: each channel is evaluated at the output coordinate its own source position corresponds to.
 */
function recordedEdge(g: LensGeometry, edge: number): LensRgbImage {
  const focal = Math.hypot(g.width, g.height) / 2;
  const cx = g.width / 2;
  const cy = g.height / 2;
  const data = new Float32Array(g.width * g.height * 3);
  const scales = [g.tcaRedScale, 1, g.tcaBlueScale];
  for (let y = 0; y < g.height; y += 1) {
    for (let x = 0; x < g.width; x += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        const distorted: Vec2 = [
          (x + 0.5 - cx) / (focal * scales[channel]),
          (y + 0.5 - cy) / (focal * scales[channel]),
        ];
        const ideal = undistortNormalized(distorted, g);
        if (!ideal) throw new Error('recordedEdge: model did not invert');
        data[(y * g.width + x) * 3 + channel] = edgeValue(cx + focal * ideal[0], edge);
      }
    }
  }
  return { width: g.width, height: g.height, data };
}

function rowProfile(image: LensRgbImage, row: number, channel: number, from: number, to: number): number[] {
  const values: number[] = [];
  for (let x = from; x < to; x += 1) values.push(image.data[(row * image.width + x) * 3 + channel]);
  return values;
}

/** Centroid of the edge response (derivative of the profile), in pixel-edge coordinates. */
function edgeCentroid(profile: number[], from: number): number {
  let weighted = 0;
  let total = 0;
  for (let i = 0; i < profile.length - 1; i += 1) {
    const slope = profile[i + 1] - profile[i];
    weighted += (from + i + 1) * slope;
    total += slope;
  }
  return weighted / total;
}

/** 10 to 90 percent rise distance of a monotone edge profile, in pixels. */
function riseDistance(profile: number[]): number {
  const low = profile[0];
  const high = profile[profile.length - 1];
  const crossing = (fraction: number): number => {
    const target = low + fraction * (high - low);
    for (let i = 0; i < profile.length - 1; i += 1) {
      if ((profile[i] - target) * (profile[i + 1] - target) <= 0 && profile[i] !== profile[i + 1]) {
        return i + (target - profile[i]) / (profile[i + 1] - profile[i]);
      }
    }
    return Number.NaN;
  };
  return crossing(0.9) - crossing(0.1);
}

function meanCentroid(image: LensRgbImage, rows: number[], channel: number, from: number, to: number): number {
  return (
    rows.reduce((sum, row) => sum + edgeCentroid(rowProfile(image, row, channel, from, to), from), 0) / rows.length
  );
}

describe('warpLensCorrected', () => {
  it('reproduces the source exactly for an identity lens, whichever method is used', () => {
    const g = geometry({ width: 24, height: 16 });
    const data = new Float32Array(24 * 16 * 3);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.sin(i * 0.37) * 0.5 + 0.5;
    const source: LensRgbImage = { width: 24, height: 16, data };
    for (const method of ['per-channel', 'difference-spec', 'difference-aligned'] as LensWarpMethod[]) {
      const { image, coverage } = warpLensCorrected(source, g, { method });
      for (let i = 0; i < data.length; i += 1) expect(image.data[i]).toBeCloseTo(data[i], 5);
      expect(coverage.every((value) => value === 1)).toBe(true);
    }
  });

  it('never rings past an edge: the clamped Catmull-Rom stays within the range of the source', () => {
    const g = geometry({ width: 64, height: 32, k1: -0.1 });
    const data = new Float32Array(64 * 32 * 3);
    for (let y = 0; y < 32; y += 1)
      for (let x = 0; x < 64; x += 1) for (let c = 0; c < 3; c += 1) data[(y * 64 + x) * 3 + c] = x < 29 ? 0 : 1;
    const { image } = warpLensCorrected({ width: 64, height: 32, data }, g, { method: 'per-channel' });
    for (const value of image.data) {
      expect(value).toBeGreaterThanOrEqual(-1e-6);
      expect(value).toBeLessThanOrEqual(1 + 1e-6);
    }
  });

  it('returns only the requested region', () => {
    const g = geometry({ width: 32, height: 24, k1: 0.05 });
    const data = new Float32Array(32 * 24 * 3);
    for (let i = 0; i < data.length; i += 1) data[i] = (i % 97) / 97;
    const source: LensRgbImage = { width: 32, height: 24, data };
    const full = warpLensCorrected(source, g, { method: 'per-channel' });
    const part = warpLensCorrected(source, g, { method: 'per-channel', region: { x: 5, y: 7, width: 10, height: 6 } });
    expect(part.image.width).toBe(10);
    for (let j = 0; j < 6; j += 1) {
      for (let i = 0; i < 10; i += 1) {
        for (let c = 0; c < 3; c += 1) {
          expect(part.image.data[(j * 10 + i) * 3 + c]).toBeCloseTo(full.image.data[((j + 7) * 32 + i + 5) * 3 + c], 6);
        }
      }
    }
  });

  it('applies vignette compensation: corners brighten, the centre does not', () => {
    const g = geometry({ width: 40, height: 30 });
    const source: LensRgbImage = { width: 40, height: 30, data: new Float32Array(40 * 30 * 3).fill(0.4) };
    const { image } = warpLensCorrected(source, g, { vignette: { v1: -0.5, v2: 0, v3: 0 } });
    const centre = image.data[(15 * 40 + 20) * 3 + 1];
    const corner = image.data[0 + 1];
    expect(centre).toBeCloseTo(0.4, 1);
    expect(corner).toBeGreaterThan(0.4 * 1.7);
  });

  it('rejects a source that does not match the geometry', () => {
    expect(() => warpLensCorrected({ width: 4, height: 4, data: new Float32Array(48) }, geometry())).toThrow(
      RangeError
    );
  });

  describe('lateral chromatic aberration on a slanted-free vertical edge near the corner', () => {
    const g = geometry({
      width: 480,
      height: 320,
      k1: -0.12,
      tcaRedScale: 1.0008,
      tcaBlueScale: 0.9993,
    });
    const edge = 455;
    const source = recordedEdge(g, edge);
    const rows = [290, 295, 300, 305, 310];
    const region = { x: 430, y: 280, width: 50, height: 40 };
    const from = 0;
    const to = 50;
    const fringe = (method: LensWarpMethod, geom: LensGeometry = g): number => {
      const { image } = warpLensCorrected(source, geom, { method, region });
      const local = rows.map((row) => row - region.y);
      const green = meanCentroid(image, local, 1, from, to);
      return Math.max(
        Math.abs(meanCentroid(image, local, 0, from, to) - green),
        Math.abs(meanCentroid(image, local, 2, from, to) - green)
      );
    };

    it('shows a real fringe when the dispersion is left uncorrected, so the gate has something to remove', () => {
      expect(fringe('per-channel', { ...g, tcaRedScale: 1, tcaBlueScale: 1 })).toBeGreaterThan(0.12);
    });

    it('per-channel resampling brings the red and blue fringe under 0.12 px', () => {
      expect(fringe('per-channel')).toBeLessThan(0.12);
    });

    it('the aligned-difference resample does too, with fewer fetches', () => {
      expect(fringe('difference-aligned')).toBeLessThan(0.12);
      expect(LENS_TAP_COUNTS['difference-aligned']).toBeLessThan(LENS_TAP_COUNTS['per-channel']);
    });

    it('the spec difference-plane resample removes none of the fringe: it matches doing nothing to within 0.01 px', () => {
      // Measured at these parameters: uncorrected R +0.220 / B -0.192 px, spec resample R +0.219 / B -0.191 px.
      const noCorrection = { ...g, tcaRedScale: 1, tcaBlueScale: 1 };
      const spec = fringe('difference-spec');
      expect(spec).toBeGreaterThan(0.12);
      expect(Math.abs(spec - fringe('per-channel', noCorrection))).toBeLessThan(0.01);
    });

    it('resamples red and blue once, so they stay at least as sharp as a TCA pass followed by a distortion pass', () => {
      // Measured 10-90 percent rise distance: single pass R 2.347 / B 2.341 px; two passes R 2.397 / B 2.382 px.
      // That is about 2 percent, not the 12 percent MTF50 gain the spec asserts; that figure is not reproduced
      // here (no slanted-edge MTF measurement).
      const tcaOnly = { ...g, k1: 0, k2: 0, k3: 0, p1: 0, p2: 0 };
      const distortionOnly = { ...g, tcaRedScale: 1, tcaBlueScale: 1 };
      const single = warpLensCorrected(source, g, { method: 'per-channel', region }).image;
      const firstPass = warpLensCorrected(source, tcaOnly, { method: 'per-channel' }).image;
      const twoPass = warpLensCorrected(firstPass, distortionOnly, { method: 'per-channel', region }).image;
      const local = rows.map((row) => row - region.y);
      const rise = (image: LensRgbImage, channel: number): number =>
        local.reduce((sum, row) => sum + riseDistance(rowProfile(image, row, channel, from, to)), 0) / local.length;
      for (const channel of [0, 2]) {
        expect(rise(single, channel)).toBeLessThan(rise(twoPass, channel) * 0.99);
      }
      expect(rise(single, 1)).toBeCloseTo(rise(twoPass, 1), 6);
    });
  });

  it('states the fetch counts: 24 against 48 is 50 percent fewer, not the 58 percent the spec claims', () => {
    expect(1 - LENS_TAP_COUNTS['difference-spec'] / LENS_TAP_COUNTS['per-channel']).toBeCloseTo(0.5, 12);
    expect(LENS_TAP_COUNTS['per-channel']).toBe(3 * 16);
    expect(LENS_TAP_COUNTS['difference-spec']).toBe(16 + 4 + 4);
  });
});

describe('exaggerated dispersion shows the spec difference-plane failure plainly', () => {
  // A 3 px shift on a hard-ish edge: the difference plane is a 3 px pulse, so red undershoots the edge.
  const g = geometry({ width: 300, height: 60, tcaRedScale: 1.02, tcaBlueScale: 0.98 });
  const source = recordedEdge(g, 240);
  const region = { x: 200, y: 25, width: 80, height: 10 };
  const maxRedMinusGreen = (method: LensWarpMethod): number => {
    const { image } = warpLensCorrected(source, g, { method, region });
    let worst = 0;
    for (let j = 0; j < region.height; j += 1) {
      for (let i = 0; i < region.width; i += 1) {
        const k = (j * region.width + i) * 3;
        worst = Math.max(worst, Math.abs(image.data[k] - image.data[k + 1]));
      }
    }
    return worst;
  };

  it('per-channel and aligned-difference keep red on green; the spec variant puts it off by most of the edge', () => {
    expect(maxRedMinusGreen('per-channel')).toBeLessThan(0.1);
    expect(maxRedMinusGreen('difference-aligned')).toBeLessThan(0.15);
    expect(maxRedMinusGreen('difference-spec')).toBeGreaterThan(0.6);
  });

  it('the spec variant undershoots below the dark side of the edge', () => {
    const { image } = warpLensCorrected(source, g, { method: 'difference-spec', region });
    let lowest = Infinity;
    for (let j = 0; j < region.height; j += 1)
      for (let i = 0; i < region.width; i += 1) lowest = Math.min(lowest, image.data[(j * region.width + i) * 3]);
    expect(lowest).toBeLessThan(-0.3);
  });
});

describe('lens geometry hardening: auto-crop, lateral CA and warp coverage together', () => {
  function blankSource(g: LensGeometry): LensRgbImage {
    return { width: g.width, height: g.height, data: new Float32Array(g.width * g.height * 3) };
  }

  /** The crop rectangle rounded inward to whole pixels, as a caller must do before warping it. */
  function inwardRegion(rect: { x: number; y: number; width: number; height: number }) {
    const x = Math.ceil(rect.x);
    const y = Math.ceil(rect.y);
    return { x, y, width: Math.floor(rect.x + rect.width) - x, height: Math.floor(rect.y + rect.height) - y };
  }

  function uncovered(g: LensGeometry): number {
    const crop = computeInscribedAutoCrop(g);
    const result = warpLensCorrected(blankSource(g), g, { region: inwardRegion(crop.rect) });
    return result.coverage.reduce((count, value) => count + (value === 0 ? 1 : 0), 0);
  }

  it('crops so that red and blue also read only sensor pixels (lateral CA only, no distortion)', () => {
    const g = geometry({ tcaRedScale: 1.003, tcaBlueScale: 0.997 });
    const crop = computeInscribedAutoCrop(g);
    // Red reads 0.3 percent beyond the sensor edge at the frame edge, so a green-only crop would be scale 1.
    expect(crop.scale).toBeLessThan(1);
    expect(crop.scale).toBeGreaterThan(0.99);
    expect(uncovered(g)).toBe(0);
  });

  it('uses the channel scale in the right direction: both channels magnified is not the mirror of both reduced', () => {
    const magnified = geometry({ tcaRedScale: 1.004, tcaBlueScale: 1.002 });
    expect(computeInscribedAutoCrop(magnified).scale).toBeLessThan(0.997);
    expect(uncovered(magnified)).toBe(0);
    // Reduced scales read inside the sensor, so nothing needs cropping.
    const reduced = geometry({ tcaRedScale: 0.996, tcaBlueScale: 0.998 });
    expect(computeInscribedAutoCrop(reduced).scale).toBe(1);
    expect(uncovered(reduced)).toBe(0);
  });

  it('is exactly as tight as the magnifying channel requires, no tighter', () => {
    // With no distortion the binding channel is the most magnified one, at scale 1 / s.
    expect(computeInscribedAutoCrop(geometry({ tcaRedScale: 1.003, tcaBlueScale: 0.997 })).scale).toBeCloseTo(
      1 / 1.003,
      5
    );
    expect(computeInscribedAutoCrop(geometry({ tcaRedScale: 0.997, tcaBlueScale: 1.003 })).scale).toBeCloseTo(
      1 / 1.003,
      5
    );
    expect(computeInscribedAutoCrop(geometry({ tcaRedScale: 1.004, tcaBlueScale: 1.002 })).scale).toBeCloseTo(
      1 / 1.004,
      5
    );
  });

  it('crops tighter than green alone when a magnifying channel binds under pincushion', () => {
    const greenOnly = computeInscribedAutoCrop(geometry({ k1: 0.06 })).scale;
    expect(computeInscribedAutoCrop(geometry({ k1: 0.06, tcaBlueScale: 1.002 })).scale).toBeLessThan(greenOnly - 1e-4);
  });

  it('ignores a reducing channel near the barrel fold instead of failing to invert past the corner', () => {
    // A channel with scale <= 1 reads between the centre and green's point, so it can never bind. An
    // outline for it would invert radii past the corner, beyond this lens's fold.
    const greenOnly = computeInscribedAutoCrop(geometry({ k1: -0.1475 })).scale;
    expect(computeInscribedAutoCrop(geometry({ k1: -0.1475, tcaBlueScale: 0.997 })).scale).toBe(greenOnly);
    expect(() =>
      computeInscribedAutoCrop(geometry({ k1: -0.148, tcaRedScale: 1.003, tcaBlueScale: 0.999 }))
    ).not.toThrow();
  });

  it('still crops for a reducing channel when the optical centre is off the sensor (shift lens)', () => {
    // With the centre outside the sensor, a channel scaled by 0.99 about it reads outside the sensor
    // even where green reads inside, so the reducing channel can bind.
    const g = geometry({ principal: [650, 200], tcaBlueScale: 0.99 });
    expect(computeInscribedAutoCrop(g).scale).toBeLessThan(1);
    expect(uncovered(g)).toBe(0);
  });

  it('keeps full coverage inside the crop for pincushion plus lateral CA and for an off-centre principal point', () => {
    expect(uncovered(geometry({ k1: 0.06, tcaRedScale: 0.998, tcaBlueScale: 1.002 }))).toBe(0);
    expect(uncovered(geometry({ k1: 0.05, tcaRedScale: 1.002, principal: [330, 190] }))).toBe(0);
  });

  it('refuses an Upright homography that sends part of the sensor outline to infinity', () => {
    // w = 0.5 x - 150 vanishes at the top-edge midpoint x = 300 of the 600 px sensor.
    const upright: Mat3 = [1, 0, 0, 0, 1, 0, 0.5, 0, -150];
    expect(() => computeInscribedAutoCrop(geometry({ upright }))).toThrow(/infinity/);
  });

  it('rejects a non-finite principal point, a non-positive output region and non-finite CA scales', () => {
    const g = geometry();
    expect(() => computeInscribedAutoCrop(geometry({ principal: [Number.NaN, 200] }))).toThrow(/principal point/);
    expect(() => warpLensCorrected(blankSource(g), g, { region: { x: 0, y: 0, width: 0, height: 10 } })).toThrow(
      RangeError
    );
    expect(() => warpLensCorrected(blankSource(g), g, { region: { x: 0, y: 0, width: 10, height: -3 } })).toThrow(
      RangeError
    );
    expect(() => computeInscribedAutoCrop(geometry({ tcaRedScale: Number.POSITIVE_INFINITY }))).toThrow(
      /positive and finite/
    );
  });
});
