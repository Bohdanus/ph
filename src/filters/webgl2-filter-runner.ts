import { activeFilters, type FilterStack, type FilterType } from './filter-stack.ts';
import { gaussianWeights } from './gaussian.ts';
import type { ReduceColorFringingParams } from './reduce-color-fringing.ts';
import {
  DEFRINGE_FRAGMENT_SHADERS,
  DEFRINGE_PROGRAM_KEYS,
  DEFRINGE_TABLE_HEIGHT,
  DEFRINGE_TABLE_WIDTH,
  defringeTableTexels,
  readDefringeParams,
  type DefringeProgramKey,
} from './webgl2-defringe.ts';
import {
  createGpuLifecycle,
  DEFAULT_GPU_LIFECYCLE_POLICY,
  type GpuFailureReason,
  type GpuLifecycle,
  type GpuLifecyclePolicy,
  type GpuLifecycleSnapshot,
} from './gpu-runner-lifecycle.ts';

/**
 * Runs filters on the GPU with WebGL2, synchronously, so it fits the editor's synchronous
 * tool-processor contract (review finding F01: the proposal returned a Promise where every caller
 * destructures a tuple).
 *
 * The pipeline is integer end to end: pixels are uploaded as RGBA8UI, every filter pass reads with
 * `texelFetch` from a `usampler2D` and writes `uvec4` to an integer attachment, and nothing is
 * premultiplied, colour-managed, filtered or normalised on the way. So the GPU result can be — and
 * is tested to be — byte-identical to the CPU reference (`filter-stack.ts` for Invert,
 * `gaussian.ts` for the Gaussian). The CPU functions are test oracles only: a filter with a GPU form
 * runs on the GPU or is refused with a `FilterGpuUnavailableError` naming why (PEWORK-1027), and a
 * device with no usable GPU is not supported for those filters.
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
 * - a context lost during a run throws (`FilterGpuUnavailableError`, reason `context-lost`) instead
 *   of returning the zeros a lost context reads back.
 *
 * **Lifecycle** (`gpu-runner-lifecycle.ts`). The shared runner's context listens for
 * `webglcontextlost` (calling `preventDefault`, so the browser may restore it) and
 * `webglcontextrestored`; after a restore every GL object is gone, so the runner rebuilds its vertex
 * array and drops its program cache, and programs compile again on their next use. Successful
 * creations are budgeted (three a minute by default) and failed attempts back off (2 s up to 30 s,
 * blocking at the eighth in a row); past either bound, or with no WebGL2 at all, the state is
 * `blocked` until reload. A context the runner drops is given back with `WEBGL_lose_context`.
 * `subscribeGpuState` tells dialogs and menus when the state changes.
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
type ProgramKey =
  FilterType | 'gaussian.horizontal' | 'gaussian.vertical' | DefringeProgramKey | 'pack' | `fragment:${string}`;

const PROGRAM_SOURCES: Record<Exclude<ProgramKey, `fragment:${string}`>, string> = {
  ...STACK_FRAGMENT_SHADERS,
  'gaussian.horizontal': GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER,
  'gaussian.vertical': GAUSSIAN_VERTICAL_FRAGMENT_SHADER,
  ...DEFRINGE_FRAGMENT_SHADERS,
  pack: PACK_FRAGMENT_SHADER,
};

type CompiledProgram = {
  program: WebGLProgram;
  /** Locations of this program object only; WebGL forbids reusing them across programs. */
  uniforms: Map<string, WebGLUniformLocation | null>;
};

/** `rgba32i` and `rg32i` are Reduce Color Fringing's signed 32-bit planes (color-renderable in every WebGL2 context). */
type TargetFormat = 'rgba8ui' | 'rgba16ui' | 'rgba8' | 'rgba32i' | 'rg32i';

type RenderTarget = { format: TargetFormat; texture: WebGLTexture; framebuffer: WebGLFramebuffer };

export class FilterShaderError extends Error {}

/**
 * The GPU cannot run this filter, and nothing else will: `reason` says why. A subclass of
 * `FilterShaderError`, so code that caught that still sees it; no caller may answer it with the CPU
 * reference (PEWORK-1027).
 */
