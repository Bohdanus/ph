/**
 * PH-08 prototype, slice 7 (PEWORK-88): the display policy for presenting composited frames,
 * on the CPU. The GPU present pass (../webgpu/present-pass.ts) applies the same policy.
 *
 * Input: linear, premultiplied RGBA float32 with finite, unbounded RGB and alpha in [0, 1]
 * (PH-04 working content). Per pixel:
 *  1. Alpha is clamped to [0, 1]. At alpha 0 the pixel is (0, 0, 0, 0).
 *  2. RGB is unpremultiplied and clamped per channel to [0, 1]. HDR values above 1 clip to 1 and
 *     negative (out-of-gamut) values clip to 0: a display clip, with no tone or gamut mapping.
 *     The document content is not changed.
 *  3. Each channel is encoded with the sRGB transfer function.
 *  4. The result is quantized to 8 bits. A WebGPU canvas (`alphaMode: 'premultiplied'`) holds
 *     the encoded colour times alpha; a 2D canvas takes straight alpha through `ImageData`.
 */

/** The sRGB transfer function for a straight value already clamped to [0, 1]. */
export function srgbEncode(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * The exact policy before quantization, premultiplied in encoded space: what the GPU present
 * pass writes to a premultiplied canvas. For tests and references; not fast.
 */
export function displayPremultiplied(pixels: Float32Array): Float32Array {
  const out = new Float32Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const a = clamp01(pixels[i + 3]);
    if (a <= 0) continue;
    for (let c = 0; c < 3; c++) out[i + c] = srgbEncode(clamp01(pixels[i + c] / a)) * a;
    out[i + 3] = a;
  }
  return out;
}

const STEPS = 65535;
let encodeTable: Uint8Array | null = null;

/** Encoded 8-bit values for straight values `i / STEPS`. */
function table(): Uint8Array {
  if (!encodeTable) {
    encodeTable = new Uint8Array(STEPS + 1);
    for (let i = 0; i <= STEPS; i++) encodeTable[i] = Math.round(srgbEncode(i / STEPS) * 255);
  }
  return encodeTable;
}

/**
 * The policy as straight-alpha 8-bit sRGB, the layout `ImageData` takes. The transfer function
 * goes through a 65 536-step table, whose error is at most 0.05 of an 8-bit step; it can move a
 * value across a rounding boundary, so results may differ from the exact policy by one step.
 */
export function encodeForDisplay(
  pixels: Float32Array,
  out: Uint8ClampedArray<ArrayBufferLike> = new Uint8ClampedArray(pixels.length)
): Uint8ClampedArray<ArrayBufferLike> {
  if (out.length !== pixels.length) throw new Error('output length must match the input');
  const t = table();
  for (let i = 0; i < pixels.length; i += 4) {
    const a = clamp01(pixels[i + 3]);
    if (a <= 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    out[i] = t[Math.round(clamp01(pixels[i] / a) * STEPS)];
    out[i + 1] = t[Math.round(clamp01(pixels[i + 1] / a) * STEPS)];
    out[i + 2] = t[Math.round(clamp01(pixels[i + 2] / a) * STEPS)];
    out[i + 3] = Math.round(a * 255);
  }
  return out;
}
