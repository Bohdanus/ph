import { describe, expect, it } from 'vitest';

import {
  ap1Luminance,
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
import {
  BLOWOUT_END,
  BLOWOUT_START,
  blowoutToNeutral,
  cameraToAp1Image,
  developHighlightsToAp1,
  pullPushFill,
  recoverHighlightsCamera,
  smoothstep,
  type RgbImage,
} from '../highlight-recovery.ts';

// ---------------------------------------------------------------------------------------------------
// Camera used by the scene tests: white-balance gains of exactly (2.2, 1, 1.7)
// ---------------------------------------------------------------------------------------------------

const BASE_MATRIX: Mat3 = [1.1, -0.4, -0.15, -0.5, 1.35, 0.1, 0.03, 0.1, 0.8];
const WB_TEMPERATURE = 5200;
const NEUTRAL_TARGET: Vec3 = [1 / 2.2, 1, 1 / 1.7];

function buildTestCamera() {
  const base = mat3Apply(BASE_MATRIX, temperatureTintToXyz(WB_TEMPERATURE, 0));
  const scale = mat3Diagonal([NEUTRAL_TARGET[0] / base[0], NEUTRAL_TARGET[1] / base[1], NEUTRAL_TARGET[2] / base[2]]);
  const colorMatrix = mat3Multiply(scale, BASE_MATRIX);
  const profile: DualIlluminantProfile = { colorMatrix1: colorMatrix, colorMatrix2: colorMatrix };
  return buildCameraToAp1(profile, WB_TEMPERATURE, 0);
}

const CAMERA = buildTestCamera();
const GAINS = CAMERA.wbGains;

function image(width: number, height: number, fill: (x: number, y: number) => Vec3): RgbImage {
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fill(x, y);
      const i = (y * width + x) * 3;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  }
  return { width, height, data };
}

/** Sensor values a neutral scene of intensity `level` produces: R and B are divided by their gains. */
function neutralSensor(level: number): Vec3 {
  return [level / GAINS[0], level, level / GAINS[2]];
}

// ---------------------------------------------------------------------------------------------------
// Synthetic sunlit cloud (spec acceptance gate 1, without a Bayer mosaic)
// ---------------------------------------------------------------------------------------------------

const CLOUD_SIZE = 320;
const CLOUD_PEAK = 3.2;
// Green clips (scene level 1) at radius 100, so the green-clipped core is 200 px across.
const CLOUD_SIGMA = 100 / Math.sqrt(2 * Math.log(CLOUD_PEAK));

function hashNoise(x: number, y: number, channel: number): number {
  let h = (x * 374761393 + y * 668265263 + channel * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return ((h >>> 0) / 4294967296) * 2 - 1;
}

function cloudTruth(x: number, y: number, warmth: Vec3 = [1, 1, 1]): Vec3 {
  const dx = x - CLOUD_SIZE / 2;
  const dy = y - CLOUD_SIZE / 2;
  const envelope = CLOUD_PEAK * Math.exp(-(dx * dx + dy * dy) / (2 * CLOUD_SIGMA * CLOUD_SIGMA));
  const texture = 1 + 0.12 * (0.5 * Math.sin(x * 0.21 + 2 * Math.sin(y * 0.13)) + 0.5 * Math.sin(y * 0.17 - x * 0.05));
  const level = envelope * texture;
  // A slow warm/cool drift so the chrominance ratios the reconstruction diffuses are not constant.
  return [
    level * warmth[0] * (1 + 0.025 * Math.sin(x / 70)),
    level * warmth[1],
    level * warmth[2] * (1 - 0.03 * Math.cos(y / 90)),
  ];
}

type CloudScene = {
  truthCamera: RgbImage;
  truthAp1: RgbImage;
  sensor: RgbImage;
};

function buildCloud(warmth: Vec3 = [1, 1, 1]): CloudScene {
  const truthCamera = image(CLOUD_SIZE, CLOUD_SIZE, (x, y) => cloudTruth(x, y, warmth));
  const sensor = image(CLOUD_SIZE, CLOUD_SIZE, (x, y) => {
    const truth = cloudTruth(x, y, warmth);
    const channel = (value: number, gain: number, index: number): number =>
      Math.min(1, Math.max(0, (value + 0.003 * hashNoise(x, y, index)) / gain));
    return [channel(truth[0], GAINS[0], 0), channel(truth[1], GAINS[1], 1), channel(truth[2], GAINS[2], 2)];
  });
  return { truthCamera, truthAp1: cameraToAp1Image(truthCamera, CAMERA.wbToAp1), sensor };
}

function luminanceOf(ap1: RgbImage): Float32Array {
  const out = new Float32Array(ap1.width * ap1.height);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = ap1Luminance([ap1.data[i * 3], ap1.data[i * 3 + 1], ap1.data[i * 3 + 2]]);
  }
  return out;
}

