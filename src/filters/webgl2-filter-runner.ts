import { activeFilters, type FilterStack, type FilterType } from './filter-stack.ts';
import { gaussianBlurRgba8, gaussianWeights } from './gaussian.ts';

/**
 * Runs filters on the GPU with WebGL2, synchronously, so it fits the editor's synchronous
 * tool-processor contract (review finding F01: the proposal returned a Promise where every caller
 * destructures a tuple).
 *
 * The pipeline is integer end to end: pixels are uploaded as RGBA8UI, every filter pass reads with
 * `texelFetch` from a `usampler2D` and writes `uvec4` to an integer attachment, and nothing is
 * premultiplied, colour-managed, filtered or normalised on the way. So the GPU result can be — and
 * is tested to be — byte-identical to the CPU reference (`filter-stack.ts` for Invert,
 * `gaussian.ts` for the Gaussian). That identity is what lets durable history replay fall back to
 * the CPU on a device without WebGL2 and still reproduce the committed pixels.
 *
 * A filter is one or more passes (PEWORK-244): Invert is one RGBA8UI pass; the Gaussian is a
 * horizontal pass into an RGBA16UI intermediate and a vertical pass back to RGBA8UI. Render targets
 * are pooled per format, so a stack holds at most two RGBA8UI targets, one RGBA16UI and one RGBA8
 * whatever its length.
 *
 * Read back: a last pass copies the RGBA8UI result into an RGBA8 (UNORM) target as
 * `(v + 0.25) / 255`, which is read with `RGBA`/`UNSIGNED_BYTE`, the format every WebGL2 context
 * must support, straight into the result array. Storing a float to UNORM8 is `f * 255` rounded to
 * nearest; `v + 0.25` lands on `v` under round-to-nearest and under truncation alike, and 255
 * clamps to 255, so the byte is exact either way. This replaced a `UNSIGNED_INT` read (16 bytes per
 * pixel, then narrowed in JavaScript) that cost four times the memory and up to five times the
 * time (PEWORK-242, ADR 0005).
 *
 * The review's F05 defects are addressed by construction:
 * - the full-screen triangle is generated from `gl_VertexID` in clip space, so there are no
 *   attribute locations to assume and no pixel/clip coordinate mix-up;
 * - each pass reads the pixel at its own `gl_FragCoord`, so orientation and every rectangular size
 *   are covered without resampling;
 * - samplers and integer uniforms are set with `uniform1i`, and locations are looked up per program
 *   object and cached on that object, never keyed by a string;
 * - a shader that fails to compile or link throws with its log, instead of passing the input through;
 * - a context lost during a run throws (`FilterShaderError`) instead of returning the zeros a lost
 *   context reads back, so the caller falls back to the CPU from the original input.
 */

const VERTEX_SHADER = `#version 300 es
void main() {
  // One triangle covering the viewport: (-1,-1), (3,-1), (-1,3).
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * Invert with selection coverage, in integers. For channel value v and coverage c (0..255) the
 * result is v + round(d·c/255) with d = 255 − 2v. d·c/255 can never end in exactly one half,
 * because 255 is odd, so round-to-nearest is unambiguous and equals the CPU's
 * `Uint8ClampedArray` rounding of `v + d * (c / 255)`.
 */
export const INVERT_FRAGMENT_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
uniform usampler2D u_source;
uniform usampler2D u_mask;
uniform int u_hasMask;
out uvec4 outColor;

int coverageStep(int value, int coverage) {
  int d = 255 - 2 * value;
  int p = d * coverage;
  int stepValue = p >= 0 ? (p + 127) / 255 : -((-p + 127) / 255);
  return clamp(value + stepValue, 0, 255);
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  uvec4 source = texelFetch(u_source, pixel, 0);
  int coverage = u_hasMask != 0 ? int(texelFetch(u_mask, pixel, 0).r) : 255;
  ivec4 value = ivec4(source);
  outColor = uvec4(
    uint(coverageStep(value.r, coverage)),
    uint(coverageStep(value.g, coverage)),
    uint(coverageStep(value.b, coverage)),
    source.a
  );
}
`;

/**
 * Gaussian pass 1, horizontal: `gaussian.ts` pass 1 exactly. Premultiplied colour sums
 * `w * a * c` and alpha sums `w * a`, x clamped to the edge, stored as `(sum + 8192) >> 14` and
 * `(sum + 32) >> 6` in an RGBA16UI target (both are at most 65 280). Accumulation is 32-bit
 * unsigned: the largest sum is 16384 · 255 · 255 < 2^31.
 */
