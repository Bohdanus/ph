import type { BoxBlurImage } from '../box-blur.ts';
import {
  BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER,
  BOX_BLUR_VERTICAL_FRAGMENT_SHADER,
  estimateBoxBlurGpu,
} from './webgl2-box-blur-proof-shaders.ts';
import { PACK_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';

/**
 * Private qualification fixture only, deliberately not a runner or an app admission boundary.
 * Use a fresh isolated GL context, never the editor singleton. No registry or Store writes.
 */
type BoxBlurProofRefusalReason =
  'invalid-input' | 'context-lost' | 'texture-limit' | 'test-budget' | 'compile' | 'gl-error' | 'framebuffer';

export class BoxBlurProofRefused extends Error {
  readonly reason: BoxBlurProofRefusalReason;

  constructor(reason: BoxBlurProofRefusalReason, message: string = reason) {
    super(message);
    this.reason = reason;
  }
}

// Mirrors the existing runner's full-screen triangle and pack. Retain all four texture objects
// until readback to test the planned liveness. Cap the fixture well below production sizes.
const VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

export function runBoxBlurProof(
  gl: WebGL2RenderingContext,
  image: BoxBlurImage,
  radius: number,
  budget = { bytes: 8 * 1024 * 1024, reads: 4_000_000 },
  // Test instrumentation, e.g. inject loss at a pass boundary; never an app callback.
  afterDraw?: (pass: number) => void
): { data: Uint8ClampedArray; textureBytes: number; readbackBytes: number } {
  const { width, height, data } = image;
  let plan: ReturnType<typeof estimateBoxBlurGpu>;
  try {
    plan = estimateBoxBlurGpu(width, height, radius);
  } catch {
    throw new BoxBlurProofRefused('invalid-input');
  }
  if (data.length !== width * height * 4) throw new BoxBlurProofRefused('invalid-input');
  if (gl.isContextLost()) throw new BoxBlurProofRefused('context-lost');
  if (
    !Number.isSafeInteger(budget.bytes) ||
    !Number.isSafeInteger(budget.reads) ||
    budget.bytes < plan.incrementalBytes ||
    budget.reads < plan.texelReadsUpperBound
  )
    throw new BoxBlurProofRefused('test-budget');
  const maxSide = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
  if (width > maxSide || height > maxSide || width > viewport[0] || height > viewport[1]) {
    throw new BoxBlurProofRefused('texture-limit');
  }
  const check = () => {
    if (gl.isContextLost()) throw new BoxBlurProofRefused('context-lost');
    if (gl.getError() !== gl.NO_ERROR) throw new BoxBlurProofRefused('gl-error');
  };
  check();

  const shaders: WebGLShader[] = [];
  const programs: WebGLProgram[] = [];
  const textures: WebGLTexture[] = [];
  const framebuffers: WebGLFramebuffer[] = [];
  let vao: WebGLVertexArrayObject | null = null;
  let textureBytes = 0;
  const requireObject = <T>(value: T | null): T => {
    if (value === null) {
      check();
      throw new BoxBlurProofRefused('gl-error');
    }
    return value;
  };
  const shader = (type: number, source: string) => {
    const value = requireObject(gl.createShader(type));
    shaders.push(value);
    gl.shaderSource(value, source);
    gl.compileShader(value);
    check();
    if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) {
      throw new BoxBlurProofRefused('compile', `Box Blur proof shader compilation: ${gl.getShaderInfoLog(value)}`);
    }
    return value;
  };
  const program = (vertex: WebGLShader, source: string) => {
    const fragment = shader(gl.FRAGMENT_SHADER, source);
    const value = requireObject(gl.createProgram());
    programs.push(value);
    gl.attachShader(value, vertex);
    gl.attachShader(value, fragment);
    gl.linkProgram(value);
    check();
    if (!gl.getProgramParameter(value, gl.LINK_STATUS)) {
      throw new BoxBlurProofRefused('compile', `Box Blur proof shader link: ${gl.getProgramInfoLog(value)}`);
    }
    return value;
  };
  const texture = (internal: number, format: number, type: number, bytes: number, pixels: Uint8Array | null) => {
    const value = requireObject(gl.createTexture());
    textures.push(value);
    gl.bindTexture(gl.TEXTURE_2D, value);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, pixels);
    check();
    textureBytes += width * height * bytes;
    return value;
  };
  const target = (internal: number, format: number, type: number, bytes: number) => {
    const tex = texture(internal, format, type, bytes, null);
    const fb = requireObject(gl.createFramebuffer());
    framebuffers.push(fb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    check();
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      check();
      throw new BoxBlurProofRefused('framebuffer');
    }
    check();
    return { tex, fb };
  };
  const draw = (value: WebGLProgram, fb: WebGLFramebuffer, inputs: Record<string, WebGLTexture>, pass: number) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.useProgram(value);
    Object.entries(inputs).forEach(([name, tex], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(value, name), unit);
    });
    if (pass !== 3) gl.uniform1i(gl.getUniformLocation(value, 'u_radius'), radius);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    check();
    afterDraw?.(pass);
    check();
  };

  try {
    const vertex = shader(gl.VERTEX_SHADER, VERTEX);
    const horizontal = program(vertex, BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER);
    const vertical = program(vertex, BOX_BLUR_VERTICAL_FRAGMENT_SHADER);
    const pack = program(vertex, PACK_FRAGMENT_SHADER);
    vao = requireObject(gl.createVertexArray());
    gl.bindVertexArray(vao);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.disable(gl.DITHER);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    check();
    const source = texture(
      gl.RGBA8UI,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_BYTE,
      4,
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
    const pass1 = target(gl.RGBA32UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT, 16);
    draw(horizontal, pass1.fb, { u_source: source }, 1);
    const result = target(gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, 4);
    draw(vertical, result.fb, { u_pass1: pass1.tex, u_source: source }, 2);
    const packed = target(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 4);
    draw(pack, packed.fb, { u_source: result.tex }, 3);
    const output = new Uint8ClampedArray(data.length);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, output);
    check(); // A lost context may return zeros; never return those as an accepted result.
    return { data: output, textureBytes, readbackBytes: output.byteLength };
  } finally {
    // All privately created objects have one cleanup path. GL deletion requests are NOT proof of
    // physical settlement; the production owner must integrate the real retirement boundary.
    gl.useProgram(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    for (const fb of framebuffers) gl.deleteFramebuffer(fb);
    for (const tex of textures) gl.deleteTexture(tex);
    for (const value of programs) gl.deleteProgram(value);
    for (const value of shaders) gl.deleteShader(value);
    if (vao) gl.deleteVertexArray(vao);
  }
}