export class FilterGpuUnavailableError extends FilterShaderError {
  readonly reason: GpuFailureReason;

  constructor(reason: GpuFailureReason, message: string) {
    super(message);
    this.name = 'FilterGpuUnavailableError';
    this.reason = reason;
  }
}

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string, label: string): WebGLShader => {
  const shader = gl.createShader(type);
  if (!shader) throw new FilterGpuUnavailableError('compile', `Could not create the ${label} shader`);
  let compiled = false;
  try {
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? '';
      throw new FilterGpuUnavailableError('compile', `The ${label} shader did not compile: ${log}`);
    }
    compiled = true;
    return shader;
  } finally {
    if (!compiled) gl.deleteShader(shader);
  }
};

/** The most GL error flags one drain reads: WebGL keeps at most one per error code. */
const MAX_DRAINED_GL_ERRORS = 8;

/** Reads every error flag (bounded) and returns the worst: OUT_OF_MEMORY over any other, NO_ERROR for none. */
const drainGlErrors = (gl: WebGL2RenderingContext): number => {
  let worst: number = gl.NO_ERROR;
  for (let read = 0; read < MAX_DRAINED_GL_ERRORS; read++) {
    const error = gl.getError();
    if (error === gl.NO_ERROR) break;
    if (worst === gl.NO_ERROR || error === gl.OUT_OF_MEMORY) worst = error;
  }
  return worst;
};

/** Throws what has gone wrong since the last check: a lost context first, then OUT_OF_MEMORY, then any other error. */
const requireNoGlError = (gl: WebGL2RenderingContext): void => {
  if (gl.isContextLost()) throw new FilterGpuUnavailableError('context-lost', RUN_FAILURE_MESSAGES['context-lost']);
  const error = drainGlErrors(gl);
  if (error === gl.NO_ERROR) return;
  throw new FilterGpuUnavailableError(
    error === gl.OUT_OF_MEMORY ? 'out-of-memory' : 'gl-error',
    `WebGL error 0x${error.toString(16)} while filtering`
  );
};

/** Runs that hold pixel-sized textures. A runner between runs keeps only compiled programs and a vertex array. */
let liveRunResources = 0;

/** For a memory census: textures of a run in flight, or of one whose disposal failed, cannot be measured. */
export const hasWebGL2FilterRunResources = (): boolean => liveRunResources > 0;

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
    liveRunResources += 1;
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
    if (!texture) throw new FilterGpuUnavailableError('gl-error', 'Could not create a texture');
    this.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Integer textures cannot be filtered; NEAREST is required for completeness.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, pixels);
    // A refused allocation only sets a flag. Ask now, so nothing further is allocated on top of it.
    requireNoGlError(gl);
    return texture;
  }

  /** A free target of `format`: one not in `busy`, created if the pool has none. */
  target(format: TargetFormat, busy: readonly WebGLTexture[]): RenderTarget {
    const free = this.targets.find((candidate) => candidate.format === format && !busy.includes(candidate.texture));
    if (free) return free;
    const { gl } = this;
    const [internalFormat, layout, type] =
      format === 'rgba8ui'
        ? [gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE]
        : format === 'rgba16ui'
          ? [gl.RGBA16UI, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT]
          : format === 'rgba32i'
            ? [gl.RGBA32I, gl.RGBA_INTEGER, gl.INT]
            : format === 'rg32i'
              ? [gl.RG32I, gl.RG_INTEGER, gl.INT]
              : [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE];
    const texture = this.texture(internalFormat, layout, type, this.width, this.height, null);
    const framebuffer = gl.createFramebuffer();
    if (!framebuffer) throw new FilterGpuUnavailableError('gl-error', 'Could not create a framebuffer');
    const created = { format, texture, framebuffer };
    this.targets.push(created);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      // WebGL2 requires every format here to be color-renderable (ES 3.0 table 3.13, the 32-bit integer ones
      // included: no extension is involved), so an incomplete one is a driver limit (a texture too large) or a
      // non-conforming context; the one typed refusal for both is gl-error. The message is parsed by the stress
      // ladder (e2e/bench/filter-stress-ladder.ts): keep its form.
      throw new FilterGpuUnavailableError('gl-error', `Framebuffer incomplete (0x${status.toString(16)})`);
    }
    return created;
  }

  /**
   * Deletes everything the run made, each once. A step that throws stops none of the others and is not raised: it would
   * replace the run's own failure, or discard a result already read back. Such a run stays counted as live, so a memory
   * census knows it cannot measure.
   */
  dispose() {
    const { gl } = this;
    let failed = false;
    const attempt = (step: () => void) => {
      try {
        step();
      } catch {
        failed = true;
      }
    };
    attempt(() => gl.bindFramebuffer(gl.FRAMEBUFFER, null));
    attempt(() => gl.bindVertexArray(null));
    for (const target of this.targets) attempt(() => gl.deleteFramebuffer(target.framebuffer));
    for (const texture of this.textures) attempt(() => gl.deleteTexture(texture));
    if (!failed) liveRunResources -= 1;
  }
}