export const GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
uniform usampler2D u_source;
uniform usampler2D u_weights;
uniform int u_half;
out uvec4 outValue;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastX = textureSize(u_source, 0).x - 1;
  uint sumR = 0u;
  uint sumG = 0u;
  uint sumB = 0u;
  uint sumA = 0u;
  for (int i = -u_half; i <= u_half; i++) {
    uvec4 s = texelFetch(u_source, ivec2(clamp(pixel.x + i, 0, lastX), pixel.y), 0);
    uint weightAlpha = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r * s.a;
    sumR += weightAlpha * s.r;
    sumG += weightAlpha * s.g;
    sumB += weightAlpha * s.b;
    sumA += weightAlpha;
  }
  outValue = uvec4((sumR + 8192u) >> 14, (sumG + 8192u) >> 14, (sumB + 8192u) >> 14, (sumA + 32u) >> 6);
}
`;

/**
 * Gaussian pass 2, vertical: `gaussian.ts` pass 2 exactly. y clamped to the edge; D = (A + 128) >> 8;
 * while D > 0 each colour is min(255, (C + (D >> 1)) / D) in integer division — computed even when
 * the output alpha rounds to 0 — and only D = 0 keeps the source colour. Alpha is
 * (A + 2^21) >> 22. The largest sum is 16384 · 65 280 + 2^21 < 2^31.
 */
export const GAUSSIAN_VERTICAL_FRAGMENT_SHADER = `#version 300 es
precision highp int;
precision highp usampler2D;
uniform usampler2D u_pass1;
uniform usampler2D u_source;
uniform usampler2D u_weights;
uniform int u_half;
out uvec4 outColor;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastY = textureSize(u_pass1, 0).y - 1;
  uint sumR = 0u;
  uint sumG = 0u;
  uint sumB = 0u;
  uint sumA = 0u;
  for (int i = -u_half; i <= u_half; i++) {
    uvec4 t = texelFetch(u_pass1, ivec2(pixel.x, clamp(pixel.y + i, 0, lastY)), 0);
    uint weight = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r;
    sumR += weight * t.r;
    sumG += weight * t.g;
    sumB += weight * t.b;
    sumA += weight * t.a;
  }
  uint d = (sumA + 128u) >> 8;
  uvec3 colour;
  if (d > 0u) {
    uint halfD = d >> 1;
    colour = min(uvec3(255u), uvec3((sumR + halfD) / d, (sumG + halfD) / d, (sumB + halfD) / d));
  } else {
    colour = texelFetch(u_source, pixel, 0).rgb;
  }
  outColor = uvec4(colour, (sumA + 2097152u) >> 22);
}
`;

/** The read-back pass: RGBA8UI to RGBA8 UNORM, exact under round-to-nearest or truncation (see the header). */
export const PACK_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D u_source;
out vec4 outColor;

void main() {
  outColor = (vec4(texelFetch(u_source, ivec2(gl_FragCoord.xy), 0)) + 0.25) / 255.0;
}
`;

const STACK_FRAGMENT_SHADERS: Record<FilterType, string> = {
  'adjustment.invert': INVERT_FRAGMENT_SHADER,
};

/**
 * A program: one of the runner's own, or a registry `{ fragmentShader }` keyed by its source text
 * (`runFragment`), so each distinct shader compiles once per context.
 */
type ProgramKey = FilterType | 'gaussian.horizontal' | 'gaussian.vertical' | 'pack' | `fragment:${string}`;

const PROGRAM_SOURCES: Record<Exclude<ProgramKey, `fragment:${string}`>, string> = {
  ...STACK_FRAGMENT_SHADERS,
  'gaussian.horizontal': GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER,
  'gaussian.vertical': GAUSSIAN_VERTICAL_FRAGMENT_SHADER,
  pack: PACK_FRAGMENT_SHADER,
};

type CompiledProgram = {
  program: WebGLProgram;
  /** Locations of this program object only; WebGL forbids reusing them across programs. */
  uniforms: Map<string, WebGLUniformLocation | null>;
};

type TargetFormat = 'rgba8ui' | 'rgba16ui' | 'rgba8';

type RenderTarget = { format: TargetFormat; texture: WebGLTexture; framebuffer: WebGLFramebuffer };

