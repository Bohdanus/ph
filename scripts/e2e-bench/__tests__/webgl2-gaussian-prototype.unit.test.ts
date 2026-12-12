import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gaussianBlurRgba8, gaussianWeights } from '../../../src/filters/gaussian.ts';
import { WebGL2GaussianPrototype, gaussianBlurRgba8Uint16 } from '../webgl2-gaussian-prototype';

/**
 * WHAT THE PROTOTYPE CLAIMS
 * -------------------------
 * `gaussianBlurRgba8Uint16` is "the reference `gaussianBlurRgba8` with its two pass-1 buffers
 * narrowed from Uint32 to Uint16" because "pass-1 values are at most 65 280". That is a claim of
 * BIT-EXACT equality with the reference, so it is tested as equality, never as a tolerance.
 *
 * The WebGL2 class cannot run for real here (no GL context in Node). Its non-pixel behaviour is
 * tested against a recording fake of the context; the arithmetic in its shaders is not executed by
 * anything in this file.
 */

/** A small deterministic generator, so a failure names the same bytes on every run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
}

type Shape = { name: string; width: number; height: number };

const SHAPES: readonly Shape[] = [
  { name: '1x1', width: 1, height: 1 },
  { name: 'a single row', width: 9, height: 1 },
  { name: 'a single column', width: 1, height: 9 },
  { name: 'square 6x6', width: 6, height: 6 },
  { name: 'wide 13x4', width: 13, height: 4 },
  { name: 'tall 4x13', width: 4, height: 13 },
];

const RADII = [0, 0.5, 1, 2, 3.3, 8, 64] as const;

/** Random RGBA: every value 0..255 including alpha 0 and 255, plus a block of fully transparent pixels. */
function noisyImage({ width, height }: Shape, seed: number): Uint8ClampedArray {
  const next = lcg(seed);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = next();
  // Pixel 0 transparent with non-zero colour: exercises the "keep the source colour when D = 0" branch.
  if (pixels.length >= 4) pixels.set([200, 100, 50, 0], 0);
  return pixels;
}