type PassInputs = {
  /** Sampler uniform name to texture, bound to texture units 0, 1, … in this order. */
  textures: Readonly<Record<string, WebGLTexture | null>>;
  ints?: Readonly<Record<string, number>>;
};

/** Why a run failed, from the context as it is now: a lost context first, then OUT_OF_MEMORY. */
const classifyRunFailure = (gl: WebGL2RenderingContext, fallback: GpuFailureReason): GpuFailureReason => {
  if (gl.isContextLost()) return 'context-lost';
  return drainGlErrors(gl) === gl.OUT_OF_MEMORY ? 'out-of-memory' : fallback;
};

const RUN_FAILURE_MESSAGES: Record<GpuFailureReason, string> = {
  'no-webgl2': 'WebGL2 is not available',
  'context-lost': 'The WebGL2 context was lost during the run',
  'out-of-memory': 'The GPU ran out of memory during the run',
  'texture-limit': "The raster exceeds this GPU's texture size",
  compile: 'A filter program did not compile',
  'gl-error': 'A WebGL error stopped the run',
};

class WebGL2FilterRunner {
  private readonly programs = new Map<ProgramKey, CompiledProgram>();
  private vertexArray: WebGLVertexArrayObject;
  private readonly gl: WebGL2RenderingContext;
  private readonly onRunFailed: (reason: GpuFailureReason) => void;

  constructor(gl: WebGL2RenderingContext, onRunFailed: (reason: GpuFailureReason) => void = () => {}) {
    this.gl = gl;
    this.onRunFailed = onRunFailed;
    const vertexArray = gl.createVertexArray();
    if (!vertexArray) throw new FilterGpuUnavailableError('gl-error', 'Could not create a vertex array');
    this.vertexArray = vertexArray;
  }

  /**
   * After the browser restored the context: every program, shader and vertex array of the lost one is
   * gone. The cache is dropped without deleting (the handles are dead) and programs compile again on
   * their next use; the vertex array is created now.
   */
  rebuildAfterRestore(): void {
    this.programs.clear();
    const vertexArray = this.gl.createVertexArray();
    if (!vertexArray) throw new FilterGpuUnavailableError('gl-error', 'Could not create a vertex array');
    this.vertexArray = vertexArray;
  }

  /** Whether the context is lost; a context that cannot answer counts as lost. */
  get contextLost(): boolean {
    try {
      return this.gl.isContextLost() !== false;
    } catch {
      return true;
    }
  }

  /** The largest width or height this context accepts; a lost context may answer null. */
  get maxTextureSize(): number {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
  }

  /** Reports `reason` to the lifecycle and throws it. */
  private refuse(reason: GpuFailureReason, message: string): never {
    this.onRunFailed(reason);
    throw new FilterGpuUnavailableError(reason, message);
  }

