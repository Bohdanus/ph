import { activeFilters, type FilterStack, type FilterType } from './filter-stack.ts';

/**
 * Runs a filter stack on the GPU with WebGL2, synchronously, so it fits the editor's synchronous
 * tool-processor contract (review finding F01: the proposal returned a Promise where every caller
 * destructures a tuple).
 *
 * The pipeline is integer end to end: pixels are uploaded as RGBA8UI, every pass reads with
 * `texelFetch` from a `usampler2D` and writes `uvec4` to an RGBA8UI attachment, and the result is
 * read back as integers. Nothing is premultiplied, colour-managed, filtered or normalised on the
 * way, so the GPU result can be — and is tested to be — byte-identical to the CPU reference in
 * `filter-stack.ts`. That identity is what lets durable history replay fall back to the CPU on a
 * device without WebGL2 and still reproduce the committed pixels.
 *
 * The review's F05 defects are addressed by construction:
 * - the full-screen triangle is generated from `gl_VertexID` in clip space, so there are no
 *   attribute locations to assume and no pixel/clip coordinate mix-up;
 * - each pass reads the pixel at its own `gl_FragCoord`, so orientation and every rectangular size
 *   are covered without resampling;
 * - samplers and integer uniforms are set with `uniform1i`, and locations are looked up per program
 *   object and cached on that object, never keyed by a string;
 * - a shader that fails to compile or link throws with its log, instead of passing the input through.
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

const FRAGMENT_SHADERS: Record<FilterType, string> = {
  'adjustment.invert': INVERT_FRAGMENT_SHADER,
};

type CompiledProgram = {
  program: WebGLProgram;
  /** Locations of this program object only; WebGL forbids reusing them across programs. */
  uniforms: Map<string, WebGLUniformLocation | null>;
};

export class FilterShaderError extends Error {}

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string, label: string): WebGLShader => {
  const shader = gl.createShader(type);
  if (!shader) throw new FilterShaderError(`Could not create the ${label} shader`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? '';
    gl.deleteShader(shader);
    throw new FilterShaderError(`The ${label} shader did not compile: ${log}`);
  }
  return shader;
};

class WebGL2FilterRunner {
  private readonly programs = new Map<FilterType, CompiledProgram>();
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

  /** Compiles and links the program for `type` once per context, throwing with the driver log on failure. */
  program(type: FilterType): CompiledProgram {
    const cached = this.programs.get(type);
    if (cached) return cached;
    const { gl } = this;
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER, 'full-screen vertex');
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADERS[type], `${type} fragment`);
    const program = gl.createProgram();
    if (!program) throw new FilterShaderError(`Could not create the ${type} program`);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? '';
      gl.deleteProgram(program);
      throw new FilterShaderError(`The ${type} program did not link: ${log}`);
    }
    const compiled = { program, uniforms: new Map<string, WebGLUniformLocation | null>() };
    this.programs.set(type, compiled);
    return compiled;
  }

  private uniform(compiled: CompiledProgram, name: string): WebGLUniformLocation | null {
    if (!compiled.uniforms.has(name)) compiled.uniforms.set(name, this.gl.getUniformLocation(compiled.program, name));
    return compiled.uniforms.get(name) ?? null;
  }

  private createIntegerTexture(
    internalFormat: number,
    format: number,
    width: number,
    height: number,
    pixels: Uint8Array | null
  ): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    if (!texture) throw new FilterShaderError('Could not create a texture');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Integer textures cannot be filtered; NEAREST is required for completeness.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, gl.UNSIGNED_BYTE, pixels);
    return texture;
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
    if (
      width > this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) ||
      height > this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE)
    ) {
      throw new FilterShaderError(`A ${width}×${height} raster exceeds this GPU's texture size`);
    }

    // Compile everything first, so a broken program fails before any GPU work.
    const compiled = filters.map((entry) => this.program(entry.type));

    const { gl } = this;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const textures: WebGLTexture[] = [];
    const framebuffers: WebGLFramebuffer[] = [];
    try {
      const ping = this.createIntegerTexture(gl.RGBA8UI, gl.RGBA_INTEGER, width, height, bytes);
      const pong = this.createIntegerTexture(gl.RGBA8UI, gl.RGBA_INTEGER, width, height, null);
      textures.push(ping, pong);
      const maskTexture = mask ? this.createIntegerTexture(gl.R8UI, gl.RED_INTEGER, width, height, mask) : null;
      if (maskTexture) textures.push(maskTexture);

      const targets = [ping, pong].map((texture) => {
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) throw new FilterShaderError('Could not create a framebuffer');
        framebuffers.push(framebuffer);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE)
          throw new FilterShaderError(`Framebuffer incomplete (0x${status.toString(16)})`);
        return framebuffer;
      });

      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(this.vertexArray);

      // Pass i reads textures[i % 2] and writes the other one, so filters run strictly in stack order.
      let read = 0;
      for (const program of compiled) {
        const write = 1 - read;
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets[write]);
        gl.useProgram(program.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textures[read]);
        gl.uniform1i(this.uniform(program, 'u_source'), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, maskTexture);
        gl.uniform1i(this.uniform(program, 'u_mask'), 1);
        gl.uniform1i(this.uniform(program, 'u_hasMask'), maskTexture ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        read = write;
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, targets[read]);
      const readback = new Uint32Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, readback);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new FilterShaderError(`WebGL error 0x${error.toString(16)} while filtering`);
      return Uint8ClampedArray.from(readback);
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      for (const framebuffer of framebuffers) gl.deleteFramebuffer(framebuffer);
      for (const texture of textures) gl.deleteTexture(texture);
    }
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

/** For tests: forget the cached runner and availability. */
export const resetWebGL2FilterRunnerForTests = (): void => {
  runner = null;
  unavailable = false;
};