describe('gaussianBlurRgba8Uint16 against the CPU reference', () => {
  describe.each(SHAPES)('on $name', (shape) => {
    it.each(RADII)('is byte-identical to gaussianBlurRgba8 at radius %s', (radius) => {
      const src = noisyImage(shape, 0x1234 + shape.width * 31 + shape.height);
      const expected = gaussianBlurRgba8(src, shape.width, shape.height, radius);
      const actual = gaussianBlurRgba8Uint16(src, shape.width, shape.height, radius);
      expect(actual.length).toBe(shape.width * shape.height * 4);
      expect(Array.from(actual)).toEqual(Array.from(expected));
    });
  });

  it('is byte-identical on an opaque photo-like image', () => {
    const shape = { name: 'opaque', width: 17, height: 11 };
    const src = noisyImage(shape, 7);
    for (let i = 3; i < src.length; i += 4) src[i] = 255;
    for (const radius of [1.7, 5]) {
      expect(Array.from(gaussianBlurRgba8Uint16(src, 17, 11, radius))).toEqual(
        Array.from(gaussianBlurRgba8(src, 17, 11, radius))
      );
    }
  });

  it('does not overflow 16 bits at the largest pass-1 values (every channel 255, alpha 255, radius 64)', () => {
    // Pass-1 colour is at most 255 * 255 = 65025 and pass-1 alpha at most 255 * 256 = 65280, both
    // under 65535. A pass-1 buffer narrower than 16 bits would wrap here and darken the result.
    const src = new Uint8ClampedArray(5 * 5 * 4).fill(255);
    const out = gaussianBlurRgba8Uint16(src, 5, 5, 64);
    expect(Array.from(out)).toEqual(new Array(5 * 5 * 4).fill(255));
  });

  it('keeps a uniform opaque image unchanged (the weights sum to exactly 16384)', () => {
    // Hand-checked: pass-1 red = (16384 * 200 * 255 + 8192) >> 14 = 51000, pass-1 alpha = 65280,
    // D = (16384 * 65280 + 128) >> 8 = 4177920 and red = floor((16384 * 51000 + 2088960) / 4177920) = 200.
    const pixel = [200, 100, 50, 255];
    const src = new Uint8ClampedArray(9 * 4);
    for (let i = 0; i < 9; i++) src.set(pixel, i * 4);
    const out = gaussianBlurRgba8Uint16(src, 3, 3, 2);
    expect(Array.from(out)).toEqual(Array.from(src));
  });

  it('blurs a one-pixel white impulse on black into the radius-1 weights, 255 * w / 16384 rounded', () => {
    // Radius 1: kernel half-width 3 and weights [73, 885, 3966, 6536, 3966, 885, 73] (sum 16384),
    // from 16384 * exp(-i^2 / 2) / sum, rounded, with the centre absorbing the remainder.
    expect(Array.from(gaussianWeights(1))).toEqual([73, 885, 3966, 6536, 3966, 885, 73]);
    // One 7x1 opaque row, white at x = 3. Pass 1 red is (w * 255 * 255 + 8192) >> 14, giving
    // [290, 3512, 15740, 25940, 15740, 3512, 290]; every alpha stays 65280. The single row makes
    // the vertical pass a plain re-weighting by 16384, so red = round(pass1 / 255): 1, 14, 62, 102.
    const src = new Uint8ClampedArray(7 * 4);
    for (let x = 0; x < 7; x++) src.set(x === 3 ? [255, 255, 255, 255] : [0, 0, 0, 255], x * 4);
    const out = gaussianBlurRgba8Uint16(src, 7, 1, 1);
    const reds = Array.from({ length: 7 }, (_, x) => out[x * 4]);
    expect(reds).toEqual([1, 14, 62, 102, 62, 14, 1]);
    expect(Array.from({ length: 7 }, (_, x) => out[x * 4 + 3])).toEqual(new Array(7).fill(255));
    // The impulse is grey, so green and blue match red.
    expect(Array.from({ length: 7 }, (_, x) => out[x * 4 + 1])).toEqual(reds);
    expect(Array.from({ length: 7 }, (_, x) => out[x * 4 + 2])).toEqual(reds);
  });

  it('matches the reference on a nearly transparent image, where the divisor D is small', () => {
    // 2x2 at radius 1.5 with alpha 0, 2, 3 and 0. D is a few thousand here, so dropping the +128
    // rounding bias of D = (A + 128) >> 8 moves a result byte (162 instead of 161 in the first red).
    const src = new Uint8ClampedArray([84, 90, 5, 0, 207, 87, 95, 2, 131, 18, 131, 3, 211, 35, 163, 0]);
    const expected = [161, 46, 117, 1, 181, 64, 107, 1, 145, 31, 125, 1, 161, 46, 116, 1];
    expect(Array.from(gaussianBlurRgba8(src, 2, 2, 1.5))).toEqual(expected);
    expect(Array.from(gaussianBlurRgba8Uint16(src, 2, 2, 1.5))).toEqual(expected);
  });

  it('keeps the colour of a pixel whose alpha rounds to zero, as the reference documents', () => {
    // From the reference's own header: at radius 1 the 2x1 image [0,255,0,0, 255,0,0,1] becomes
    // [255,0,0,0, 255,0,0,1]. The divisor D is still above 0, so the colour is computed.
    const src = new Uint8ClampedArray([0, 255, 0, 0, 255, 0, 0, 1]);
    expect(Array.from(gaussianBlurRgba8Uint16(src, 2, 1, 1))).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
  });

  it('copies the source colour where nothing in the neighbourhood has any alpha', () => {
    // Fully transparent everywhere: D = 0, so the source RGB is kept and alpha is 0.
    const src = new Uint8ClampedArray([10, 20, 30, 0, 40, 50, 60, 0]);
    expect(Array.from(gaussianBlurRgba8Uint16(src, 2, 1, 2))).toEqual([10, 20, 30, 0, 40, 50, 60, 0]);
  });

  it('returns a copy at radius 0, not the input buffer, and never touches the input', () => {
    const src = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
    const out = gaussianBlurRgba8Uint16(src, 2, 1, 0);
    expect(Array.from(out)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(out).not.toBe(src);
    out[0] = 99;
    expect(src[0]).toBe(1);

    const before = Array.from(src);
    gaussianBlurRgba8Uint16(src, 2, 1, 3);
    expect(Array.from(src)).toEqual(before);
  });

  it('rejects a radius outside [0, 64] or not finite with the weights RangeError', () => {
    const src = new Uint8ClampedArray(4);
    for (const radius of [-1, 64.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => gaussianBlurRgba8Uint16(src, 1, 1, radius), `radius ${radius}`).toThrow(RangeError);
    }
    expect(() => gaussianBlurRgba8Uint16(src, 1, 1, 65)).toThrow(/gaussianWeights: radius must be a finite number/);
  });
});

// ---------------------------------------------------------------------------------------------
// WebGL2GaussianPrototype, against a recording fake of the WebGL2 context.

type GlCall = { name: string; args: unknown[] };

type FakeGlOptions = {
  maxTextureSize?: number;
  /** `null` makes `createVertexArray` fail. */
  vertexArray?: object | null;
  compileOk?: boolean;
  linkOk?: boolean;
  shaderLog?: string | null;
  programLog?: string | null;
  framebufferStatus?: number;
  error?: number;
  /** Fills the destination of a `readPixels(0, 0, width, height, ...)` read. */
  fill?: (width: number, height: number, destination: ArrayBufferView) => void;
};

/**
 * A WebGL2 context that records every method call. Upper-case property reads (`gl.RGBA8UI`) return
 * a distinct number per name, so an assertion can say which constant a call used without the
 * values being the real GL enums.
 */
function createFakeGl(options: FakeGlOptions = {}) {
  const calls: GlCall[] = [];
  const constants = new Map<string, number>();
  const constant = (name: string): number => {
    if (!constants.has(name)) constants.set(name, 0x1000 + constants.size);
    return constants.get(name)!;
  };
  const counters = { shader: 0, program: 0, texture: 0, framebuffer: 0 };

  const behaviour: Record<string, (...args: never[]) => unknown> = {
    getParameter: (parameter: number) =>
      parameter === constant('MAX_TEXTURE_SIZE') ? (options.maxTextureSize ?? 16384) : 0,
    createVertexArray: () => (options.vertexArray === undefined ? { kind: 'vertex-array' } : options.vertexArray),
    createShader: (type: number) => ({ kind: 'shader', type, n: ++counters.shader }),
    getShaderParameter: () => options.compileOk ?? true,
    getShaderInfoLog: () => (options.shaderLog === undefined ? 'shader log' : options.shaderLog),
    createProgram: () => ({ kind: 'program', n: ++counters.program }),
    getProgramParameter: () => options.linkOk ?? true,
    getProgramInfoLog: () => (options.programLog === undefined ? 'program log' : options.programLog),
    getUniformLocation: (_program: unknown, name: string) => ({ kind: 'uniform', name }),
    createTexture: () => ({ kind: 'texture', n: ++counters.texture }),
    createFramebuffer: () => ({ kind: 'framebuffer', n: ++counters.framebuffer }),
    checkFramebufferStatus: () => options.framebufferStatus ?? constant('FRAMEBUFFER_COMPLETE'),
    getError: () => options.error ?? constant('NO_ERROR'),
    readPixels: (
      _x: number,
      _y: number,
      width: number,
      height: number,
      _format: number,
      _type: number,
      destination: ArrayBufferView
    ) => options.fill?.(width, height, destination),
  };

  const gl = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (/^[A-Z][A-Z0-9_]*$/.test(property)) return constant(property);
        return (...args: unknown[]) => {
          // A drawing loop that does not advance would otherwise record calls until memory runs out.
          if (calls.length > 200_000) throw new Error('runaway GL call loop');
          calls.push({ name: property, args });
          return (behaviour[property] as ((...rest: unknown[]) => unknown) | undefined)?.(...args);
        };
      },
    }
  ) as unknown as WebGL2RenderingContext;

  const named = (name: string) => calls.filter((call) => call.name === name);
  return { gl, calls, named, c: (name: string) => constant(name) };
}