  /**
   * Refuses, and reports, a run this context cannot take before anything is allocated: the context is
   * lost (also when it gives no texture limit, as a lost one does), or a side of the raster is over
   * MAX_TEXTURE_SIZE. A caller that stages pixels first asks this before staging.
   */
  requireCanRun(width: number, height: number): void {
    if (this.contextLost) this.refuse('context-lost', 'The WebGL2 context is lost');
    const maxSize = this.maxTextureSize;
    if (typeof maxSize !== 'number' || !Number.isFinite(maxSize) || maxSize <= 0) {
      this.refuse('context-lost', 'The WebGL2 context gave no texture limit: it is lost');
    }
    if (width > maxSize || height > maxSize) {
      this.refuse('texture-limit', `A ${width}×${height} raster exceeds this GPU's texture size (${maxSize})`);
    }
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
      if (!program) throw new FilterGpuUnavailableError('compile', `Could not create the ${label} program`);
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) ?? '';
        throw new FilterGpuUnavailableError('compile', `The ${label} program did not link: ${log}`);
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
   * that into bytes and reads it back. Throws `FilterGpuUnavailableError` for anything the GPU cannot
   * do, before or during the run, with its reason, and reports the reason to the lifecycle. The input
   * is never touched. A stale GL error flag left by an earlier failed run is drained first, so it is
   * not blamed on this one.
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
    const { gl } = this;
    this.requireCanRun(width, height);
    // A flag an earlier run left (it threw before reading it) belongs to that run, not this one. OUT_OF_MEMORY is not as
    // harmless: GL leaves its state undefined after one, so this run is refused, once.
    if (drainGlErrors(gl) === gl.OUT_OF_MEMORY) this.refuse('out-of-memory', RUN_FAILURE_MESSAGES['out-of-memory']);

    // Compile everything first, so a broken program fails before any GPU work.
    try {
      for (const key of [...programs, 'pack' as const]) this.program(key);
    } catch (error) {
      if (!(error instanceof FilterShaderError)) throw error;
      const reason = classifyRunFailure(gl, 'compile');
      this.refuse(reason, reason === 'compile' ? error.message : RUN_FAILURE_MESSAGES[reason]);
    }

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
      // A draw that failed leaves nothing to read: refuse before reserving the readback.
      requireNoGlError(gl);
      const output = new Uint8ClampedArray(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, output);
      // A context lost mid-run reads back zeros without throwing; refuse them.
      requireNoGlError(gl);
      return output;
    } catch (error) {
      // A lost context fails later calls in driver-specific ways (an incomplete framebuffer, a
      // null object), and an allocation the driver refused shows as OUT_OF_MEMORY on the flag: report
      // the cause, so the refusal names it. Anything that is not a GPU failure (a RangeError from the
      // filter itself) passes through untouched.
      if (!(error instanceof FilterShaderError) && !gl.isContextLost()) throw error;
      const fallback = error instanceof FilterGpuUnavailableError ? error.reason : 'gl-error';
      const reason = classifyRunFailure(gl, fallback);
      this.onRunFailed(reason);
      if (error instanceof FilterGpuUnavailableError && error.reason === reason) throw error;
      throw new FilterGpuUnavailableError(
        reason,
        error instanceof Error && reason === fallback ? error.message : RUN_FAILURE_MESSAGES[reason]
      );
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

  /**
   * `reduceColorFringingInt(pixels, params)` (`defringe-int.ts`, algo 1) on the GPU, byte for byte: straight-alpha
   * RGBA8 in, new bytes out, the input never touched, every alpha byte kept, edges clamped (the only edge mode).
   * Six integer passes (`webgl2-defringe.ts` documents the split and each pass's format) plus the pack. The
   * parameters are read once and checked first, so an invalid one is the oracle's `RangeError`. Both amounts at
   * 0 still run (every gate is then 0 and the result is the input); `isIdentity` is the registry's business.
   *
   * GPU memory at the peak: 44 bytes per pixel plus the 64 KiB table texture (`DEFRINGE_GPU_BYTES_PER_PIXEL`);
   * nothing is admitted or refused here by size beyond the texture limit, as for the Gaussian: the memory plan
   * (`filter-memory-plan.ts`, path `gpu-defringe`) is what admission reads.
   */
  defringe(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    params: ReduceColorFringingParams
  ): Uint8ClampedArray {
    const { purpleAmount, greenAmount, fringeWidth, reach } = readDefringeParams(params);
    const { gl } = this;
    return this.execute(pixels, width, height, DEFRINGE_PROGRAM_KEYS, (resources, source) => {
      const tables = resources.texture(
        gl.R32I,
        gl.RED_INTEGER,
        gl.INT,
        DEFRINGE_TABLE_WIDTH,
        DEFRINGE_TABLE_HEIGHT,
        defringeTableTexels()
      );
      const lab = resources.target('rgba32i', []);
      this.draw('defringe.lab', lab, { textures: { u_source: source, u_tables: tables } });
      const rows = resources.target('rg32i', []);
      this.draw('defringe.lumaRows', rows, { textures: { u_lab: lab.texture, u_tables: tables } });
      const edgeAxial = resources.target('rg32i', [rows.texture]);
      this.draw('defringe.edgeAxial', edgeAxial, {
        textures: { u_rows: rows.texture, u_source: source, u_tables: tables },
      });
      // The luminance rows are spent: the dilated plane takes their texture.
      const dilated = resources.target('rg32i', [edgeAxial.texture]);
      this.draw('defringe.dilateRows', dilated, {
        textures: { u_edgeAxial: edgeAxial.texture, u_tables: tables },
        ints: { u_radius: fringeWidth },
      });
      // The edge and axial plane is spent: the gate takes its texture.
      const gate = resources.target('rg32i', [dilated.texture]);
      this.draw('defringe.gate', gate, {
        textures: { u_dilated: dilated.texture, u_lab: lab.texture, u_source: source, u_tables: tables },
        ints: { u_radius: fringeWidth, u_purpleAmount: purpleAmount, u_greenAmount: greenAmount },
      });
      const result = resources.target('rgba8ui', [source]);
      this.draw('defringe.propagate', result, {
        textures: { u_gate: gate.texture, u_lab: lab.texture, u_source: source, u_tables: tables },
        ints: { u_reach: reach },
      });
      return result.texture;
    });
  }
}