export class FilterShaderError extends Error {}

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string, label: string): WebGLShader => {
  const shader = gl.createShader(type);
  if (!shader) throw new FilterShaderError(`Could not create the ${label} shader`);
  let compiled = false;
  try {
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? '';
      throw new FilterShaderError(`The ${label} shader did not compile: ${log}`);
    }
    compiled = true;
    return shader;
  } finally {
    if (!compiled) gl.deleteShader(shader);
  }
};

/**
 * One run's GPU resources: the uploaded source, optional mask and weights, and a pool of render
 * targets reused by format. Everything is deleted by `dispose`.
 */
class RunResources {
  private readonly textures: WebGLTexture[] = [];
  private readonly targets: RenderTarget[] = [];
  private readonly gl: WebGL2RenderingContext;
  private readonly width: number;
  private readonly height: number;

  constructor(gl: WebGL2RenderingContext, width: number, height: number) {
    this.gl = gl;
    this.width = width;
    this.height = height;
  }

  texture(
    internalFormat: number,
    format: number,
    type: number,
    width: number,
    height: number,
    pixels: ArrayBufferView | null
  ): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    if (!texture) throw new FilterShaderError('Could not create a texture');
    this.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Integer textures cannot be filtered; NEAREST is required for completeness.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, pixels);
    return texture;
  }

  /** A free target of `format`: one not in `busy`, created if the pool has none. */
  target(format: TargetFormat, busy: readonly WebGLTexture[]): RenderTarget {
    const free = this.targets.find((candidate) => candidate.format === format && !busy.includes(candidate.texture));
    if (free) return free;
    const { gl } = this;
    const texture =
      format === 'rgba8ui'
        ? this.texture(gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, this.width, this.height, null)
        : format === 'rgba16ui'
          ? this.texture(gl.RGBA16UI, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, this.width, this.height, null)
          : this.texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, this.width, this.height, null);
    const framebuffer = gl.createFramebuffer();
    if (!framebuffer) throw new FilterShaderError('Could not create a framebuffer');
    const created = { format, texture, framebuffer };
    this.targets.push(created);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new FilterShaderError(`Framebuffer incomplete (0x${status.toString(16)})`);
    }
    return created;
  }

  dispose() {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    for (const target of this.targets) gl.deleteFramebuffer(target.framebuffer);
    for (const texture of this.textures) gl.deleteTexture(texture);
  }
}

type PassInputs = {
  /** Sampler uniform name to texture, bound to texture units 0, 1, … in this order. */
  textures: Readonly<Record<string, WebGLTexture | null>>;
  ints?: Readonly<Record<string, number>>;
};

