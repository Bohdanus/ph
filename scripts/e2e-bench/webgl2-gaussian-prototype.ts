/**
 * PEWORK-242 (FLT-04) benchmark prototype. NOT production code, and nothing in `src/` imports it.
 *
 * A WebGL2 port of the integer Gaussian in `src/filters/gaussian.ts` (the FLT-05a reference), kept
 * only to measure what a synchronous GPU pass costs at 4-24 MP. It follows the reference's integer
 * arithmetic step for step, so its bytes can be compared with the CPU result; making that identity a
 * tested contract is PEWORK-244's job, not this file's.
 *
 * - Pass 1 (horizontal) reads RGBA8UI with `texelFetch`, clamps x to the edge, and writes the
 *   reference's 16-bit intermediates (premultiplied colour `(sum + 8192) >> 14`, alpha
 *   `(sum + 32) >> 6`) to an RGBA16UI attachment. Every value fits 16 bits (max 65 280).
 * - Pass 2 (vertical) clamps y, un-premultiplies with integer division and writes the 8-bit result.
 *   Every intermediate sum stays below 2^31, as in the reference, so 32-bit `highp int` is exact.
 * - The weights are the reference's own `gaussianWeights(radius)`, uploaded as an R32I texture.
 *
 * Pass 2 writes either to RGBA8UI (read back as `UNSIGNED_INT`, like `webgl2-filter-runner.ts`) or,
 * by default, to RGBA8 UNORM as `value / 255.0`, which reads back directly as bytes. UNORM storage
 * rounds `f * 255` to nearest, and `float(v) / 255.0 * 255.0` is within one ulp of `v`, so the stored
 * byte is `v`; the harness checks that claim against the CPU bytes rather than trusting it.
 *
 * Each pass is drawn in horizontal bands with a `flush` between them, so one long draw cannot trip
 * a GPU watchdog at radius 64 on 24 MP.
 */
import { gaussianWeights } from '../../src/filters/gaussian.ts';

const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