function chromaOf(ap1: RgbImage, index: number): number {
  return ap1OklabChroma([ap1.data[index * 3], ap1.data[index * 3 + 1], ap1.data[index * 3 + 2]]);
}

/** Mean SSIM over masked pixels with a uniform 7x7 window. */
function maskedSsim(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  mask: boolean[],
  range: number
): number {
  const c1 = (0.01 * range) ** 2;
  const c2 = (0.03 * range) ** 2;
  const radius = 3;
  let total = 0;
  let count = 0;
  for (let y = radius; y < height - radius; y += 1) {
    for (let x = radius; x < width - radius; x += 1) {
      if (!mask[y * width + x]) continue;
      let sumA = 0;
      let sumB = 0;
      let sumAA = 0;
      let sumBB = 0;
      let sumAB = 0;
      const n = (2 * radius + 1) ** 2;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const va = a[(y + dy) * width + x + dx];
          const vb = b[(y + dy) * width + x + dx];
          sumA += va;
          sumB += vb;
          sumAA += va * va;
          sumBB += vb * vb;
          sumAB += va * vb;
        }
      }
      const meanA = sumA / n;
      const meanB = sumB / n;
      const varA = sumAA / n - meanA * meanA;
      const varB = sumBB / n - meanB * meanB;
      const cov = sumAB / n - meanA * meanB;
      total +=
        ((2 * meanA * meanB + c1) * (2 * cov + c2)) / ((meanA * meanA + meanB * meanB + c1) * (varA + varB + c2));
      count += 1;
    }
  }
  return total / count;
}