class WebGL2FilterRunner {
  private readonly programs = new Map<ProgramKey, CompiledProgram>();
  private readonly vertexArray: WebGLVertexArrayObject;
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vertexArray = gl.createVertexArray();
    if (!vertexArray) throw new FilterShaderError('Could not create a vertex array');
    this.vertexArray = vertexArray;
  }

  get contextLost(): boolean {
    return this.gl.isContextLost();
  }

  /** The largest width or height this context accepts. */
  get maxTextureSize(): number {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
  }

  /** Compiles and links the program for `key` once per context, throwing with the driver log on failure. */
  program(key: ProgramKey): CompiledProgram {
    const cached = this.programs.get(key);
    if (cached) return cached;
    const { gl } = this;
    const registered = key.startsWith('fragment:');
    const label = registered ? 'registry fragment' : key;
    const source = registered ? key.slice('fragment:'.length) : PROGRAM_SOURCES[key as keyof typeof PROGRAM_SOURCES];
    let vertex: WebGLShader | null = null;
    let fragment: WebGLShader | null = null;
    let program: WebGLProgram | null = null;
    try {
      vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER, 'full-screen vertex');
      fragment = compileShader(gl, gl.FRAGMENT_SHADER, source, `${label} fragment`);
      program = gl.createProgram();
      if (!program) throw new FilterShaderError(`Could not create the ${label} program`);
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) ?? '';
        throw new FilterShaderError(`The ${label} program did not link: ${log}`);
      }
      const compiled = { program, uniforms: new Map<string, WebGLUniformLocation | null>() };
      this.programs.set(key, compiled);
      program = null; // Ownership transfers to the cache only after a successful link.
      return compiled;
    } finally {
      if (vertex) gl.deleteShader(vertex);
      if (fragment) gl.deleteShader(fragment);
      if (program) gl.deleteProgram(program);
    }
  }

  private uniform(compiled: CompiledProgram, name: string): WebGLUniformLocation | null {
    if (!compiled.uniforms.has(name)) compiled.uniforms.set(name, this.gl.getUniformLocation(compiled.program, name));
    return compiled.uniforms.get(name) ?? null;
  }

  /** Draws `key` over the whole raster into `target`. */
  private draw(key: ProgramKey, target: RenderTarget, inputs: PassInputs) {
    const { gl } = this;
    const compiled = this.program(key);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.useProgram(compiled.program);
    Object.entries(inputs.textures).forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(this.uniform(compiled, name), unit);
    });
    for (const [name, value] of Object.entries(inputs.ints ?? {})) gl.uniform1i(this.uniform(compiled, name), value);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Uploads `pixels`, runs `passes` (which returns the RGBA8UI texture holding the result), packs
   * that into bytes and reads it back. Throws `FilterShaderError` for anything the GPU cannot do,
   * before or during the run, so the caller can fall back to the CPU from its untouched input.
   */
  private execute(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    programs: readonly ProgramKey[],
    passes: (resources: RunResources, source: WebGLTexture) => WebGLTexture
  ): Uint8ClampedArray {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError(`A ${width}×${height} raster has no pixels to filter`);
    }
    if (pixels.length !== width * height * 4) {
      throw new RangeError(`${pixels.length} bytes are not a ${width}×${height} RGBA raster`);
    }
    if (this.contextLost) throw new FilterShaderError('The WebGL2 context is lost');
    const maxSize = this.maxTextureSize;
    if (width > maxSize || height > maxSize) {
      throw new FilterShaderError(`A ${width}×${height} raster exceeds this GPU's texture size (${maxSize})`);
    }

    // Compile everything first, so a broken program fails before any GPU work.
    for (const key of [...programs, 'pack' as const]) this.program(key);

    const { gl } = this;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    const resources = new RunResources(gl, width, height);
    try {
      const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      const source = resources.texture(gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, width, height, bytes);

      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(this.vertexArray);

      const result = passes(resources, source);
      const packed = resources.target('rgba8', []);
      this.draw('pack', packed, { textures: { u_source: result } });

      gl.bindFramebuffer(gl.FRAMEBUFFER, packed.framebuffer);
      const output = new Uint8ClampedArray(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, output);
      // A context lost mid-run reads back zeros without throwing; refuse them.
      if (gl.isContextLost()) throw new FilterShaderError('The WebGL2 context was lost during the run');
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new FilterShaderError(`WebGL error 0x${error.toString(16)} while filtering`);
      return output;
    } catch (error) {
      // A lost context fails later calls in driver-specific ways (an incomplete framebuffer, a
      // null object); report the cause, so the fallback reason names it.
      if (gl.isContextLost()) throw new FilterShaderError('The WebGL2 context was lost during the run');
      throw error;
    } finally {
      resources.dispose();
    }
  }

  /**
   * Applies the stack to straight-alpha RGBA8 `pixels` (`width × height`) and returns new pixels.
   * `mask` is one coverage byte per pixel, or null for the whole raster.
   */
  run(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    stack: FilterStack,
    mask: Uint8Array | null
  ): Uint8ClampedArray {
    const filters = activeFilters(stack);
    if (filters.length === 0) return new Uint8ClampedArray(pixels);
    const { gl } = this;
    return this.execute(
      pixels,
      width,
      height,
      filters.map((entry) => entry.type),
      (resources, source) => {
        const maskTexture = mask
          ? resources.texture(gl.R8UI, gl.RED_INTEGER, gl.UNSIGNED_BYTE, width, height, mask)
          : null;
        // Each filter reads the previous result and writes a pooled target, strictly in stack order.
        let current = source;
        for (const entry of filters) {
          const target = resources.target('rgba8ui', [current]);
          this.draw(entry.type, target, {
            textures: { u_source: current, u_mask: maskTexture },
            ints: { u_hasMask: maskTexture ? 1 : 0 },
          });
          current = target.texture;
        }
        return current;
      }
    );
  }

  /**
   * One RGBA8UI pass of `fragmentShader` over the whole raster: the filter registry's
   * `{ fragmentShader }` form (PEWORK-245). The shader reads `u_source` with `texelFetch` at its own
   * pixel and writes `uvec4`; no other uniform is set, so each reads as 0 (for Invert's shader,
   * `u_hasMask` 0: the whole raster). Throws `FilterShaderError` as every other run does.
   */
  runFragment(pixels: Uint8ClampedArray, width: number, height: number, fragmentShader: string): Uint8ClampedArray {
    const key = `fragment:${fragmentShader}` as const;
    return this.execute(pixels, width, height, [key], (resources, source) => {
      const target = resources.target('rgba8ui', [source]);
      this.draw(key, target, { textures: { u_source: source } });
      return target.texture;
    });
  }

  /**
   * `gaussianBlurRgba8(pixels, width, height, radius)` on the GPU, byte for byte. The weights are the
   * reference's own `gaussianWeights(radius)`, uploaded as an R32UI texture rather than a uniform
   * array: r = 64 has 385 taps, more than the 224 fragment uniform vectors WebGL2 guarantees.
   */
  gaussianBlur(pixels: Uint8ClampedArray, width: number, height: number, radius: number): Uint8ClampedArray {
    // Computed first: an invalid radius is a RangeError, exactly as from the CPU reference.
    const weights = gaussianWeights(radius);
    const half = (weights.length - 1) >> 1;
    const { gl } = this;
    return this.execute(pixels, width, height, ['gaussian.horizontal', 'gaussian.vertical'], (resources, source) => {
      const weightTexture = resources.texture(
        gl.R32UI,
        gl.RED_INTEGER,
        gl.UNSIGNED_INT,
        weights.length,
        1,
        Uint32Array.from(weights)
      );
      const pass1 = resources.target('rgba16ui', [source]);
      this.draw('gaussian.horizontal', pass1, {
        textures: { u_source: source, u_weights: weightTexture },
        ints: { u_half: half },
      });
      const result = resources.target('rgba8ui', [source, pass1.texture]);
      this.draw('gaussian.vertical', result, {
        textures: { u_pass1: pass1.texture, u_source: source, u_weights: weightTexture },
        ints: { u_half: half },
      });
      return result.texture;
    });
  }
}

