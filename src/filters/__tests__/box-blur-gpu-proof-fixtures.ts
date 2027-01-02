import type { BoxBlurImage } from '../box-blur.ts';

/** Fixed field order matches RGBA32UI and the shader's vec4 lanes. */
function multiplicity(coord: number, center: number, last: number, radius: number): number {
  return (
    1 + (coord === 0 ? Math.max(0, radius - center) : 0) + (coord === last ? Math.max(0, center + radius - last) : 0)
  );
}

/** Arithmetic transcription of the two dormant shaders, not a CPU fallback. */
export function emulateBoxBlurShaders(image: BoxBlurImage, radius: number): Uint8ClampedArray {
  const { width, height, data } = image;
  const pass1 = new Uint32Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const o = 4 * (y * width + x);
      for (let sx = Math.max(0, x - radius); sx <= Math.min(width - 1, x + radius); ++sx) {
        const s = 4 * (y * width + sx);
        const a = data[s + 3];
        const weight = multiplicity(sx, x, width - 1, radius);
        for (let c = 0; c < 3; ++c) {
          pass1[o + c] = (pass1[o + c] + data[s + c] * a * weight) >>> 0;
        }
        pass1[o + 3] = (pass1[o + 3] + a * weight) >>> 0;
      }
    }
  }
  const output = new Uint8ClampedArray(data.length);
  const area = (2 * radius + 1) ** 2;
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const sum = new Uint32Array(4);
      for (let sy = Math.max(0, y - radius); sy <= Math.min(height - 1, y + radius); ++sy) {
        const t = 4 * (sy * width + x);
        const weight = multiplicity(sy, y, height - 1, radius);
        for (let c = 0; c < 4; ++c) sum[c] = (sum[c] + pass1[t + c] * weight) >>> 0;
      }
      const o = 4 * (y * width + x);
      for (let c = 0; c < 3; ++c) {
        output[o + c] = sum[3] === 0 ? data[o + c] : Math.floor(((sum[c] + (sum[3] >>> 1)) >>> 0) / sum[3]);
      }
      output[o + 3] = Math.floor(((sum[3] + (area >>> 1)) >>> 0) / area);
    }
  }
  return output;
}

/** Independent literal 2D reference: visits every clamped offset, no separability or edge weights. */
export function literalBoxBlur(image: BoxBlurImage, radius: number): Uint8ClampedArray {
  const { width, height, data } = image;
  const result = new Uint8ClampedArray(data.length);
  const area = (2 * radius + 1) ** 2;
  const clamp = (v: number, last: number) => Math.min(Math.max(0, v), last);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = -radius; dy <= radius; ++dy) {
        const row = clamp(y + dy, height - 1) * width;
        for (let dx = -radius; dx <= radius; ++dx) {
          const s = 4 * (row + clamp(x + dx, width - 1));
          const alpha = data[s + 3];
          a += alpha;
          r += data[s] * alpha;
          g += data[s + 1] * alpha;
          b += data[s + 2] * alpha;
        }
      }
      const o = 4 * (y * width + x);
      result[o] = a === 0 ? data[o] : Math.floor((r + Math.floor(a / 2)) / a);
      result[o + 1] = a === 0 ? data[o + 1] : Math.floor((g + Math.floor(a / 2)) / a);
      result[o + 2] = a === 0 ? data[o + 2] : Math.floor((b + Math.floor(a / 2)) / a);
      result[o + 3] = Math.floor((a + Math.floor(area / 2)) / area);
    }
  }
  return result;
}

export type BoxBlurProofCase = { name: string; radius: number; image: BoxBlurImage };

function fixture(name: string, radius: number, width: number, height: number, rgba: number[]): BoxBlurProofCase {
  return { name, radius, image: { width, height, data: Uint8ClampedArray.from(rgba) } };
}

// Keep the hardware qualification corpus small. The unit test expands it across all 100 radii.
export function boxBlurProofCases(): BoxBlurProofCase[] {
  const cases: BoxBlurProofCase[] = [
    fixture('uint32 maximum, singleton both tails', 100, 1, 1, [255, 255, 255, 255]),
    fixture('hidden singleton RGB', 100, 1, 1, [231, 15, 73, 0]),
    fixture('rounded zero alpha but nonzero sum', 1, 2, 1, [0, 255, 0, 0, 255, 0, 0, 1]),
    fixture('distinct hidden RGB', 100, 2, 2, [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 0]),
    fixture('signed overflow thin horizontal', 100, 3, 1, [254, 248, 253, 255, 251, 255, 247, 254, 255, 243, 255, 253]),
    fixture('signed overflow thin vertical', 100, 1, 3, [254, 248, 253, 255, 251, 255, 247, 254, 255, 243, 255, 253]),
    fixture('selection endpoints and partial alpha', 1, 3, 1, [0, 255, 0, 0, 255, 0, 0, 100, 0, 0, 255, 255]),
  ];
  let seed = 0xc077246b;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) & 255;
  };
  for (const [width, height] of [
    [1, 7],
    [9, 1],
    [2, 3],
    [7, 4],
    [19, 13],
  ]) {
    for (const radius of [1, 2, 10, 50, 100]) {
      const rgba = Array.from({ length: width * height * 4 }, (_, i) => {
        const byte = next();
        if (i % 4 !== 3) return byte;
        const kind = next() % 3;
        return kind === 0 ? 0 : kind === 1 ? byte & 3 : byte;
      });
      cases.push(fixture(`seeded ${width}x${height} r=${radius}`, radius, width, height, rgba));
    }
  }
  return cases;
}