describe('smoothstep', () => {
  it('is 0 below, 1 above, 0.5 at the midpoint and monotone between', () => {
    expect(smoothstep(0.94, 0.995, 0.9)).toBe(0);
    expect(smoothstep(0.94, 0.995, 1)).toBe(1);
    expect(smoothstep(0, 1, 0.5)).toBeCloseTo(0.5, 12);
    let previous = -1;
    for (let i = 0; i <= 100; i += 1) {
      const value = smoothstep(0.94, 0.995, 0.94 + (0.055 * i) / 100);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
    expect(smoothstep(1, 1, 0.5)).toBe(0);
  });
});

describe('pullPushFill', () => {
  it('fills a large hole with the surrounding constant all the way to its core', () => {
    const size = 160;
    const values = new Float32Array(size * size).fill(0.7);
    const confidence = new Float32Array(size * size).fill(1);
    for (let y = 30; y < 130; y += 1) {
      for (let x = 30; x < 130; x += 1) {
        values[y * size + x] = 0;
        confidence[y * size + x] = 0;
      }
    }
    const filled = pullPushFill(values, confidence, size, size, 1);
    expect(filled[80 * size + 80]).toBeCloseTo(0.7, 5);
    expect(filled[31 * size + 31]).toBeCloseTo(0.7, 5);
  });

  it('keeps full-confidence pixels exactly and returns zero with no confidence anywhere', () => {
    const values = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const kept = pullPushFill(values, new Float32Array([1, 1, 1, 1]), 2, 2, 2);
    expect(Array.from(kept)).toEqual(Array.from(values));
    const none = pullPushFill(values, new Float32Array(4), 2, 2, 2);
    expect(Array.from(none)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('handles odd dimensions and several channels', () => {
    const width = 37;
    const height = 23;
    const values = new Float32Array(width * height * 2);
    const confidence = new Float32Array(width * height);
    for (let i = 0; i < width * height; i += 1) {
      values[i * 2] = 0.25;
      values[i * 2 + 1] = -1.5;
      confidence[i] = i % 5 === 0 ? 1 : 0;
    }
    const filled = pullPushFill(values, confidence, width, height, 2);
    for (let i = 0; i < width * height; i += 1) {
      expect(filled[i * 2]).toBeCloseTo(0.25, 5);
      expect(filled[i * 2 + 1]).toBeCloseTo(-1.5, 5);
    }
  });

  it("reaches a hole core that the spec's four Red-Black Laplace sweeps leave unfilled", () => {
    const size = 80;
    const inside = (x: number, y: number): boolean => x >= 20 && x < 60 && y >= 20 && y < 60;
    const values = new Float32Array(size * size);
    const confidence = new Float32Array(size * size);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        values[y * size + x] = inside(x, y) ? 0 : 1;
        confidence[y * size + x] = inside(x, y) ? 0 : 1;
      }
    }
    // Control: four Red-Black Gauss-Seidel sweeps of the Laplace equation over the hole.
    const field = values.slice();
    for (let sweep = 0; sweep < 4; sweep += 1) {
      for (const colour of [0, 1]) {
        for (let y = 1; y < size - 1; y += 1) {
          for (let x = 1; x < size - 1; x += 1) {
            if (!inside(x, y) || (x + y) % 2 !== colour) continue;
            field[y * size + x] =
              (field[y * size + x - 1] +
                field[y * size + x + 1] +
                field[(y - 1) * size + x] +
                field[(y + 1) * size + x]) /
              4;
          }
        }
      }
    }
    expect(field[40 * size + 40]).toBe(0);
    const filled = pullPushFill(values, confidence, size, size, 1);
    expect(filled[40 * size + 40]).toBeCloseTo(1, 5);
  });

  it('rejects mismatched buffers', () => {
    expect(() => pullPushFill(new Float32Array(3), new Float32Array(4), 2, 2, 1)).toThrow(RangeError);
  });
});

describe('recoverHighlightsCamera', () => {
  it('returns the plain white-balanced image when nothing is clipped', () => {
    const sensor = image(6, 5, (x, y) => [0.1 + 0.01 * x, 0.2 + 0.02 * y, 0.3 - 0.01 * x]);
    const { camera, clipCount } = recoverHighlightsCamera(sensor, { gains: GAINS });
    for (let i = 0; i < 30; i += 1) {
      expect(camera.data[i * 3]).toBeCloseTo(sensor.data[i * 3] * GAINS[0], 6);
      expect(camera.data[i * 3 + 1]).toBeCloseTo(sensor.data[i * 3 + 1] * GAINS[1], 6);
      expect(camera.data[i * 3 + 2]).toBeCloseTo(sensor.data[i * 3 + 2] * GAINS[2], 6);
      expect(clipCount[i]).toBe(0);
    }
  });

  it('rebuilds a clipped green channel from unclipped red and blue and leaves those two exactly as measured', () => {
    const level = 1.4;
    const sensor = image(9, 9, (x, y) =>
      x === 4 && y === 4 ? [level / GAINS[0], 1, level / GAINS[2]] : neutralSensor(0.5)
    );
    const { camera, clipCount } = recoverHighlightsCamera(sensor, { gains: GAINS });
    const i = 4 * 9 + 4;
    expect(clipCount[i]).toBeCloseTo(1, 6);
    expect(camera.data[i * 3]).toBeCloseTo(level, 5);
    expect(camera.data[i * 3 + 2]).toBeCloseTo(level, 5);
    expect(camera.data[i * 3 + 1]).toBeGreaterThan(1.39);
    expect(camera.data[i * 3 + 1]).toBeLessThan(1.41);
    // The naive result would have left green at 1.0 against 1.4 on the other channels.
    expect(1.0 * GAINS[1]).toBeLessThan(1.1);
  });

  it('does not touch unclipped channels of a partly clipped pixel (no hue shift on saturated colour)', () => {
    const saturated: Vec3 = [0.05, 0.2, 0.96];
    const sensor = image(9, 9, (x, y) => (x === 4 && y === 4 ? saturated : neutralSensor(0.5)));
    const { camera } = recoverHighlightsCamera(sensor, { gains: GAINS });
    const i = 4 * 9 + 4;
    expect(camera.data[i * 3]).toBeCloseTo(saturated[0] * GAINS[0], 6);
    expect(camera.data[i * 3 + 1]).toBeCloseTo(saturated[1] * GAINS[1], 6);
    expect(camera.data[i * 3 + 2]).toBeGreaterThanOrEqual(saturated[2] * GAINS[2] - 1e-6);
  });

  it('counts clipping with the spec smoothstep window, 0.94 to 0.995 of the sensor range', () => {
    const probe = (greenSensor: number): number => {
      const sensor = image(9, 9, (x, y) => (x === 4 && y === 4 ? [0.3, greenSensor, 0.3] : neutralSensor(0.5)));
      return recoverHighlightsCamera(sensor, { gains: GAINS }).clipCount[4 * 9 + 4];
    };
    expect(probe(0.93)).toBe(0);
    expect(probe(0.9675)).toBeCloseTo(0.5, 5);
    expect(probe(0.995)).toBeCloseTo(1, 6);
    expect(probe(1)).toBeCloseTo(1, 6);
  });

  it('changes continuously as a channel approaches clipping, with no jump at the first sign of clipping', () => {
    let previous = Number.NaN;
    for (let step = 0; step <= 40; step += 1) {
      const greenSensor = 0.93 + step * 0.002;
      const sensor = image(9, 9, (x, y) =>
        x === 4 && y === 4 ? [1.2 / GAINS[0], greenSensor, 1.2 / GAINS[2]] : neutralSensor(0.5)
      );
      const green = recoverHighlightsCamera(sensor, { gains: GAINS }).camera.data[(4 * 9 + 4) * 3 + 1];
      if (!Number.isNaN(previous)) {
        expect(green).toBeGreaterThanOrEqual(previous - 1e-6);
        expect(green - previous).toBeLessThan(0.08);
      }
      previous = green;
    }
  });

  it('stays finite when a sensor value sits a little below zero after black subtraction', () => {
    const sensor: RgbImage = {
      width: 4,
      height: 1,
      data: Float32Array.from([-0.001, 0.2, 0.1, 0.5, 0.5, 0.5, 1, 1, 0.6, 1, 1, 1]),
    };
    const { camera } = recoverHighlightsCamera(sensor, { gains: GAINS });
    expect(Array.from(camera.data).every(Number.isFinite)).toBe(true);
    // The unclipped pixels come back exactly as measured.
    expect(camera.data[0]).toBeCloseTo(-0.001 * GAINS[0], 6);
    expect(camera.data[4]).toBeCloseTo(0.5 * GAINS[1], 6);
  });

  it('does not take a chroma ratio from a near-black neighbour', () => {
    // A near-black pixel's ratio is noise: log(0.05 / 1e-4). It used to push a clipped (1, 1, 1)
    // neighbour's red to about 66.
    const sensor: RgbImage = { width: 2, height: 1, data: Float32Array.from([0.005, 0, 0.005, 1, 1, 1]) };
    const { camera } = recoverHighlightsCamera(sensor, { gains: [1, 1, 1] });
    for (const value of camera.data.slice(3)) {
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThan(1.5);
    }
  });

  it('returns a non-finite pixel as measured without poisoning its finite channels', () => {
    const sensor: RgbImage = { width: 2, height: 1, data: Float32Array.from([Infinity, 1, 1, 0.4, 0.5, 0.3]) };
    const { camera, clipCount } = recoverHighlightsCamera(sensor, { gains: [1, 1, 1] });
    expect(Array.from(camera.data.slice(0, 3))).toEqual([Infinity, 1, 1]);
    const blown = blowoutToNeutral(camera, clipCount);
    expect(Array.from(blown.data.slice(0, 3))).toEqual([Infinity, 1, 1]);
  });

  it('keeps a non-finite pixel out of the fill for its neighbours', () => {
    const sensor: RgbImage = {
      width: 3,
      height: 1,
      data: Float32Array.from([Number.NaN, 0.2, 0.1, 0.4, 0.5, 0.3, 1, 1, 1]),
    };
    const { camera } = recoverHighlightsCamera(sensor, { gains: GAINS });
    expect(Array.from(camera.data.slice(3)).every(Number.isFinite)).toBe(true);
  });

  it('never lowers a channel and keeps every value finite', () => {
    const { sensor } = buildCloud();
    const { camera } = recoverHighlightsCamera(sensor, { gains: GAINS });
    // Collect violations and assert once: one expect per value took about 4 s, near the timeout.
    const nonFinite: number[] = [];
    const lowered: number[] = [];
    for (let i = 0; i < sensor.data.length; i += 1) {
      if (!Number.isFinite(camera.data[i])) nonFinite.push(i);
      if (camera.data[i]! < sensor.data[i]! * GAINS[i % 3]! - 1e-5) lowered.push(i);
    }
    expect(nonFinite).toEqual([]);
    expect(lowered).toEqual([]);
  });

  it('strength 0 is the plain white-balanced image and strength blends toward the reconstruction', () => {
    const sensor = image(9, 9, (x, y) =>
      x === 4 && y === 4 ? [1.4 / GAINS[0], 1, 1.4 / GAINS[2]] : neutralSensor(0.5)
    );
    const full = recoverHighlightsCamera(sensor, { gains: GAINS, strength: 1 });
    const none = recoverHighlightsCamera(sensor, { gains: GAINS, strength: 0 });
    const half = recoverHighlightsCamera(sensor, { gains: GAINS, strength: 0.5 });
    const i = 4 * 9 + 4;
    expect(none.camera.data[i * 3 + 1]).toBeCloseTo(1 * GAINS[1], 6);
    expect(half.camera.data[i * 3 + 1]).toBeCloseTo((none.camera.data[i * 3 + 1] + full.camera.data[i * 3 + 1]) / 2, 5);
  });

  it('rejects bad input', () => {
    const sensor = image(2, 2, () => [0.1, 0.1, 0.1]);
    expect(() => recoverHighlightsCamera(sensor, { gains: [2, 0, 1] })).toThrow(RangeError);
    expect(() => recoverHighlightsCamera(sensor, { gains: GAINS, strength: 1.5 })).toThrow(RangeError);
    expect(() => recoverHighlightsCamera({ width: 2, height: 2, data: new Float32Array(5) }, { gains: GAINS })).toThrow(
      RangeError
    );
  });
});

describe('magenta-free blown highlights (spec acceptance gate 1, demosaiced synthetic scene)', () => {
  const scene = buildCloud();
  const pixels = CLOUD_SIZE * CLOUD_SIZE;
  const neutral = developHighlightsToAp1(scene.sensor, { gains: GAINS, wbToAp1: CAMERA.wbToAp1 });
  const naive = developHighlightsToAp1(scene.sensor, { gains: GAINS, wbToAp1: CAMERA.wbToAp1, strength: 0 });
  const literal = developHighlightsToAp1(scene.sensor, { gains: GAINS, wbToAp1: CAMERA.wbToAp1, blowout: 'oklab' });
  const clipCount = neutral.clipCount;

  const clipped: number[] = [];
  const band: boolean[] = new Array(pixels).fill(false);
  const core: number[] = [];
  const nearCore: number[] = [];
  for (let i = 0; i < pixels; i += 1) {
    if (clipCount[i] > 0.05) clipped.push(i);
    if (clipCount[i] >= 0.5 && clipCount[i] <= 2.05) band[i] = true;
    if (clipCount[i] >= 2.999) core.push(i);
    if (clipCount[i] >= 1.9 && clipCount[i] <= 2.1) nearCore.push(i);
  }

  it('builds the scene the gate describes: a 200 px green-clipped core, red and blue clipping only at the centre', () => {
    const greenClipped = clipped.filter((i) => scene.sensor.data[i * 3 + 1] >= 0.995).length;
    expect(Math.sqrt((4 * greenClipped) / Math.PI)).toBeGreaterThan(190);
    expect(Math.sqrt((4 * greenClipped) / Math.PI)).toBeLessThan(215);
    expect(core.length).toBeGreaterThan(5000);
    const rimIndex = 160 * CLOUD_SIZE + 160 - 90;
    expect(clipCount[rimIndex]).toBeCloseTo(1, 1);
    expect(scene.sensor.data[rimIndex * 3]).toBeLessThan(0.94);
    expect(scene.sensor.data[rimIndex * 3 + 2]).toBeLessThan(0.94);
  });

  it('the scene itself has near-neutral chroma, so a chroma limit measures the reconstruction, not the scene', () => {
    let worst = 0;
    for (const i of clipped) worst = Math.max(worst, chromaOf(scene.truthAp1, i));
    expect(worst).toBeLessThan(0.01);
  });

  it('control: without recovery the clipped transition carries a strong magenta spike', () => {
    let worst = 0;
    for (const i of clipped) worst = Math.max(worst, chromaOf(naive.ap1, i));
    expect(worst).toBeGreaterThan(0.05);
  });

  it('keeps Oklab chroma below 0.015 everywhere across the clipped transition', () => {
    let worst = 0;
    for (const i of clipped) worst = Math.max(worst, chromaOf(neutral.ap1, i));
    expect(worst).toBeLessThan(0.015);
  });

  it('recovers rim structure with SSIM above 0.92 against the unclipped truth, where no recovery falls short', () => {
    const truth = luminanceOf(scene.truthAp1);
    const range = CLOUD_PEAK * 1.2;
    const recovered = maskedSsim(luminanceOf(neutral.ap1), truth, CLOUD_SIZE, CLOUD_SIZE, band, range);
    const unrecovered = maskedSsim(luminanceOf(naive.ap1), truth, CLOUD_SIZE, CLOUD_SIZE, band, range);
    expect(recovered).toBeGreaterThan(0.92);
    expect(unrecovered).toBeLessThan(0.92);
    expect(recovered).toBeGreaterThan(unrecovered);
  });

  it('does not leave a luminance dip in the blown core; the spec-literal Oklab variant does', () => {
    const mean = (ap1: RgbImage, indices: number[]): number => {
      const lum = luminanceOf(ap1);
      return indices.reduce((sum, i) => sum + lum[i], 0) / indices.length;
    };
    const ring = mean(neutral.ap1, nearCore);
    expect(mean(neutral.ap1, core)).toBeGreaterThanOrEqual(ring * 0.97);
    expect(mean(literal.ap1, core)).toBeLessThan(ring * 0.8);
  });

  it('leaves pixels with no clipping identical to the plain white-balanced image', () => {
    const plain = cameraToAp1Image(
      recoverHighlightsCamera(scene.sensor, { gains: GAINS, strength: 0 }).camera,
      CAMERA.wbToAp1
    );
    // Worst difference, asserted once: one toBeCloseTo per channel took about 4 s, close to the timeout.
    // The bound is toBeCloseTo(_, 6)'s own: |difference| < 5e-7.
    let checked = 0;
    let worst = 0;
    for (let i = 0; i < pixels; i += 1) {
      if (clipCount[i] !== 0) continue;
      checked += 1;
      for (let k = 0; k < 3; k += 1) {
        const difference = Math.abs(neutral.ap1.data[i * 3 + k]! - plain.data[i * 3 + k]!);
        // Math.max keeps a NaN (a plain comparison would let the next finite value overwrite it).
        worst = Math.max(worst, difference);
      }
    }
    expect(worst).toBeLessThan(5e-7);
    expect(checked).toBeGreaterThan(20000);
  });

  it('uses the spec blowout window', () => {
    expect(BLOWOUT_START).toBe(2.2);
    expect(BLOWOUT_END).toBe(2.95);
  });
});

describe('diffused chrominance on a strongly tinted cloud', () => {
  const warmth: Vec3 = [1.3, 1, 0.75];
  const scene = buildCloud(warmth);
  const result = developHighlightsToAp1(scene.sensor, { gains: GAINS, wbToAp1: CAMERA.wbToAp1 });
  const pixels = CLOUD_SIZE * CLOUD_SIZE;

  it("reconstructs the cloud's own colour where at least one channel is still valid, not a neutral", () => {
    let compared = 0;
    let worst = 0;
    let truthChroma = 0;
    for (let i = 0; i < pixels; i += 1) {
      if (result.clipCount[i] < 0.5 || result.clipCount[i] > 2.05) continue;
      compared += 1;
      worst = Math.max(worst, Math.abs(chromaOf(result.ap1, i) - chromaOf(scene.truthAp1, i)));
      truthChroma = Math.max(truthChroma, chromaOf(scene.truthAp1, i));
    }
    expect(compared).toBeGreaterThan(10000);
    // The scene is clearly coloured, so a neutral reconstruction would be off by about the full chroma.
    expect(truthChroma).toBeGreaterThan(0.03);
    expect(worst).toBeLessThan(0.01);
  });
});

describe('highlight recovery hardening', () => {
  it('pullPushFill returns zero for a single pixel without confidence, like every larger image', () => {
    expect(Array.from(pullPushFill(new Float32Array([5, 7]), new Float32Array([0]), 1, 1, 2))).toEqual([0, 0]);
    expect(Array.from(pullPushFill(new Float32Array([5, 7]), new Float32Array([1]), 1, 1, 2))).toEqual([5, 7]);
  });

  it('pullPushFill treats non-finite samples as confidence 0 and clamps confidence to [0, 1]', () => {
    const width = 4;
    const height = 4;
    const values = new Float32Array(width * height).fill(3);
    const confidence = new Float32Array(width * height).fill(1);
    values[5] = Number.NaN;
    values[9] = Number.POSITIVE_INFINITY;
    confidence[6] = Number.NaN;
    confidence[10] = 7;
    confidence[11] = -2;
    const filled = pullPushFill(values, confidence, width, height, 1);
    for (const value of filled) {
      expect(value).toBeCloseTo(3, 5);
    }
  });

  // Neighbours (0.9, 0.6, 0.6) carry a red:green ratio of 1.5. The target's red is clipped, so red is rebuilt as 1.5 x green.
  function ratioScene(poison?: (data: Float32Array) => void): { data: Float32Array; target: number } {
    const scene = image(8, 8, (x, y) => (x === 3 && y === 3 ? [1, 0.8, 0.8] : [0.9, 0.6, 0.6]));
    poison?.(scene.data);
    return { data: scene.data, target: (3 * 8 + 3) * 3 };
  }

  it('rebuilds a clipped red channel from the neighbour ratio (control for the poison tests)', () => {
    const { data, target } = ratioScene();
    const out = recoverHighlightsCamera({ width: 8, height: 8, data }, { gains: [1, 1, 1] }).camera.data;
    expect(out[target]).toBeCloseTo(1.2, 2);
  });

  it('one NaN or infinite sensor pixel does not corrupt any other pixel', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { data, target } = ratioScene((d) => {
        const p = (6 * 8 + 6) * 3;
        d[p] = bad;
        d[p + 1] = bad;
        d[p + 2] = bad;
      });
      const result = recoverHighlightsCamera({ width: 8, height: 8, data }, { gains: [1, 1, 1] });
      const out = result.camera.data;
      expect(out[target]).toBeCloseTo(1.2, 2);
      // The corrupt sample counts as unclipped and is passed through as measured.
      expect(result.clipCount[6 * 8 + 6]).toBe(0);
      expect(Object.is(out[(6 * 8 + 6) * 3], bad)).toBe(true);
      for (let i = 0; i < out.length; i += 1) {
        if (i < (6 * 8 + 6) * 3 || i >= (6 * 8 + 6) * 3 + 3) {
          expect(Number.isFinite(out[i])).toBe(true);
        }
      }
    }
  });

  it('a negative sample from black-level subtraction keeps the whole result finite', () => {
    const { data, target } = ratioScene((d) => {
      const p = (6 * 8 + 6) * 3;
      d[p] = -0.02;
      d[p + 1] = 0.3;
      d[p + 2] = -0.01;
    });
    const out = recoverHighlightsCamera({ width: 8, height: 8, data }, { gains: [2.2, 1, 1.7] }).camera.data;
    expect(out.every((value) => Number.isFinite(value))).toBe(true);
    expect(out[target]).toBeGreaterThan(0);
  });
});
