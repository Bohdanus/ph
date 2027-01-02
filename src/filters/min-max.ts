/**
 * Minimum and Maximum, CPU reference (PEWORK-247, FLT-08). Pure util, not wired to any UI.
 *
 * Square (2r+1) x (2r+1) window, radius 1..100, clamp-to-edge (a coordinate outside the layer reads
 * the nearest edge pixel). Per channel:
 *  - R, G, B: the minimum (or maximum) over the window's pixels with alpha > 0; a pixel whose
 *    window holds no such pixel keeps its own colour (transparent colour must not spread).
 *  - Alpha: the minimum (or maximum) over every pixel in the window.
 *
 * Implementation: the square window is separable (the minimum of the row minima), and each 1-D
 * pass uses van Herk / Gil-Werman, so the cost does not depend on the radius. A transparent pixel
 * enters the colour planes as a sentinel no real value reaches (256 for minimum, -1 for maximum),
 * so it never wins; a result still equal to the sentinel means "no pixel with alpha > 0".
 *
 * Optional coverage mask m (0..255 per pixel): out = floor((src * (255 - m) + filtered * m + 127)
 * / 255) on all four channels, so m = 0 is a bit-exact copy. The input is never mutated.
 */

export interface MinMaxImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export type MinMaxKind = 'minimum' | 'maximum';

export const MIN_MAX_MAX_RADIUS = 100;

/**
 * One clamped sliding-window pass over `count` lines of `length` samples. Sample j of line l is
 * `src[l * lineStep + j * sampleStep]`; the result goes to the same position in `dst`.
 */
function slidingPass(
  src: Int16Array,
  dst: Int16Array,
  count: number,
  length: number,
  lineStep: number,
  sampleStep: number,
  radius: number,
  pick: (a: number, b: number) => number
): void {
  const k = 2 * radius + 1;
  const padded = length + 2 * radius;
  const ext = new Int16Array(padded);
  const prefix = new Int16Array(padded);
  const suffix = new Int16Array(padded);
  for (let l = 0; l < count; l++) {
    const base = l * lineStep;
    for (let i = 0; i < padded; i++) {
      const j = Math.min(length - 1, Math.max(0, i - radius));
      ext[i] = src[base + j * sampleStep];
    }
    for (let i = 0; i < padded; i++) prefix[i] = i % k === 0 ? ext[i] : pick(prefix[i - 1], ext[i]);
    for (let i = padded - 1; i >= 0; i--) {
      suffix[i] = i === padded - 1 || (i + 1) % k === 0 ? ext[i] : pick(suffix[i + 1], ext[i]);
    }
    // Output j covers ext[j .. j + k - 1]: the suffix of its first block and the prefix of the next.
    for (let j = 0; j < length; j++) dst[base + j * sampleStep] = pick(suffix[j], prefix[j + k - 1]);
  }
}

export function minMaxFilter(
  image: MinMaxImage,
  radius: number,
  kind: MinMaxKind,
  mask?: Uint8Array | Uint8ClampedArray
): MinMaxImage {
  if (!Number.isInteger(radius) || radius < 1 || radius > MIN_MAX_MAX_RADIUS) {
    throw new RangeError(`radius must be an integer in 1..${MIN_MAX_MAX_RADIUS}`);
  }
  if (kind !== 'minimum' && kind !== 'maximum') throw new RangeError(`unknown kind: ${String(kind)}`);
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('width and height must be non-negative integers');
  }
  if (data.length !== width * height * 4) throw new RangeError('data length must equal width * height * 4');
  if (mask !== undefined && mask.length !== width * height) {
    throw new RangeError('mask length must equal width * height');
  }

  const pixels = width * height;
  const out = new Uint8ClampedArray(data.length);
  if (pixels === 0) return { width, height, data: out };

  const pick = kind === 'minimum' ? Math.min : Math.max;
  const sentinel = kind === 'minimum' ? 256 : -1;
  const plane = new Int16Array(pixels);

  for (let c = 0; c < 4; c++) {
    for (let p = 0; p < pixels; p++) {
      plane[p] = c === 3 || data[p * 4 + 3] > 0 ? data[p * 4 + c] : sentinel;
    }
    // Each pass snapshots a complete line before writing it; rows and columns are disjoint within a pass.
    slidingPass(plane, plane, height, width, width, 1, radius, pick);
    slidingPass(plane, plane, width, height, 1, width, radius, pick);
    // Blend this channel straight into `out` from the ORIGINAL data (alpha included), so no
    // full-frame filtered plane is kept and `out` is never read back.
    for (let p = 0; p < pixels; p++) {
      const o = p * 4 + c;
      const filtered = plane[p] === sentinel ? data[o] : plane[p];
      const m = mask === undefined ? 255 : mask[p];
      out[o] = Math.floor((data[o] * (255 - m) + filtered * m + 127) / 255);
    }
  }
  return { width, height, data: out };
}

/** Filter > Other > Minimum. */
export const minimumFilter = (image: MinMaxImage, radius: number, mask?: Uint8Array | Uint8ClampedArray) =>
  minMaxFilter(image, radius, 'minimum', mask);

/** Filter > Other > Maximum. */
export const maximumFilter = (image: MinMaxImage, radius: number, mask?: Uint8Array | Uint8ClampedArray) =>
  minMaxFilter(image, radius, 'maximum', mask);