let runner: WebGL2FilterRunner | null = null;
let unavailable = false;

/**
 * The shared runner, created on first use; null where WebGL2 (or `OffscreenCanvas`) is missing.
 * A lost context is dropped so the next call creates a fresh one.
 */
export const getWebGL2FilterRunner = (): WebGL2FilterRunner | null => {
  if (runner && !runner.contextLost) return runner;
  runner = null;
  if (unavailable || typeof OffscreenCanvas === 'undefined') return null;
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = new OffscreenCanvas(1, 1).getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    }) as WebGL2RenderingContext | null;
  } catch {
    // Some engines throw rather than return null; either way there is no WebGL2 here.
  }
  if (!gl) {
    unavailable = true;
    return null;
  }
  runner = new WebGL2FilterRunner(gl);
  return runner;
};

export type { WebGL2FilterRunner };

export type GaussianBlurResult = {
  pixels: Uint8ClampedArray;
  backend: 'webgl2' | 'cpu';
  /** Why the GPU was not used, or failed and was replaced by the CPU; null when it ran. */
  fallbackReason: string | null;
};

/**
 * The Gaussian with the GPU where it can run and the CPU reference otherwise: no WebGL2, a raster
 * over the texture-size limit, a program the driver refuses, or a context lost during the run. The
 * CPU always restarts from `src`, which neither path mutates, so the result is the reference bytes
 * in every case. An invalid radius or raster is a `RangeError` from either path and is not caught.
 * The filter processor reaches the same runner method through the registry's `blur.gaussian` entry.
 */
export function gaussianBlurRgba8Accelerated(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): GaussianBlurResult {
  const gpu = getWebGL2FilterRunner();
  let fallbackReason = 'WebGL2 is not available';
  if (gpu) {
    try {
      return { pixels: gpu.gaussianBlur(src, width, height, radius), backend: 'webgl2', fallbackReason: null };
    } catch (error) {
      if (!(error instanceof FilterShaderError)) throw error;
      fallbackReason = error.message;
    }
  }
  return { pixels: gaussianBlurRgba8(src, width, height, radius), backend: 'cpu', fallbackReason };
}

/** For tests: forget the cached runner and availability. */
export const resetWebGL2FilterRunnerForTests = (): void => {
  runner = null;
  unavailable = false;
};
