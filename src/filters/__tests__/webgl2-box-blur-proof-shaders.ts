/**
 * PEWORK-2203 — dormant, exact integer Box Blur GPU form.
 * No runtime registration: the common producer/admission and retirement boundary, native
 * renderer qualification and UI activation must be integrated separately.
 *
 * RGBA8UI upload -> RGBA32UI horizontal sums -> RGBA8UI vertical result -> existing RGBA8 pack.
 * RGB lanes contain straight colour * alpha, A contains alpha. No intermediate division.
 * Distinct clamped edge texels are weighted by their multiplicity; unlike a loop over every
 * offset, a 1px axis needs only one fetch even at radius 100.
 */
import { BOX_BLUR_MAX_RADIUS } from '../box-blur.ts';

// Both ends can be the SAME texel (a one-pixel axis). Account for both tails independently.
const WINDOW_MULTIPLICITY = `
uint multiplicity(int coord, int center, int last, int radius) {
  int count = 1;
  if (coord == 0) count += max(0, radius - center);
  if (coord == last) count += max(0, center + radius - last);
  return uint(count);
}
`;

export const BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
uniform usampler2D u_source;
uniform int u_radius;
out uvec4 outValue;
${WINDOW_MULTIPLICITY}
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastX = textureSize(u_source, 0).x - 1;
  int lo = max(0, pixel.x - u_radius);
  int hi = min(lastX, pixel.x + u_radius);
  uvec4 sum = uvec4(0u);
  for (int sx = lo; sx <= hi; ++sx) {
    uvec4 s = texelFetch(u_source, ivec2(sx, pixel.y), 0);
    uint weight = multiplicity(sx, pixel.x, lastX, u_radius);
    sum += uvec4(s.rgb * s.a, s.a) * weight;
  }
  outValue = sum;
}
`;

export const BOX_BLUR_VERTICAL_FRAGMENT_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
uniform usampler2D u_pass1;
uniform usampler2D u_source;
uniform int u_radius;
out uvec4 outColor;
${WINDOW_MULTIPLICITY}
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastY = textureSize(u_pass1, 0).y - 1;
  int lo = max(0, pixel.y - u_radius);
  int hi = min(lastY, pixel.y + u_radius);
  uvec4 sum = uvec4(0u);
  for (int sy = lo; sy <= hi; ++sy) {
    uvec4 t = texelFetch(u_pass1, ivec2(pixel.x, sy), 0);
    uint weight = multiplicity(sy, pixel.y, lastY, u_radius);
    sum += t * weight;
  }
  uint diameter = uint(2 * u_radius + 1);
  uint area = diameter * diameter;
  uvec3 colour;
  if (sum.a == 0u) {
    colour = texelFetch(u_source, pixel, 0).rgb;
  } else {
    colour = (sum.rgb + uvec3(sum.a / 2u)) / sum.a;
  }
  outColor = uvec4(colour, (sum.a + area / 2u) / area);
}
`;

/** The existing runner's texture liveness, not an admission verdict or a driver-memory measurement. */
export const BOX_BLUR_GPU_TEXTURE_BYTES_PER_PIXEL = 4 + 16 + 4 + 4;
export const BOX_BLUR_GPU_READBACK_BYTES_PER_PIXEL = 4;

/**
 * Upper bounds for one whole-raster invocation, retaining all textures through readback like
 * RunResources. No overlapping invocation, existing input, context/driver overhead, V2 coverage
 * blend, accepted backing or physical retirement debt is included. These must be accounted for
 * by the canonical integration, never inferred from this estimate alone.
 */
export function estimateBoxBlurGpu(width: number, height: number, radius: number) {
  if (
    !Number.isInteger(radius) ||
    radius < 1 ||
    radius > BOX_BLUR_MAX_RADIUS ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    // Shader coordinates use highp signed int even though the sums are unsigned.
    width > 0x7fffffff - BOX_BLUR_MAX_RADIUS ||
    height > 0x7fffffff - BOX_BLUR_MAX_RADIUS
  ) {
    throw new RangeError('invalid Box Blur GPU extent or radius');
  }
  const pixels = width * height;
  const diameter = 2 * radius + 1;
  const gpuTextureBytes = pixels * BOX_BLUR_GPU_TEXTURE_BYTES_PER_PIXEL;
  const readbackBytes = pixels * BOX_BLUR_GPU_READBACK_BYTES_PER_PIXEL;
  const incrementalBytes = gpuTextureBytes + readbackBytes;
  // Include at most one original centre read (sum.a==0) and one pack read per pixel.
  const texelReadsUpperBound = pixels * (Math.min(diameter, width) + Math.min(diameter, height) + 2);
  if (!Number.isSafeInteger(incrementalBytes) || !Number.isSafeInteger(texelReadsUpperBound)) {
    throw new RangeError('Box Blur GPU estimate exceeds exact integer range');
  }
  return { gpuTextureBytes, readbackBytes, incrementalBytes, texelReadsUpperBound };
}

/**
 * Maximum unsigned accumulator and division numerator at the supported radius. Every term is
 * nonnegative: neither a partial sum nor one weighted edge term can exceed the final bound.
 * Horizontal weighted colour needs 24 bits; the rounded vertical numerator needs 32 unsigned
 * bits. RGBA16UI, signed int arithmetic and premature horizontal rounding are all incorrect.
 */
export const BOX_BLUR_GPU_INTEGER_BOUNDS = (() => {
  const diameter = 2 * BOX_BLUR_MAX_RADIUS + 1;
  const area = diameter * diameter;
  const alpha = area * 255;
  const colourAlpha = alpha * 255;
  return {
    horizontalAlpha: diameter * 255,
    horizontalColourAlpha: diameter * 255 * 255,
    alpha,
    colourAlpha,
    alphaNumerator: alpha + Math.floor(area / 2),
    colourNumerator: colourAlpha + Math.floor(alpha / 2),
  };
})();
