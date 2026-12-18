import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { getCanvasImageData } from './raster-utils.ts';

// gifenc's `oneBitAlpha` binarises each quantised cluster's mean alpha against this
// threshold, so the wrapper has to agree with it on which pixels are transparent
// instead of inventing a second cut-off.
const TRANSPARENT_ALPHA_THRESHOLD = 127;

/**
 * The GIF logical screen descriptor carries each axis as an unsigned 16-bit field, so 65535 is
 * the largest geometry the format can express and the boundary is inclusive.
 */
const MAX_AXIS = 65535;

/**
 * Pixels the quantiser may be shown when the frame has discarded (at or below the cutoff) pixels. Their colour never
 * reaches the output, but left in the histogram they take palette entries away from the visible pixels (PEWORK-633).
 * The sample holds visible pixels only, in raster order. Above VISIBLE_SAMPLE_PIXELS visible pixels it takes an even
 * stride across them, so the extra memory is bounded by 16 MiB instead of a second raster, and the result stays
 * deterministic. A frame with no visible pixel is returned as is: its palette is never used.
 */
const VISIBLE_SAMPLE_PIXELS = 4_194_304;

export function visiblePixelSample(data: Uint8ClampedArray): Uint8ClampedArray {
  const total = data.length >> 2;
  let visible = 0;
  for (let offset = 3; offset < data.length; offset += 4) {
    if (data[offset] > TRANSPARENT_ALPHA_THRESHOLD) visible += 1;
  }
  if (visible === 0 || visible === total) return data;
  const stride = Math.max(1, Math.ceil(visible / VISIBLE_SAMPLE_PIXELS));
  const sample = new Uint8ClampedArray(Math.ceil(visible / stride) * 4);
  let seen = 0;
  let written = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 3] <= TRANSPARENT_ALPHA_THRESHOLD) continue;
    if (seen % stride === 0) {
      sample[written] = data[offset];
      sample[written + 1] = data[offset + 1];
      sample[written + 2] = data[offset + 2];
      sample[written + 3] = data[offset + 3];
      written += 4;
    }
    seen += 1;
  }
  return sample.subarray(0, written);
}

/** Index of the palette entry closest to the colour, never entry 0 (the reserved transparent slot). */
function nearestOpaqueIndex(palette: number[][], r: number, g: number, b: number, a: number): number {
  let best = 1;
  let bestDistance = Infinity;
  for (let candidate = 1; candidate < palette.length; candidate += 1) {
    const [pr, pg, pb, pa] = palette[candidate];
    const distance = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2 + (pa - a) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

export async function encodeGif(canvas: HTMLCanvasElement): Promise<Blob> {
  // The geometry is read off the canvas itself, not out of `getCanvasImageData`, because that
  // call allocates `width * height * 4` before it returns: a 70000×100000 canvas would cost
  // 28 GB of `getImageData` to produce a buffer this function then refuses, which is the
  // ordering every other budget in this directory gets right. `canvas.width`/`canvas.height`
  // are the same numbers `getImageData` reports — the spec makes `getImageData` fill in its own
  // `width`/`height` from the arguments it is given, which are these — so hoisting the guards
  // above the read loses no case, and the dimensions written into the logical screen descriptor
  // below now come from the one authority instead of from two that could drift.
  const { width, height } = canvas;
  if (!width || !height) {
    throw new Error('GIF dimensions must be greater than zero');
  }
  if (width > MAX_AXIS || height > MAX_AXIS) {
    throw new Error('GIF dimensions cannot exceed 65535 pixels');
  }

  const { data } = getCanvasImageData(canvas);

  // One strided pass over the alpha bytes only. Scanning all four channels through a
  // modulo predicate was the dominant cost of this path, and the early exit keeps a fully
  // opaque document down to a single sweep.
  let hasTransparency = false;
  let hasTransparentPixels = false;
  for (let offset = 3; offset < data.length; offset += 4) {
    const alpha = data[offset];
    if (alpha < 255) hasTransparency = true;
    if (alpha <= TRANSPARENT_ALPHA_THRESHOLD) {
      // This also implies `hasTransparency`, since a transparent pixel is not opaque.
      hasTransparentPixels = true;
      break;
    }
  }

  const paletteFormat = hasTransparency ? 'rgba4444' : 'rgb565';
  let palette: number[][];
  let index: Uint8Array;
  if (hasTransparentPixels) {
    // `quantize` merges colour bins on RGB alone and only binarises the surviving
    // clusters' mean alpha afterwards, so a transparent pixel can be absorbed into an
    // opaque neighbour and leave the palette with no zero-alpha entry at all. Reserve
    // slot 0 rather than searching for one the merge already destroyed.
    const opaquePalette = quantize(visiblePixelSample(data), 255, { format: paletteFormat, oneBitAlpha: true });
    palette = [[0, 0, 0, 0], ...opaquePalette];
    index = applyPalette(data, palette, paletteFormat);
    // The matcher measures distance over RGBA, so a dark pixel just above the cutoff can be nearer
    // to transparent black than to any opaque entry, and would then be written as transparent.
    // Slot 0 belongs to the pixels at or below the cutoff only: anything above it is moved to its
    // nearest opaque entry. The lookup is cached per 4-bit RGBA bin and the first pixel to reach a
    // bin decides it, which is the same approximation gifenc's applyPalette makes (it keys its own
    // cache by rgba4444 and matches the first pixel of each bin); the table is 128 KB, not a raster.
    const reassigned = new Int16Array(65536).fill(-1);
    for (let pixel = 0, pixels = data.length >> 2; pixel < pixels; pixel += 1) {
      const offset = pixel * 4;
      if (data[offset + 3] <= TRANSPARENT_ALPHA_THRESHOLD) {
        index[pixel] = 0;
      } else if (index[pixel] === 0 && palette.length > 1) {
        const key =
          ((data[offset] >> 4) << 12) |
          ((data[offset + 1] >> 4) << 8) |
          ((data[offset + 2] >> 4) << 4) |
          (data[offset + 3] >> 4);
        if (reassigned[key] < 0) {
          reassigned[key] = nearestOpaqueIndex(
            palette,
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3]
          );
        }
        index[pixel] = reassigned[key];
      }
    }
  } else {
    palette = quantize(data, 256, { format: paletteFormat, oneBitAlpha: hasTransparency });
    index = applyPalette(data, palette, paletteFormat);
  }

  const encoder = GIFEncoder();
  encoder.writeFrame(index, width, height, {
    palette,
    transparent: hasTransparentPixels,
    transparentIndex: 0,
  });
  encoder.finish();
  const bytes = encoder.bytes();
  const output = new Uint8Array(bytes.length);
  output.set(bytes);
  return new Blob([output.buffer], { type: 'image/gif' });
}