const CONTEXT_ATTRIBUTES: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: false,
};

type RunnerInstance = Readonly<{
  canvas: OffscreenCanvas;
  gl: WebGL2RenderingContext;
  runner: WebGL2FilterRunner;
  detach: () => void;
}>;

let instance: RunnerInstance | null = null;

/** A context was created once: a later `getContext` that returns null is a GPU going away, not no WebGL2. */
let hadContext = false;
const gpuStateListeners = new Set<(snapshot: GpuLifecycleSnapshot) => void>();

const notifyGpuState = (snapshot: GpuLifecycleSnapshot) => {
  for (const listener of [...gpuStateListeners]) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error('A GPU state listener failed', error);
    }
  }
};

const newLifecycle = (now: () => number, policy: GpuLifecyclePolicy): GpuLifecycle => {
  const created = createGpuLifecycle({ now, policy });
  created.subscribe(notifyGpuState);
  return created;
};

const defaultClock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
let lifecycle = newLifecycle(defaultClock, DEFAULT_GPU_LIFECYCLE_POLICY);

/** `gl.isContextLost()`, never throwing: an object that cannot answer is not a usable context. */
const contextIsLost = (gl: WebGL2RenderingContext): boolean => {
  try {
    return gl.isContextLost() !== false;
  } catch {
    return true;
  }
};

/**
 * Gives a context back to the browser now (review finding 6), instead of when it is collected:
 * Chrome keeps about 16 live contexts and evicts the oldest, which may be another canvas of the app.
 * Never throws; a context that is already lost, or has no such extension, is left as it is.
 */
const releaseContext = (gl: WebGL2RenderingContext) => {
  try {
    if (contextIsLost(gl)) return;
    (gl.getExtension('WEBGL_lose_context') as { loseContext: () => void } | null)?.loseContext();
  } catch {
    // Nothing to release.
  }
};

const dropInstance = () => {
  const dropped = instance;
  instance = null;
  if (!dropped) return;
  // Listeners first: the loss this causes is ours, not news for the lifecycle.
  dropped.detach();
  releaseContext(dropped.gl);
};

