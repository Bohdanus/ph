import { decode, encode } from '@jsquash/avif';
import { init as initAvifEncoder } from '@jsquash/avif/encode';
import avifEncoderWasmUrl from '@jsquash/avif/codec/enc/avif_enc.wasm?url';
import avifThreadedEncoderWasmUrl from '@jsquash/avif/codec/enc/avif_enc_mt.wasm?url';
import { getCanvasImageData, imageDataToImage } from './raster-utils.ts';
import { MAX_AVIF_PIXELS } from '../util/raster-limits.ts';

let encoderReady: Promise<unknown> | undefined;

/** Resolve codec assets through Vite in both development and production builds. */
export function ensureAvifEncoderReady(): Promise<unknown> {
  if (!encoderReady) {
    encoderReady = initAvifEncoder({
      locateFile: (file: string, prefix: string) => {
        if (file === 'avif_enc.wasm') return avifEncoderWasmUrl;
        if (file === 'avif_enc_mt.wasm') return avifThreadedEncoderWasmUrl;
        return prefix + file;
      },
    }).catch((error: unknown) => {
      encoderReady = undefined;
      throw error;
    });
  }
  return encoderReady;
}

/**
 * Refuse to rasterise an image larger than this many pixels — 80 MP, which is 320 MB of RGBA
 * on the canvas, the ImageData copy and the data URL. The 80 MP value is a product limit, not a
 * security constant; it currently sits below the 100 MP document-creation ceiling (HANDOFF.md §45).
 * `assertPixelBudget` is the single place the rule lives, so the encoder cannot drift from the
 * decoder and write a file this build then refuses to reopen. Above the ceiling the file is
 * rejected, never clamped or
 * downscaled: a clamp silently hands the user a smaller image than the one they opened.
 */
function assertPixelBudget(width: number, height: number, action: 'open' | 'save') {
  // The shape of the geometry has to be checked before the budget is applied to it. `decode`
  // hands back whatever the file declared, so width and height can arrive negative, fractional
  // or `NaN` — and `width * height > MAX_AVIF_PIXELS` is false for every one of those, so the
  // budget waves them through to `createImageData(-5, -3)`, where the DOM throws an
  // `IndexSizeError` that names neither AVIF nor the pixels the user opened. Anything that is
  // not a positive integer is refused here instead, with a message that names the format. This
  // also catches `Infinity`, which is a non-integer — it reports as an invalid geometry rather
  // than as too large, and both are refusals, so the ceiling below is still the only thing that
  // decides a merely large file.
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`AVIF image has invalid dimensions to ${action} (${width}×${height}).`);
  }
  if (width * height > MAX_AVIF_PIXELS) {
    throw new Error(`AVIF image is too large to ${action} (${width}×${height}). Maximum is ${MAX_AVIF_PIXELS} pixels.`);
  }
}

// The `%TypedArray%.prototype` accessors read a view's internal slots, so unlike `length`,
// `byteLength` or `instanceof` they cannot be overridden by the object, and they answer
// `undefined` (tag) or throw (length) for anything that is not a real typed array — a Proxy
// included. A detached buffer reports length 0 and is refused by the length check.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')!.get!;

/**
 * The decoded pixels must be 8-bit RGBA of exactly `width * height * 4` bytes, checked after the
 * geometry and budget (so their errors win) and before `imageDataToImage` makes a canvas. That
 * helper copies into a zero-filled ImageData, so a short buffer would succeed with its missing
 * pixels silently transparent black, a long one would fail late with a generic `RangeError`, and
 * a 16-bit, float or non-view value would be converted or ignored by `TypedArray.set` rather than
 * refused. Called after `assertPixelBudget`, so `width * height * 4` is at most
 * `MAX_AVIF_PIXELS * 4` and an exact integer.
 */
function assertDecodedRgba(data: unknown, width: number, height: number): void {
  const tag: unknown = typedArrayTag.call(data);
  if (tag !== 'Uint8ClampedArray' && tag !== 'Uint8Array') {
    throw new Error('AVIF image decoded to an invalid RGBA buffer (not 8-bit RGBA).');
  }
  const actual = typedArrayLength.call(data) as number;
  const expected = width * height * 4;
  if (actual !== expected) {
    throw new Error(
      `AVIF image decoded to an invalid RGBA buffer (${actual} bytes, expected ${expected} for ${width}×${height}).`
    );
  }
}

export async function loadAvifFile(file: Blob, checkWanted?: () => void): Promise<HTMLImageElement> {
  // The geometry is only known once the codec has returned, so the budget cannot sit before
  // `decode()`. It still bounds everything downstream of it — the canvas, the ImageData copy
  // and the PNG data URL — rather than leaving those to the size the decoder reports.
  checkWanted?.();
  const bytes = await file.arrayBuffer();
  checkWanted?.();
  const imageData = await decode(bytes);
  checkWanted?.();
  if (!imageData) {
    throw new Error('Failed to decode AVIF image');
  }
  // Read the decoder's result once: what is validated below is exactly what is rasterised, even
  // if the object hands back something different on a second read.
  const { data, width, height } = imageData;
  assertPixelBudget(width, height, 'open');
  assertDecodedRgba(data, width, height);
  return imageDataToImage({ data, width, height }, 'Failed to decode AVIF image');
}

export async function encodeAvif(canvas: HTMLCanvasElement): Promise<Blob> {
  // The same budget the loader applies, on the same reasoning as `encodeTiff`: whatever this
  // build writes it has to be able to read back. Here the geometry is synchronous, so the check
  // sits before the pixels are read and a refused canvas costs a comparison rather than a
  // `getImageData` copy of the whole raster.
  assertPixelBudget(canvas.width, canvas.height, 'save');

  await ensureAvifEncoderReady();
  // Codec start-up is asynchronous and the canvas is mutable, so the geometry that was checked
  // above may no longer be the geometry `getCanvasImageData` is about to read. Apply the same
  // rule again to the current size, still before any pixel is copied out.
  assertPixelBudget(canvas.width, canvas.height, 'save');
  const buffer = await encode(getCanvasImageData(canvas), { quality: 80 });
  return new Blob([buffer], { type: 'image/avif' });
}
