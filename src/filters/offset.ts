/**
 * Offset, CPU reference (PEWORK-247, FLT-08). Pure util, not wired to any UI.
 *
 * output(x, y) = input(x - dx, y - dy) for integer dx, dy. A source position outside the layer is
 * resolved by `mode`, matching Photoshop's three "Undefined Areas" choices:
 *   'wrap'        wrap around: the coordinate is taken modulo the layer size;
 *   'repeat'      repeat edge pixels: the coordinate is clamped to the nearest edge;
 *   'transparent' set to transparent: the pixel becomes (0, 0, 0, 0).
 * Pixels are copied exactly; nothing is resampled.
 *
 * Optional coverage mask m (0..255 per pixel): out = floor((src * (255 - m) + shifted * m + 127)
 * / 255) on all four channels, so m = 0 is a bit-exact copy. The input is never mutated.
 */

export interface OffsetImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export type OffsetMode = 'wrap' | 'repeat' | 'transparent';

const OFFSET_MODES: ReadonlySet<string> = new Set<OffsetMode>(['wrap', 'repeat', 'transparent']);

/** Source coordinate for `v` in 0..size-1, or -1 for a transparent pixel. */
const resolve = (coord: number, shift: number, size: number, mode: OffsetMode): number => {
  const v = coord - shift;
  if (v >= 0 && v < size) return v;
  // Reduce coordinate and shift separately: their difference can leave the safe-integer range.
  if (mode === 'wrap') return ((((coord % size) - (shift % size)) % size) + size) % size;
  if (mode === 'repeat') return v < 0 ? 0 : size - 1;
  return -1;
};

export function offset(
  image: OffsetImage,
  dx: number,
  dy: number,
  mode: OffsetMode,
  mask?: Uint8Array | Uint8ClampedArray
): OffsetImage {
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) throw new RangeError('dx and dy must be integers');
  if (!OFFSET_MODES.has(mode)) throw new RangeError(`unknown offset mode: ${String(mode)}`);
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('width and height must be non-negative integers');
  }
  if (data.length !== width * height * 4) throw new RangeError('data length must equal width * height * 4');
  if (mask !== undefined && mask.length !== width * height) {
    throw new RangeError('mask length must equal width * height');
  }

  const out = new Uint8ClampedArray(data.length);
  if (width === 0 || height === 0) return { width, height, data: out };
  // Unmasked wrap moves whole rows: each output row is its source row, rotated. Anything but this realm's own
  // Uint8ClampedArray takes the per-pixel loop.
  if (mask === undefined && mode === 'wrap' && Object.getPrototypeOf(data) === Uint8ClampedArray.prototype) {
    const rowBytes = width * 4;
    const split = resolve(0, dx, width, mode) * 4;
    for (let y = 0; y < height; y++) {
      const source = resolve(y, dy, height, mode) * rowBytes;
      const row = y * rowBytes;
      out.set(data.subarray(source + split, source + rowBytes), row);
      if (split > 0) out.set(data.subarray(source, source + split), row + rowBytes - split);
    }
    return { width, height, data: out };
  }
  for (let y = 0; y < height; y++) {
    const sy = resolve(y, dy, height, mode);
    for (let x = 0; x < width; x++) {
      const sx = resolve(x, dx, width, mode);
      const p = y * width + x;
      const o = p * 4;
      const s = sx < 0 || sy < 0 ? -1 : (sy * width + sx) * 4;
      const m = mask === undefined ? 255 : mask[p];
      for (let c = 0; c < 4; c++) {
        const shifted = s < 0 ? 0 : data[s + c];
        out[o + c] = m === 255 ? shifted : Math.floor((data[o + c] * (255 - m) + shifted * m + 127) / 255);
      }
    }
  }
  return { width, height, data: out };
}