/**
 * Listens on `canvas` for the loss and restore of its context. `preventDefault` on the loss is what
 * allows the browser to restore it. Only the current instance's canvas moves the lifecycle.
 */
const listenForContextEvents = (canvas: OffscreenCanvas): (() => void) => {
  if (typeof canvas.addEventListener !== 'function') return () => {};
  const onLost = (event: Event) => {
    event.preventDefault();
    if (instance?.canvas === canvas) lifecycle.dispatch({ type: 'contextlost' });
  };
  const onRestored = () => {
    if (instance?.canvas === canvas) lifecycle.dispatch({ type: 'contextrestored' });
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  return () => {
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
  };
};

/** A new context and its runner, or null with the reason recorded. Never throws. */
const createInstance = (): WebGL2FilterRunner | null => {
  const absent = hadContext ? 'context-lost' : 'no-webgl2';
  if (typeof OffscreenCanvas === 'undefined') {
    lifecycle.dispatch({ type: 'create-failed', reason: absent });
    return null;
  }
  let gl: WebGL2RenderingContext | null = null;
  let detach = () => {};
  try {
    const canvas = new OffscreenCanvas(1, 1);
    gl = canvas.getContext('webgl2', CONTEXT_ATTRIBUTES) as WebGL2RenderingContext | null;
    if (!gl) {
      lifecycle.dispatch({ type: 'create-failed', reason: absent });
      return null;
    }
    // A context that is lost from the start (the GPU process is restarting) is no context yet.
    if (contextIsLost(gl)) {
      releaseContext(gl);
      lifecycle.dispatch({ type: 'create-failed', reason: 'context-lost' });
      return null;
    }
    detach = listenForContextEvents(canvas);
    // Inside the try (audit M1): a context lost at creation makes `createVertexArray` return null,
    // which the constructor reports; that is a failed creation, not an error for the caller.
    const runner = new WebGL2FilterRunner(gl, (reason) => lifecycle.dispatch({ type: 'run-failed', reason }));
    instance = Object.freeze({ canvas, gl, runner, detach });
    hadContext = true;
    lifecycle.dispatch({ type: 'created' });
    return runner;
  } catch {
    // Some engines throw from `getContext` rather than return null; a constructor can fail too.
    detach();
    const reason = gl ? (contextIsLost(gl) ? 'context-lost' : 'gl-error') : absent;
    if (gl) releaseContext(gl);
    lifecycle.dispatch({ type: 'create-failed', reason });
    return null;
  }
};

/**
 * The shared runner, or null when the GPU cannot run a filter now; `getGpuState()` then says why.
 * Never throws.
 *
 * A context found lost (by its event or by asking it) is replaced by a fresh one within the creation
 * budget; a context the browser restored keeps its runner, which rebuilds its vertex array and
 * compiles its programs again on their next use. Once the state is `blocked` this returns null until
 * reload.
 */
export const getWebGL2FilterRunner = (): WebGL2FilterRunner | null => {
  const current = instance;
  if (current && contextIsLost(current.gl)) lifecycle.dispatch({ type: 'contextlost' });
  const { state } = lifecycle.snapshot();
  if (current && state === 'available' && !contextIsLost(current.gl)) return current.runner;
  if (state === 'blocked') {
    dropInstance();
    return null;
  }
  if (!lifecycle.mayCreate()) return null;
  if (current && state === 'restoring' && !contextIsLost(current.gl)) {
    try {
      current.runner.rebuildAfterRestore();
      lifecycle.dispatch({ type: 'created' });
      return current.runner;
    } catch {
      lifecycle.dispatch({ type: 'create-failed', reason: contextIsLost(current.gl) ? 'context-lost' : 'gl-error' });
      dropInstance();
      return null;
    }
  }
  dropInstance();
  return createInstance();
};

export type { WebGL2FilterRunner };

/**
 * The runner already in hand, asked of nothing that can make one (PEWORK-2306): one look at the instance and one read of whether its
 * context is lost, then the lifecycle's state when the context is not. A context found lost is recorded (the lifecycle starts its
 * backoff) and the answer is no runner at once; the lifecycle is not read again after that, since a subscriber may have moved it. It
 * never drops, creates or rebuilds a runner: that is `getWebGL2FilterRunner`, which reads the context twice and may go on to a
 * creation, and is asked only where the page admits one.
 */
export const peekWebGL2FilterRunner = (): WebGL2FilterRunner | null => {
  const current = instance;
  if (!current) return null;
  if (contextIsLost(current.gl)) {
    lifecycle.dispatch({ type: 'contextlost' });
    return null;
  }
  return lifecycle.snapshot().state === 'available' ? current.runner : null;
};

/** The GPU lifecycle as it is now. */
export const getGpuState = (): GpuLifecycleSnapshot => lifecycle.snapshot();

/**
 * How long until a lost GPU may be asked for a new context (`gpuRetryInMs`, with the lifecycle's own
 * clock and policy): 0 now, null when waiting will not make an attempt due (PEWORK-1036).
 */
export const gpuRetryDueInMs = (): number | null => lifecycle.retryInMs();

/** Why the GPU cannot run a filter now, for a caller that got no runner: the state's reason, else `no-webgl2`. */
export const gpuUnavailableReason = (): GpuFailureReason => lifecycle.snapshot().reason ?? 'no-webgl2';

/**
 * Records a run the GPU refused before it reached the runner (a caller's own check of a context lost
 * since it was handed out, or of the texture limit), as the runner records its own.
 */
export const reportGpuRunFailure = (reason: GpuFailureReason): void => {
  lifecycle.dispatch({ type: 'run-failed', reason });
};

/** Calls `listener` after every change of the GPU state; returns the unsubscribe. */
export const subscribeGpuState = (listener: (snapshot: GpuLifecycleSnapshot) => void): (() => void) => {
  const own = (snapshot: GpuLifecycleSnapshot) => listener(snapshot);
  gpuStateListeners.add(own);
  return () => {
    gpuStateListeners.delete(own);
  };
};

export type GaussianBlurResult = {
  pixels: Uint8ClampedArray;
  backend: 'webgl2';
  /** Always null: there is no fallback (PEWORK-1027); kept so older callers still read the field. */
  fallbackReason: null;
};

/**
 * The Gaussian on the GPU, or a `FilterGpuUnavailableError` naming why not: no WebGL2, a raster over
 * the texture-size limit, a program the driver refuses, a context lost during the run, the GPU out of
 * memory. There is no CPU fallback (PEWORK-1027): `gaussianBlurRgba8` is the test oracle. An invalid
 * radius or raster is a `RangeError`, as from the oracle.
 */
export function gaussianBlurRgba8Accelerated(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): GaussianBlurResult {
  const gpu = getWebGL2FilterRunner();
  if (!gpu) {
    // The radius is checked first, so an invalid one is the same RangeError with or without a GPU.
    gaussianWeights(radius);
    if (!Number.isInteger(width) || !Number.isInteger(height) || src.length !== width * height * 4) {
      throw new RangeError(`${src.length} bytes are not a ${width}×${height} RGBA raster`);
    }
    const reason = gpuUnavailableReason();
    throw new FilterGpuUnavailableError(reason, RUN_FAILURE_MESSAGES[reason]);
  }
  return { pixels: gpu.gaussianBlur(src, width, height, radius), backend: 'webgl2', fallbackReason: null };
}

/**
 * For tests: forget the runner and start a fresh lifecycle, optionally with an injected clock and
 * policy. Listeners subscribed with `subscribeGpuState` stay subscribed and hear the reset.
 */
export const resetWebGL2FilterRunnerForTests = (
  options: Readonly<{ now?: () => number; policy?: GpuLifecyclePolicy }> = {}
): void => {
  dropInstance();
  hadContext = false;
  lifecycle = newLifecycle(options.now ?? defaultClock, options.policy ?? DEFAULT_GPU_LIFECYCLE_POLICY);
  notifyGpuState(lifecycle.snapshot());
};
