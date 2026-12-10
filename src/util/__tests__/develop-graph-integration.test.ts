import { describe, expect, it } from 'vitest';

import {
  ap1OklabChroma,
  buildCameraToAp1,
  mat3Apply,
  mat3Diagonal,
  mat3Multiply,
  temperatureTintToXyz,
  type DualIlluminantProfile,
  type Mat3,
  type Vec3,
} from '../develop-color.ts';
import { developHighlightsToAp1, type RgbImage } from '../highlight-recovery.ts';
import { computeInscribedAutoCrop, warpLensCorrected, type LensGeometry } from '../lens-geometry.ts';

// The Develop-graph stages that exist as CPU references, chained in spec order: camera profile and white
// balance (develop-color), highlight reconstruction in camera space (highlight-recovery), colour matrix to
// ACEScg, then the fused lens resample (lens-geometry). Each module has its own tests; these check the seams.

const WIDTH = 96;
const HEIGHT = 64;
const BASE_MATRIX: Mat3 = [1.1, -0.4, -0.15, -0.5, 1.35, 0.1, 0.03, 0.1, 0.8];
const TEMPERATURE = 5200;

function camera() {
  // Scale the profile so a scene-white neutral reads (1 / 2.2, 1, 1 / 1.7) on the sensor: gains (2.2, 1, 1.7).
  const white = mat3Apply(BASE_MATRIX, temperatureTintToXyz(TEMPERATURE, 0));
  const target: Vec3 = [1 / 2.2, 1, 1 / 1.7];
  const scale = mat3Diagonal([target[0] / white[0], target[1] / white[1], target[2] / white[2]]);
  const matrix = mat3Multiply(scale, BASE_MATRIX);
  const profile: DualIlluminantProfile = { colorMatrix1: matrix, colorMatrix2: matrix };
  return buildCameraToAp1(profile, TEMPERATURE, 0);
}

/** Scene intensity: a dim neutral field with one bright neutral highlight that blows out all channels. */
function sceneLevel(x: number, y: number): number {
  const d2 = (x - WIDTH / 2) ** 2 + (y - HEIGHT / 2) ** 2;
  return 0.25 + 3.2 * Math.exp(-d2 / (2 * 9 ** 2));
}

function sensorImage(gains: Vec3): RgbImage {
  const data = new Float32Array(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const level = sceneLevel(x, y);
      const i = (y * WIDTH + x) * 3;
      // Neutral light through the camera: R and B are divided by their gains, then every channel clips at 1.
      data[i] = Math.min(1, level / gains[0]);
      data[i + 1] = Math.min(1, level);
      data[i + 2] = Math.min(1, level / gains[2]);
    }
  }
  return { width: WIDTH, height: HEIGHT, data };
}

describe('develop graph: profile, highlights and lens together', () => {
  const cam = camera();
  const sensor = sensorImage(cam.wbGains);
  const { ap1, clipCount } = developHighlightsToAp1(sensor, { gains: cam.wbGains, wbToAp1: cam.wbToAp1 });

  it('derives the gains the scene was built with, so the stages agree on white balance', () => {
    expect(cam.wbGains[0]).toBeCloseTo(2.2, 6);
    expect(cam.wbGains[1]).toBe(1);
    expect(cam.wbGains[2]).toBeCloseTo(1.7, 6);
  });

  it('keeps unclipped neutral pixels neutral through camera profile, white balance and matrix', () => {
    let checked = 0;
    for (let i = 0; i < clipCount.length; i += 1) {
      if (clipCount[i] === 0) {
        const rgb: Vec3 = [ap1.data[i * 3], ap1.data[i * 3 + 1], ap1.data[i * 3 + 2]];
        expect(ap1OklabChroma(rgb)).toBeLessThan(5e-4);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(WIDTH * HEIGHT * 0.5);
  });

  it('leaves no magenta in the blown highlight: chroma stays low across the whole clipped transition', () => {
    let clipped = 0;
    let worst = 0;
    for (let i = 0; i < clipCount.length; i += 1) {
      if (clipCount[i] > 0) {
        clipped += 1;
        worst = Math.max(worst, ap1OklabChroma([ap1.data[i * 3], ap1.data[i * 3 + 1], ap1.data[i * 3 + 2]]));
      }
    }
    expect(clipped).toBeGreaterThan(100);
    expect(worst).toBeLessThan(0.03);
    expect(Array.from(ap1.data).every((value) => Number.isFinite(value))).toBe(true);
  });

  it('control: skipping recovery on the same scene leaves a strong magenta cast', () => {
    const plain: Float32Array = new Float32Array(sensor.data.length);
    for (let i = 0; i < sensor.width * sensor.height; i += 1) {
      const [r, g, b] = mat3Apply(cam.rawToAp1, [sensor.data[i * 3], sensor.data[i * 3 + 1], sensor.data[i * 3 + 2]]);
      plain[i * 3] = r;
      plain[i * 3 + 1] = g;
      plain[i * 3 + 2] = b;
    }
    let worst = 0;
    for (let i = 0; i < clipCount.length; i += 1) {
      worst = Math.max(worst, ap1OklabChroma([plain[i * 3], plain[i * 3 + 1], plain[i * 3 + 2]]));
    }
    expect(worst).toBeGreaterThan(0.08);
  });

  it('feeds the ACEScg image through the lens warp: full coverage inside the auto-crop, neutral stays neutral', () => {
    const geometry: LensGeometry = {
      width: WIDTH,
      height: HEIGHT,
      k1: 0.05,
      k2: 0,
      k3: 0,
      p1: 0,
      p2: 0,
      tcaRedScale: 1.002,
      tcaBlueScale: 0.998,
    };
    const crop = computeInscribedAutoCrop(geometry);
    const x = Math.ceil(crop.rect.x);
    const y = Math.ceil(crop.rect.y);
    const region = {
      x,
      y,
      width: Math.floor(crop.rect.x + crop.rect.width) - x,
      height: Math.floor(crop.rect.y + crop.rect.height) - y,
    };
    const warped = warpLensCorrected(ap1, geometry, { region });
    expect(warped.coverage.every((value) => value === 1)).toBe(true);
    // Away from the highlight the source is a flat neutral field, so any resample of it stays neutral.
    let flat = 0;
    for (let j = 0; j < region.height; j += 1) {
      for (let i = 0; i < region.width; i += 1) {
        const level = sceneLevel(region.x + i, region.y + j);
        if (level < 0.26) {
          const k = (j * region.width + i) * 3;
          const rgb: Vec3 = [warped.image.data[k], warped.image.data[k + 1], warped.image.data[k + 2]];
          expect(ap1OklabChroma(rgb)).toBeLessThan(1e-3);
          flat += 1;
        }
      }
    }
    expect(flat).toBeGreaterThan(200);
  });
});
