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
 * Pixels shown to the palette quantiser. Discarded (at or below the cutoff) pixels cannot reach the output, so a
 * translucent frame is reduced to visible pixels only (PEWORK-633). An opaque frame has no discarded pixels, but a
 * large one can still use the same deterministic sampler to bound palette training (PEWORK-1118). The sample is in
 * raster order and holds at most VISIBLE_SAMPLE_PIXELS, so its extra memory is bounded by 16 MiB instead of another
 * raster. The exported sampler returns a frame with no visible pixel as is; `encodeGif` trains no palette for one.
 */
const VISIBLE_SAMPLE_PIXELS = 4_194_304;

/**
 * Offset of the pixel kept in block `block`, of `length` pixels: MurmurHash3's 32-bit finaliser of the block index,
 * mod `length`. The finaliser is a fixed bijection with full avalanche, so every bit of the result depends on every bit
 * of the block index. A plain LCG would not do here: its low bits cycle with a short period (bit 0 alternates), and
 * `lcg(block) % 2` would phase-lock to two-pixel patterns exactly as the old even stride did. The hash is reduced in
 * 16-bit halves, ((hi mod length) * 2^16 + lo) mod length, which equals (hash >>> 0) % length but never leaves int32
 * while length <= 2^15 (production blocks are at most 1024 pixels), so V8 keeps the sampler's positions as small
 * integers: about 50 ms at 4 Mi + 1 visible pixels and 130 ms at 16 Mi on an M3 Pro, against about 200 ms and 390 ms
 * for the plain unsigned modulo, with the same picks.
 */
function blockOffset(block: number, length: number): number {
  let h = block | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  if (length > 0x8000) return (h >>> 0) % length;
  return ((((h >>> 16) % length) << 16) + (h & 0xffff)) % length;
}

/**
 * Above `cap` visible pixels the visible sequence is cut into blocks of ceil(visible / cap) and one pixel is kept per
 * block, at offset fmix32(block) mod the block's length (PEWORK-1061). An even stride kept the same offset in every
 * block and so saw one colour only of art whose period divides the stride. The pick depends on the visible sequence
 * alone, so the same frame always gives the same sample and the same GIF. `cap` exists for tests; production passes
 * the default.
 */
export function visiblePixelSample(data: Uint8ClampedArray, cap = VISIBLE_SAMPLE_PIXELS): Uint8ClampedArray {
  return visibleSampleOrNull(data, cap) ?? data;
}

/** `visiblePixelSample`, or null when no pixel is visible: one count answers both. */
function visibleSampleOrNull(data: Uint8ClampedArray, cap = VISIBLE_SAMPLE_PIXELS): Uint8ClampedArray | null {
  assertSampleCap(cap);
  const total = data.length >> 2;
  let visible = 0;
  for (let offset = 3; offset < data.length; offset += 4) {
    if (data[offset] > TRANSPARENT_ALPHA_THRESHOLD) visible += 1;
  }
  if (visible === 0) return null;
  if (visible === total && visible <= cap) return data;
  const blockLength = Math.ceil(visible / cap);
  const blocks = Math.ceil(visible / blockLength);
  // gifenc's quantize reads the whole backing buffer, so the sample is allocated at exactly its final length.
  const sample = new Uint8ClampedArray(blocks * 4);
  let block = 0;
  let next = blockOffset(0, Math.min(blockLength, visible));
  let seen = 0;
  for (let offset = 0; offset < data.length && block < blocks; offset += 4) {
    if (data[offset + 3] <= TRANSPARENT_ALPHA_THRESHOLD) continue;
    if (seen === next) {
      const written = block * 4;
      sample[written] = data[offset];
      sample[written + 1] = data[offset + 1];
      sample[written + 2] = data[offset + 2];
      sample[written + 3] = data[offset + 3];
      block += 1;
      const start = block * blockLength;
      if (block < blocks) next = start + blockOffset(block, Math.min(blockLength, visible - start));
    }
    seen += 1;
  }
  return sample;
}

/**
 * `visiblePixelSample` for a frame already known to be fully opaque, where the visible sequence is the raster itself:
 * the same pixels, read directly instead of found by counting the alpha bytes twice more (PEWORK-2259).
 */
function fullyOpaqueSample(data: Uint8ClampedArray, cap = VISIBLE_SAMPLE_PIXELS): Uint8ClampedArray {
  assertSampleCap(cap);
  const total = data.length >> 2;
  if (total <= cap) return data;
  const blockLength = Math.ceil(total / cap);
  const blocks = Math.ceil(total / blockLength);
  const sample = new Uint8ClampedArray(blocks * 4);
  for (let block = 0; block < blocks; block += 1) {
    const start = block * blockLength;
    const offset = (start + blockOffset(block, Math.min(blockLength, total - start))) * 4;
    sample[block * 4] = data[offset];
    sample[block * 4 + 1] = data[offset + 1];
    sample[block * 4 + 2] = data[offset + 2];
    sample[block * 4 + 3] = data[offset + 3];
  }
  return sample;
}

function assertSampleCap(cap: number): void {
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new RangeError('GIF sample cap must be a positive integer');
  }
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

/**
 * `sampleCap` only exists so tests can reach the bounded sampler with a small frame; callers leave it out, and the
 * sampler's own default (VISIBLE_SAMPLE_PIXELS) applies.
 */
export async function encodeGif(canvas: HTMLCanvasElement, sampleCap?: number): Promise<Blob> {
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
  const sample = hasTransparentPixels ? visibleSampleOrNull(data, sampleCap) : null;
  if (hasTransparentPixels && !sample) {
    // Nothing is drawn: every pixel takes the transparent slot, so there is nothing to train on or to match.
    palette = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ];
    index = new Uint8Array(width * height);
  } else if (sample) {
    // Slot 0 is reserved for transparency and the quantiser is shown only the visible pixels,
    // so discarded pixels cannot take palette entries from the colours that are drawn. (`quantize`
    // merges bins on RGB alone, so a transparent pixel left in its input could also be absorbed
    // into an opaque neighbour and leave no zero-alpha entry to search for.)
    const opaquePalette = quantize(sample, 255, {
      format: paletteFormat,
      oneBitAlpha: true,
    });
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
    // Keep partial-alpha frames on their existing full-raster path. Only fully opaque palette training is sampled;
    // index assignment below still sees every source pixel so omitted colours map through the learned palette.
    const paletteInput = hasTransparency ? data : fullyOpaqueSample(data, sampleCap);
    palette = quantize(paletteInput, 256, { format: paletteFormat, oneBitAlpha: hasTransparency });
    index = applyPalette(data, palette, paletteFormat);
  }

  const encoder = GIFEncoder();
  encoder.writeFrame(index, width, height, {
    palette,
    transparent: hasTransparentPixels,
    transparentIndex: 0,
  });
  encoder.finish();
  // The view, not `bytes()`: nothing more is written, and the Blob takes its own copy of exactly the view's range.
  const view = encoder.bytesView();
  const output =
    view.buffer instanceof ArrayBuffer
      ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
      : new Uint8Array(view);
  return new Blob([output], { type: 'image/gif' });
}