describe('WebGL2GaussianPrototype against a fake context', () => {
  const canvases: Array<[number, number]> = [];
  const contextRequests: unknown[][] = [];
  let fake = createFakeGl();

  /** Installs `OffscreenCanvas` returning the given fake context (or `null`). */
  function install(options: FakeGlOptions | null = {}) {
    fake = createFakeGl(options ?? {});
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          canvases.push([width, height]);
        }
        getContext(...args: unknown[]) {
          contextRequests.push(args);
          return options === null ? null : fake.gl;
        }
      }
    );
    return fake;
  }

  /** Source bytes for a `width` x `height` image. */
  const pixelsFor = (width: number, height: number) => new Uint8ClampedArray(width * height * 4).fill(9);

  beforeEach(() => {
    canvases.length = 0;
    contextRequests.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('construction', () => {
    it('asks a 1x1 OffscreenCanvas for a webgl2 context with no antialiasing, depth, stencil or premultiplication', () => {
      install();
      new WebGL2GaussianPrototype();
      expect(canvases).toEqual([[1, 1]]);
      expect(contextRequests).toEqual([
        [
          'webgl2',
          {
            alpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            premultipliedAlpha: false,
            preserveDrawingBuffer: false,
          },
        ],
      ]);
      expect(fake.named('createVertexArray')).toHaveLength(1);
    });

    it('throws when WebGL2 is not available', () => {
      install(null);
      expect(() => new WebGL2GaussianPrototype()).toThrow('WebGL2 is not available');
    });

    it('throws when no vertex array can be created', () => {
      install({ vertexArray: null });
      expect(() => new WebGL2GaussianPrototype()).toThrow('Could not create a vertex array');
    });
  });

  describe('run', () => {
    it('refuses an image wider or taller than MAX_TEXTURE_SIZE before creating any GPU object', () => {
      install({ maxTextureSize: 4096 });
      const prototype = new WebGL2GaussianPrototype();
      expect(() => prototype.run(pixelsFor(1, 1), 4097, 1, 2)).toThrow('4097x1 exceeds MAX_TEXTURE_SIZE 4096');
      expect(() => prototype.run(pixelsFor(1, 1), 1, 4097, 2)).toThrow('1x4097 exceeds MAX_TEXTURE_SIZE 4096');
      expect(fake.named('createShader')).toHaveLength(0);
      expect(fake.named('createTexture')).toHaveLength(0);
    });

    it('accepts an image exactly MAX_TEXTURE_SIZE wide', () => {
      install({ maxTextureSize: 64 });
      expect(() => new WebGL2GaussianPrototype().run(pixelsFor(64, 1), 64, 1, 1)).not.toThrow();
    });

    it('rejects an out-of-range radius from the weights, before compiling anything', () => {
      install();
      const prototype = new WebGL2GaussianPrototype();
      expect(() => prototype.run(pixelsFor(2, 2), 2, 2, 65)).toThrow(RangeError);
      expect(fake.named('createShader')).toHaveLength(0);
    });

    it('sets the upload state so integer texels are not flipped, premultiplied or row-padded', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      const pixelStore = fake.named('pixelStorei').map((call) => call.args);
      expect(pixelStore).toEqual([
        [fake.c('UNPACK_ALIGNMENT'), 1],
        [fake.c('PACK_ALIGNMENT'), 1],
        [fake.c('UNPACK_FLIP_Y_WEBGL'), false],
        [fake.c('UNPACK_PREMULTIPLY_ALPHA_WEBGL'), false],
      ]);
    });

    it('uploads the source bytes, the reference weights, and two empty targets, in the unorm formats by default', () => {
      install();
      const pixels = pixelsFor(3, 2);
      new WebGL2GaussianPrototype().run(pixels, 3, 2, 2);
      const uploads = fake.named('texImage2D').map((call) => call.args);
      expect(uploads).toHaveLength(4);

      const [source, weights, pass1, result] = uploads as [unknown[], unknown[], unknown[], unknown[]];
      const target = fake.c('TEXTURE_2D');
      // texImage2D(target, level, internalFormat, width, height, border, format, type, data)
      expect(source.slice(0, 8)).toEqual([
        target,
        0,
        fake.c('RGBA8UI'),
        3,
        2,
        0,
        fake.c('RGBA_INTEGER'),
        fake.c('UNSIGNED_BYTE'),
      ]);
      const sourceBytes = source[8] as Uint8Array;
      expect(sourceBytes).toBeInstanceOf(Uint8Array);
      // A view over the caller's buffer, not a copy.
      expect(sourceBytes.buffer).toBe(pixels.buffer);
      expect(sourceBytes.byteLength).toBe(3 * 2 * 4);

      // Radius 2: kernel half-width 6, so 13 weights, uploaded as one row of an R32I texture.
      expect(weights.slice(0, 8)).toEqual([target, 0, fake.c('R32I'), 13, 1, 0, fake.c('RED_INTEGER'), fake.c('INT')]);
      expect(weights[8]).toBeInstanceOf(Int32Array);
      expect(Array.from(weights[8] as Int32Array)).toEqual(Array.from(gaussianWeights(2)));

      expect(pass1).toEqual([
        target,
        0,
        fake.c('RGBA16UI'),
        3,
        2,
        0,
        fake.c('RGBA_INTEGER'),
        fake.c('UNSIGNED_SHORT'),
        null,
      ]);
      expect(result).toEqual([target, 0, fake.c('RGBA8'), 3, 2, 0, fake.c('RGBA'), fake.c('UNSIGNED_BYTE'), null]);
    });

    it('stores the result as RGBA8UI when the readback is "uint"', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1, 'uint');
      const result = fake.named('texImage2D')[3]!.args;
      expect(result).toEqual([
        fake.c('TEXTURE_2D'),
        0,
        fake.c('RGBA8UI'),
        2,
        2,
        0,
        fake.c('RGBA_INTEGER'),
        fake.c('UNSIGNED_BYTE'),
        null,
      ]);
    });

    it('samples every texture with NEAREST filtering and CLAMP_TO_EDGE, which integer textures require', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      const params = fake.named('texParameteri').map((call) => call.args);
      expect(params).toHaveLength(16);
      const one = [
        [fake.c('TEXTURE_2D'), fake.c('TEXTURE_MIN_FILTER'), fake.c('NEAREST')],
        [fake.c('TEXTURE_2D'), fake.c('TEXTURE_MAG_FILTER'), fake.c('NEAREST')],
        [fake.c('TEXTURE_2D'), fake.c('TEXTURE_WRAP_S'), fake.c('CLAMP_TO_EDGE')],
        [fake.c('TEXTURE_2D'), fake.c('TEXTURE_WRAP_T'), fake.c('CLAMP_TO_EDGE')],
      ];
      expect(params).toEqual([...one, ...one, ...one, ...one]);
    });

    it('compiles one horizontal program and one vertical program per readback mode, and reuses them', () => {
      install();
      const prototype = new WebGL2GaussianPrototype();
      prototype.run(pixelsFor(2, 2), 2, 2, 1);
      expect(fake.named('createProgram')).toHaveLength(2);
      expect(fake.named('linkProgram')).toHaveLength(2);
      // Each program is a vertex shader plus a fragment shader.
      expect(fake.named('createShader').map((call) => call.args[0])).toEqual([
        fake.c('VERTEX_SHADER'),
        fake.c('FRAGMENT_SHADER'),
        fake.c('VERTEX_SHADER'),
        fake.c('FRAGMENT_SHADER'),
      ]);

      prototype.run(pixelsFor(2, 2), 2, 2, 3);
      expect(fake.named('createProgram')).toHaveLength(2);

      prototype.run(pixelsFor(2, 2), 2, 2, 1, 'uint');
      // The horizontal program is shared; only the vertical one is new.
      expect(fake.named('createProgram')).toHaveLength(3);
    });

    it('compiles the horizontal shader and the readback-specific vertical shader', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      const sources = fake.named('shaderSource').map((call) => call.args[1] as string);
      expect(sources).toHaveLength(4);
      for (const source of sources) expect(source.startsWith('#version 300 es')).toBe(true);
      expect(sources[1]).toContain('out uvec4 outValue;');
      expect(sources[1]).toContain('(sumA + 32) >> 6');
      expect(sources[3]).toContain('out vec4 outColor;');
      expect(sources[3]).toContain('/ 255.0;');

      fake.calls.length = 0;
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1, 'uint');
      const uintSources = fake.named('shaderSource').map((call) => call.args[1] as string);
      expect(uintSources[3]).toContain('out uvec4 outColor;');
      expect(uintSources[3]).not.toContain('/ 255.0;');
    });

    it('binds the textures to the units each pass reads, with the kernel half-width as u_half', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 2);
      const uniforms = fake.named('uniform1i').map((call) => [(call.args[0] as { name: string }).name, call.args[1]]);
      // Radius 2 has half-width ceil(3 * 2) = 6.
      expect(uniforms).toEqual([
        ['u_source', 0],
        ['u_weights', 1],
        ['u_half', 6],
        ['u_pass1', 0],
        ['u_weights', 1],
        ['u_source', 2],
        ['u_half', 6],
      ]);
      const unitsAndTextures = fake.calls
        .filter((call) => call.name === 'activeTexture' || call.name === 'bindTexture')
        .map((call) => (call.name === 'activeTexture' ? call.args[0] : (call.args[1] as { n: number }).n));
      // Textures are numbered by creation: 1 source, 2 weights, 3 pass 1, 4 result. The first four
      // bindTexture calls are the uploads (each creation binds its own texture).
      const draw = unitsAndTextures.slice(4);
      expect(draw).toEqual([
        fake.c('TEXTURE0'),
        1,
        fake.c('TEXTURE1'),
        2,
        fake.c('TEXTURE0'),
        3,
        fake.c('TEXTURE1'),
        2,
        fake.c('TEXTURE2'),
        1,
      ]);
    });

    it('looks each uniform up once per program, not once per run', () => {
      install();
      const prototype = new WebGL2GaussianPrototype();
      prototype.run(pixelsFor(2, 2), 2, 2, 1);
      const lookups = fake.named('getUniformLocation').length;
      expect(lookups).toBe(7);
      prototype.run(pixelsFor(2, 2), 2, 2, 1);
      expect(fake.named('getUniformLocation')).toHaveLength(lookups);
    });

    it('draws each pass in horizontal bands of at most 2^20 pixels, flushing between them', () => {
      install({ maxTextureSize: 4096 });
      // 1024 pixels per row gives 1024 rows per band; 2500 rows are three bands: 1024, 1024, 452.
      new WebGL2GaussianPrototype().run(pixelsFor(1024, 2500), 1024, 2500, 1);
      const scissors = fake.named('scissor').map((call) => call.args);
      const bands = [
        [0, 0, 1024, 1024],
        [0, 1024, 1024, 1024],
        [0, 2048, 1024, 452],
      ];
      expect(scissors).toEqual([...bands, ...bands]);
      expect(fake.named('drawArrays').map((call) => call.args)).toEqual(new Array(6).fill([fake.c('TRIANGLES'), 0, 3]));
      expect(fake.named('flush')).toHaveLength(6);
      // The scissor test is on only while a pass draws.
      expect(fake.named('enable').map((call) => call.args[0])).toEqual([
        fake.c('SCISSOR_TEST'),
        fake.c('SCISSOR_TEST'),
      ]);
      expect(fake.named('disable').filter((call) => call.args[0] === fake.c('SCISSOR_TEST'))).toHaveLength(2);
    });

    it('draws a row at a time when one row is wider than a band', () => {
      install({ maxTextureSize: 4_000_000 });
      // 2 000 000 pixels per row exceed the 2^20-pixel band, so a band is one row, never zero rows.
      new WebGL2GaussianPrototype().run(new Uint8ClampedArray(16), 2_000_000, 2, 1);
      const scissors = fake.named('scissor').map((call) => call.args);
      expect(scissors).toEqual([
        [0, 0, 2_000_000, 1],
        [0, 1, 2_000_000, 1],
        [0, 0, 2_000_000, 1],
        [0, 1, 2_000_000, 1],
      ]);
    });

    it('sets the viewport to the image and draws a full-screen triangle with blending and depth off', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(5, 3), 5, 3, 1);
      expect(fake.named('viewport').map((call) => call.args)).toEqual([[0, 0, 5, 3]]);
      const disabled = fake.named('disable').map((call) => call.args[0]);
      expect(disabled).toContain(fake.c('BLEND'));
      expect(disabled).toContain(fake.c('DEPTH_TEST'));
      // A single band covers a 5x3 image.
      expect(fake.named('scissor').map((call) => call.args)).toEqual([
        [0, 0, 5, 3],
        [0, 0, 5, 3],
      ]);
    });

    it('reads the unorm result straight into a Uint8ClampedArray of width * height * 4', () => {
      install({
        fill: (width, height, destination) => {
          if (width * height > 1) (destination as Uint8ClampedArray).set([1, 2, 3, 4, 5, 6, 7, 8]);
        },
      });
      const { output } = new WebGL2GaussianPrototype().run(pixelsFor(2, 1), 2, 1, 1);
      expect(output).toBeInstanceOf(Uint8ClampedArray);
      expect(Array.from(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      const reads = fake.named('readPixels').map((call) => call.args.slice(0, 6));
      // Two fences (1x1) and the real read (2x1).
      expect(reads).toEqual([
        [0, 0, 1, 1, fake.c('RGBA_INTEGER'), fake.c('UNSIGNED_INT')],
        [0, 0, 1, 1, fake.c('RGBA'), fake.c('UNSIGNED_BYTE')],
        [0, 0, 2, 1, fake.c('RGBA'), fake.c('UNSIGNED_BYTE')],
      ]);
    });

    it('narrows a "uint" readback from 32-bit values to bytes, clamping rather than wrapping', () => {
      install({
        fill: (width, height, destination) => {
          if (width * height > 1) (destination as Uint32Array).set([0, 1, 255, 256, 300, 7, 8, 9]);
        },
      });
      const { output } = new WebGL2GaussianPrototype().run(pixelsFor(2, 1), 2, 1, 1, 'uint');
      expect(output).toBeInstanceOf(Uint8ClampedArray);
      expect(Array.from(output)).toEqual([0, 1, 255, 255, 255, 7, 8, 9]);
      const reads = fake.named('readPixels').map((call) => call.args);
      expect(reads.map((args) => args.slice(0, 6))).toEqual([
        [0, 0, 1, 1, fake.c('RGBA_INTEGER'), fake.c('UNSIGNED_INT')],
        [0, 0, 1, 1, fake.c('RGBA_INTEGER'), fake.c('UNSIGNED_INT')],
        [0, 0, 2, 1, fake.c('RGBA_INTEGER'), fake.c('UNSIGNED_INT')],
      ]);
      expect(reads[2]![6]).toBeInstanceOf(Uint32Array);
      expect((reads[2]![6] as Uint32Array).length).toBe(8);
    });

    it('reports the upload, compute and readback stages from the clock', () => {
      install();
      // run() reads the clock four times: start, after upload, after compute, after readback.
      const now = vi.spyOn(performance, 'now');
      now.mockReturnValueOnce(100).mockReturnValueOnce(104).mockReturnValueOnce(120).mockReturnValueOnce(123);
      const { timings } = new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      expect(timings).toEqual({ uploadMs: 4, computeMs: 16, readbackMs: 3, totalMs: 23 });
    });

    it('fences the upload with a 1-pixel read of the empty pass-1 target before any draw', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      const order = fake.calls.map((call) => call.name);
      const firstRead = order.indexOf('readPixels');
      expect(firstRead).toBeGreaterThan(order.lastIndexOf('texImage2D'));
      expect(firstRead).toBeLessThan(order.indexOf('drawArrays'));
    });

    it('releases every framebuffer, texture and binding after a successful run', () => {
      install();
      new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1);
      expect(fake.named('deleteTexture').map((call) => (call.args[0] as { n: number }).n)).toEqual([1, 2, 3, 4]);
      expect(fake.named('deleteFramebuffer').map((call) => (call.args[0] as { n: number }).n)).toEqual([1, 2]);
      const last = fake.calls.filter((call) => call.name === 'bindFramebuffer').at(-1)!;
      expect(last.args).toEqual([fake.c('FRAMEBUFFER'), null]);
      expect(fake.named('bindVertexArray').at(-1)!.args).toEqual([null]);
    });

    it('throws a WebGL error code after the readback and still releases everything', () => {
      install({ error: 0x502 });
      const prototype = new WebGL2GaussianPrototype();
      expect(() => prototype.run(pixelsFor(2, 2), 2, 2, 1)).toThrow('WebGL error 0x502');
      expect(fake.named('deleteTexture')).toHaveLength(4);
      expect(fake.named('deleteFramebuffer')).toHaveLength(2);
    });

    it('throws when a framebuffer is incomplete, and still deletes the textures made so far', () => {
      install({ framebufferStatus: 0x8cd6 });
      expect(() => new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1)).toThrow(
        'Framebuffer incomplete (0x8cd6)'
      );
      expect(fake.named('deleteTexture')).toHaveLength(4);
      expect(fake.named('bindVertexArray').at(-1)!.args).toEqual([null]);
    });

    it('names the program and the compiler log when a shader does not compile', () => {
      install({ compileOk: false, shaderLog: 'ERROR: 0:7: syntax error' });
      expect(() => new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1)).toThrow(
        'horizontal did not compile: ERROR: 0:7: syntax error'
      );
      expect(fake.named('createTexture')).toHaveLength(0);
    });

    it('reports an empty compiler log as nothing after the colon', () => {
      install({ compileOk: false, shaderLog: null });
      expect(() => new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1)).toThrow(
        /^horizontal did not compile: $/
      );
    });

    it('names the program and the linker log when a program does not link', () => {
      install({ linkOk: false, programLog: 'link failed' });
      expect(() => new WebGL2GaussianPrototype().run(pixelsFor(2, 2), 2, 2, 1)).toThrow(
        'horizontal did not link: link failed'
      );
    });

    it('does not cache a program that failed to compile, so the next run tries again', () => {
      install({ compileOk: false });
      const prototype = new WebGL2GaussianPrototype();
      expect(() => prototype.run(pixelsFor(2, 2), 2, 2, 1)).toThrow();
      expect(() => prototype.run(pixelsFor(2, 2), 2, 2, 1)).toThrow();
      expect(fake.named('createProgram')).toHaveLength(2);
    });
  });
});