const HORIZONTAL_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
precision highp isampler2D;
uniform usampler2D u_source;
uniform isampler2D u_weights;
uniform int u_half;
out uvec4 outValue;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastX = textureSize(u_source, 0).x - 1;
  int sumR = 0;
  int sumG = 0;
  int sumB = 0;
  int sumA = 0;
  for (int i = -u_half; i <= u_half; i++) {
    ivec4 s = ivec4(texelFetch(u_source, ivec2(clamp(pixel.x + i, 0, lastX), pixel.y), 0));
    int w = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r;
    sumR += w * s.r * s.a;
    sumG += w * s.g * s.a;
    sumB += w * s.b * s.a;
    sumA += w * s.a;
  }
  outValue = uvec4(uint((sumR + 8192) >> 14), uint((sumG + 8192) >> 14), uint((sumB + 8192) >> 14), uint((sumA + 32) >> 6));
}
`;

const verticalShader = (output: 'uint' | 'unorm') => `#version 300 es
precision highp int;
precision highp float;
precision highp usampler2D;
precision highp isampler2D;
uniform usampler2D u_pass1;
uniform usampler2D u_source;
uniform isampler2D u_weights;
uniform int u_half;
${output === 'uint' ? 'out uvec4 outColor;' : 'out vec4 outColor;'}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastY = textureSize(u_pass1, 0).y - 1;
  int sumR = 0;
  int sumG = 0;
  int sumB = 0;
  int sumA = 0;
  for (int i = -u_half; i <= u_half; i++) {
    ivec4 t = ivec4(texelFetch(u_pass1, ivec2(pixel.x, clamp(pixel.y + i, 0, lastY)), 0));
    int w = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r;
    sumR += w * t.r;
    sumG += w * t.g;
    sumB += w * t.b;
    sumA += w * t.a;
  }
  int d = (sumA + 128) >> 8;
  ivec3 colour;
  if (d > 0) {
    int halfD = d >> 1;
    colour = min(ivec3(255), ivec3((sumR + halfD) / d, (sumG + halfD) / d, (sumB + halfD) / d));
  } else {
    colour = ivec3(texelFetch(u_source, pixel, 0).rgb);
  }
  int alpha = (sumA + 2097152) >> 22;
  ${
    output === 'uint'
      ? 'outColor = uvec4(uvec3(colour), uint(alpha));'
      : 'outColor = vec4(vec3(colour), float(alpha)) / 255.0;'
  }
}
`;

export type GaussianReadback = 'unorm' | 'uint';

export type GaussianGpuTimings = {
  /** Texture creation and upload of the source, ended by a 1-pixel read so the upload has landed. */
  uploadMs: number;
  /** Both passes, ended by a 1-pixel read: what a GPU-resident preview that never reads back pays. */
  computeMs: number;
  /** The full read back into a new `Uint8ClampedArray`, including any 32-to-8-bit narrowing. */
  readbackMs: number;
  totalMs: number;
};

type Program = { program: WebGLProgram; uniforms: Map<string, WebGLUniformLocation | null> };

const BAND_PIXELS = 1 << 20;

export class WebGL2GaussianPrototype {
  private readonly gl: WebGL2RenderingContext;
  private readonly vertexArray: WebGLVertexArrayObject;
  private readonly programs = new Map<string, Program>();

  constructor() {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    const vertexArray = gl.createVertexArray();
    if (!vertexArray) throw new Error('Could not create a vertex array');
    this.vertexArray = vertexArray;
  }

  private compile(key: string, fragmentSource: string): Program {
    const cached = this.programs.get(key);
    if (cached) return cached;
    const { gl } = this;
    const shader = (type: number, source: string) => {
      const created = gl.createShader(type)!;
      gl.shaderSource(created, source);
      gl.compileShader(created);
      if (!gl.getShaderParameter(created, gl.COMPILE_STATUS)) {
        throw new Error(`${key} did not compile: ${gl.getShaderInfoLog(created) ?? ''}`);
      }
      return created;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`${key} did not link: ${gl.getProgramInfoLog(program) ?? ''}`);
    }
    const compiled = { program, uniforms: new Map<string, WebGLUniformLocation | null>() };
    this.programs.set(key, compiled);
    return compiled;
  }

  private uniform(program: Program, name: string): WebGLUniformLocation | null {
    if (!program.uniforms.has(name)) program.uniforms.set(name, this.gl.getUniformLocation(program.program, name));
    return program.uniforms.get(name) ?? null;
  }

  private texture(
    internalFormat: number,
    format: number,
    type: number,
    width: number,
    height: number,
    data: ArrayBufferView | null
  ) {
    const { gl } = this;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, data);
    return texture;
  }

  private framebuffer(texture: WebGLTexture) {
    const { gl } = this;
    const framebuffer = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`Framebuffer incomplete (0x${status.toString(16)})`);
    return framebuffer;
  }

  /** Draws the bound program over the viewport in bands, flushing between them. */
  private drawBanded(width: number, height: number) {
    const { gl } = this;
    const rows = Math.max(1, Math.floor(BAND_PIXELS / width));
    gl.enable(gl.SCISSOR_TEST);
    for (let y = 0; y < height; y += rows) {
      gl.scissor(0, y, width, Math.min(rows, height - y));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.flush();
    }
    gl.disable(gl.SCISSOR_TEST);
  }

  private syncOnePixel(format: number, type: number) {
    const { gl } = this;
    const sink = type === gl.UNSIGNED_INT ? new Uint32Array(4) : new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, format, type, sink);
  }

  /** Straight-alpha RGBA8 in, straight-alpha RGBA8 out, with per-stage timings. */
  run(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    radius: number,
    readback: GaussianReadback = 'unorm'
  ): { output: Uint8ClampedArray; timings: GaussianGpuTimings } {
    const { gl } = this;
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (width > maxSize || height > maxSize) throw new Error(`${width}x${height} exceeds MAX_TEXTURE_SIZE ${maxSize}`);
    const weights = gaussianWeights(radius);
    const half = (weights.length - 1) >> 1;
    const horizontal = this.compile('horizontal', HORIZONTAL_SHADER);
    const vertical = this.compile(`vertical-${readback}`, verticalShader(readback));

    const textures: WebGLTexture[] = [];
    const framebuffers: WebGLFramebuffer[] = [];
    const started = performance.now();
    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      const source = this.texture(gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, width, height, bytes);
      const weightTexture = this.texture(gl.R32I, gl.RED_INTEGER, gl.INT, weights.length, 1, weights);
      const pass1 = this.texture(gl.RGBA16UI, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, width, height, null);
      const result =
        readback === 'uint'
          ? this.texture(gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, width, height, null)
          : this.texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, width, height, null);
      textures.push(source, weightTexture, pass1, result);
      const pass1Target = this.framebuffer(pass1);
      const resultTarget = this.framebuffer(result);
      framebuffers.push(pass1Target, resultTarget);
      // A 1-pixel read of the source's framebuffer is not possible (it has none), so the upload is
      // fenced by a 1-pixel read of the empty pass-1 target, which waits for all queued work.
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Target);
      this.syncOnePixel(gl.RGBA_INTEGER, gl.UNSIGNED_INT);
      const uploaded = performance.now();

      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.bindVertexArray(this.vertexArray);

      gl.bindFramebuffer(gl.FRAMEBUFFER, pass1Target);
      gl.useProgram(horizontal.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.uniform1i(this.uniform(horizontal, 'u_source'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, weightTexture);
      gl.uniform1i(this.uniform(horizontal, 'u_weights'), 1);
      gl.uniform1i(this.uniform(horizontal, 'u_half'), half);
      this.drawBanded(width, height);

      gl.bindFramebuffer(gl.FRAMEBUFFER, resultTarget);
      gl.useProgram(vertical.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, pass1);
      gl.uniform1i(this.uniform(vertical, 'u_pass1'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, weightTexture);
      gl.uniform1i(this.uniform(vertical, 'u_weights'), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.uniform1i(this.uniform(vertical, 'u_source'), 2);
      gl.uniform1i(this.uniform(vertical, 'u_half'), half);
      this.drawBanded(width, height);
      if (readback === 'uint') this.syncOnePixel(gl.RGBA_INTEGER, gl.UNSIGNED_INT);
      else this.syncOnePixel(gl.RGBA, gl.UNSIGNED_BYTE);
      const computed = performance.now();

      let output: Uint8ClampedArray;
      if (readback === 'uint') {
        const wide = new Uint32Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, wide);
        output = new Uint8ClampedArray(wide.length);
        for (let i = 0; i < wide.length; i++) output[i] = wide[i]!;
      } else {
        output = new Uint8ClampedArray(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, output);
      }
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`WebGL error 0x${error.toString(16)}`);
      const finished = performance.now();
      return {
        output,
        timings: {
          uploadMs: uploaded - started,
          computeMs: computed - uploaded,
          readbackMs: finished - computed,
          totalMs: finished - started,
        },
      };
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      for (const framebuffer of framebuffers) gl.deleteFramebuffer(framebuffer);
      for (const texture of textures) gl.deleteTexture(texture);
    }
  }
}

/**
 * The reference `gaussianBlurRgba8` with its two pass-1 buffers narrowed from Uint32 to Uint16,
 * the optional saving the card asks to measure. Copied, not imported, because the point is to time
 * the variant without touching `src/filters/gaussian.ts`. Pass-1 values are at most 65 280.
 */
export function gaussianBlurRgba8Uint16(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  if (radius === 0) return new Uint8ClampedArray(src);
  const weights = gaussianWeights(radius);
  const hw = (weights.length - 1) >> 1;
  const pixelCount = width * height;
  const tcBuffer = new Uint16Array(pixelCount * 3);
  const taBuffer = new Uint16Array(pixelCount);
  for (let y = 0; y < height; y++) {
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let i = -hw; i <= hw; i++) {
        const wx = x + i;
        const clampedX = wx < 0 ? 0 : wx >= width ? width - 1 : wx;
        const srcIdx = (rowBase + clampedX) * 4;
        const weight = weights[i + hw]!;
        const a = src[srcIdx + 3]!;
        sumR += weight * src[srcIdx]! * a;
        sumG += weight * src[srcIdx + 1]! * a;
        sumB += weight * src[srcIdx + 2]! * a;
        sumA += weight * a;
      }
      const baseIdx = (rowBase + x) * 3;
      tcBuffer[baseIdx] = (sumR + 8192) >> 14;
      tcBuffer[baseIdx + 1] = (sumG + 8192) >> 14;
      tcBuffer[baseIdx + 2] = (sumB + 8192) >> 14;
      taBuffer[rowBase + x] = (sumA + 32) >> 6;
    }
  }
  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sumR2 = 0;
      let sumG2 = 0;
      let sumB2 = 0;
      let sumA2 = 0;
      for (let i = -hw; i <= hw; i++) {
        const wy = y + i;
        const clampedY = wy < 0 ? 0 : wy >= height ? height - 1 : wy;
        const bufIdx = clampedY * width + x;
        const weight = weights[i + hw]!;
        const tcBase = bufIdx * 3;
        sumR2 += weight * tcBuffer[tcBase]!;
        sumG2 += weight * tcBuffer[tcBase + 1]!;
        sumB2 += weight * tcBuffer[tcBase + 2]!;
        sumA2 += weight * taBuffer[bufIdx]!;
      }
      const d = (sumA2 + 128) >> 8;
      const outIdx = (y * width + x) * 4;
      if (d > 0) {
        const halfD = d >> 1;
        out[outIdx] = Math.min(255, Math.floor((sumR2 + halfD) / d));
        out[outIdx + 1] = Math.min(255, Math.floor((sumG2 + halfD) / d));
        out[outIdx + 2] = Math.min(255, Math.floor((sumB2 + halfD) / d));
      } else {
        out[outIdx] = src[outIdx]!;
        out[outIdx + 1] = src[outIdx + 1]!;
        out[outIdx + 2] = src[outIdx + 2]!;
      }
      out[outIdx + 3] = (sumA2 + 2097152) >> 22;
    }
  }
  return out;
}
