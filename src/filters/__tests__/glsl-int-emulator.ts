import { PACK_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';

/**
 * A software WebGL2 context for the integer filter shaders (PEWORK-1039, DF-3), for tests only.
 *
 * 1. `compileIntGlsl` translates an integer-only GLSL ES 3.00 fragment shader to JavaScript MECHANICALLY, line by
 *    line, so the text the GPU compiles is the text the tests run: types are dropped from declarations and
 *    signatures, `/` becomes truncating integer division (only `a / b` of two names is accepted), every scalar
 *    assignment is range-checked to be a 32-bit integer (a product inside a shift, `(a * b + c) >> s`, wraps as
 *    it does in GLSL: the arithmetic bounds are proven against BigInt in defringe-int.test.ts, not here), and the GLSL built-ins the shaders use (`texelFetch`,
 *    `textureSize`, `abs`, `min`, `max`, `clamp`, the int and vector constructors) are JavaScript functions with
 *    GLSL's semantics. A construct it does not know (a float type, a swizzle of more than one component, a second
 *    statement on a line) is a translation error, never a guess.
 * 2. `softwareGl` is a WebGL2 context (the calls `webgl2-filter-runner.ts` makes) whose draws run the translated
 *    shaders on the CPU, with the checks a real context makes or leaves undefined made fatal: a `texelFetch` outside
 *    its texture THROWS (GLSL leaves it undefined), a sampler whose kind (int, uint) differs from its texture's is a
 *    draw error, a texture bound for sampling while it is the draw's target is a feedback-loop draw error, an output
 *    whose kind differs from the attachment's is a draw error, a `texImage2D` with a format / type combination
 *    WebGL2 does not allow is INVALID_OPERATION. It counts live texture bytes (high-water mark) and logs every draw's
 *    output, so a test can compare each pass with the oracle's stage. The runner's pack pass (the only float shader)
 *    is executed as what it computes, a byte copy, which `webgl2-gaussian.test.ts` proves exact.
 */

export type Vec = Readonly<{
  kind: 'i' | 'u';
  x: number;
  y: number;
  z: number;
  w: number;
  r: number;
  g: number;
  b: number;
  a: number;
}>;
type Vec2 = Readonly<{ x: number; y: number }>;

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

const checkInt = (value: number): number => {
  if (!Number.isInteger(value) || value < INT_MIN || value > INT_MAX) {
    throw new RangeError(`not a 32-bit int: ${value}`);
  }
  return value;
};

const makeVec = (kind: 'i' | 'u', x: number, y: number, z: number, w: number): Vec => {
  for (const value of [x, y, z, w]) {
    if (kind === 'i') checkInt(value);
    else if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`not a uint: ${value}`);
  }
  return Object.freeze({ kind, x, y, z, w, r: x, g: y, b: z, a: w });
};

/** A texture as the emulator holds it: `channels` values per texel; `kind` is the sampler kind it needs. */
export type SoftTexture = {
  id: number;
  width: number;
  height: number;
  internalFormat: number;
  channels: number;
  kind: 'i' | 'u' | 'f';
  bytesPerTexel: number;
  data: Float64Array | null;
  deleted: boolean;
};

export type SamplerBinding = Readonly<{ name: string; kind: 'i' | 'u'; texture: SoftTexture }>;

export type CompiledIntShader = Readonly<{
  source: string;
  /** Uniform names and their GLSL types, in declaration order. */
  uniforms: readonly Readonly<{ name: string; type: string }>[];
  outKind: 'i' | 'u';
  /** The translated JavaScript, for failure messages. */
  code: string;
  /** Binds samplers and ints for one draw; returns the per-pixel function and every shader function by name. */
  instantiate: (env: { sampler: (name: string, kind: 'i' | 'u') => SoftTexture; int: (name: string) => number }) => {
    run: (x: number, y: number) => Vec;
    functions: Record<string, (...args: never[]) => unknown>;
  };
}>;

const SCALAR_OR_VECTOR = '(?:int|uint|bool|ivec2|ivec4|uvec4)';

/** Translates one integer GLSL fragment shader (see the module header). Throws on anything it does not know. */
export function compileIntGlsl(source: string): CompiledIntShader {
  const uniforms: { name: string; type: string }[] = [];
  const functionNames: string[] = [];
  let outName: string | null = null;
  let outKind: 'i' | 'u' | null = null;
  const lines: string[] = [];
  for (const raw of source.split('\n')) {
    let line = raw.replace(/\/\/.*$/, '').trimEnd();
    if (line.trim() === '' || /^\s*(#version|precision)\b/.test(line)) continue;
    let match: RegExpMatchArray | null;
    if ((match = /^uniform\s+(?:highp\s+)?(\w+)\s+(\w+);$/.exec(line))) {
      uniforms.push({ name: match[2]!, type: match[1]! });
      continue;
    }
    if ((match = /^out\s+(ivec4|uvec4)\s+(\w+);$/.exec(line))) {
      outName = match[2]!;
      outKind = match[1] === 'ivec4' ? 'i' : 'u';
      lines.push(`let ${outName};`);
      continue;
    }
    if (
      /\bfloat\b|\bvec[234]\b|\bmat[234]\b|(?<![\w.])\d+\.\d*|(?<![\w)\]])\.\d|\btexture\(|\bsampler2D\b/.test(line)
    ) {
      throw new SyntaxError(`a float construct: ${line.trim()}`);
    }
    if ((match = /^const\s+int\s+(\w+)\s*=\s*(-?\d+);$/.exec(line))) {
      lines.push(`const ${match[1]} = ${match[2]};`);
      continue;
    }
    if ((match = new RegExp(`^(?:void|${SCALAR_OR_VECTOR})\\s+(\\w+)\\((.*)\\)\\s*\\{$`).exec(line))) {
      const params = match[2]!
        .split(',')
        .map((param) => param.trim())
        .filter(Boolean)
        .map((param) => {
          const parts = new RegExp(`^${SCALAR_OR_VECTOR}\\s+(\\w+)$`).exec(param);
          if (!parts) throw new SyntaxError(`parameter "${param}"`);
          return parts[1];
        });
      functionNames.push(match[1]!);
      lines.push(`function ${match[1]}(${params.join(', ')}) {`);
      continue;
    }
    line = line.replace(/ivec2\(gl_FragCoord\.xy\)/g, '__pixel');
    if (/\bgl_/.test(line)) throw new SyntaxError(`a built-in other than gl_FragCoord.xy: ${line.trim()}`);
    line = line.replace(new RegExp(`\\bfor \\(int `, 'g'), 'for (let ');
    // Integer division: `a / b` of two names only, truncating as GLSL does for the operands udiv admits.
    line = line.replace(/\b(\w+) \/ (\w+)\b/g, '__idiv($1, $2)');
    if (line.includes('/')) throw new SyntaxError(`a division the translator does not accept: ${line.trim()}`);
    const indent = /^\s*/.exec(line)![0];
    const body = line.trim();
    if ((match = new RegExp(`^${SCALAR_OR_VECTOR}\\s+(\\w+)\\s*=\\s*(.+);$`).exec(body))) {
      line = `${indent}let ${match[1]} = __chk(${match[2]});`;
    } else if ((match = /^(\w+)\s*(\+|-)?=\s*(.+);$/.exec(body)) && !body.startsWith('return')) {
      line = match[2]
        ? `${indent}${match[1]} = __chk(${match[1]} ${match[2]} (${match[3]}));`
        : `${indent}${match[1]} = __chk(${match[3]});`;
    } else if (new RegExp(`^${SCALAR_OR_VECTOR}\\s`).test(body)) {
      throw new SyntaxError(`a declaration without initialiser: ${body}`);
    }
    if ((body.match(/;/g)?.length ?? 0) > 1 && !body.startsWith('for ')) {
      throw new SyntaxError(`more than one statement on a line: ${body}`);
    }
    line = line.replace(/\bint\(/g, '__int(').replace(/\buint\(/g, '__uint(');
    lines.push(line);
  }
  if (outName === null || outKind === null) throw new SyntaxError('no out variable');
  const uniformLines = uniforms.map(({ name, type }) => {
    if (type === 'isampler2D') return `const ${name} = __env.sampler('${name}', 'i');`;
    if (type === 'usampler2D') return `const ${name} = __env.sampler('${name}', 'u');`;
    if (type === 'int') return `const ${name} = __env.int('${name}');`;
    throw new SyntaxError(`uniform type ${type}`);
  });
  const code = [
    'let __pixel;',
    ...uniformLines,
    ...lines,
    `return { run: (x, y) => { __pixel = __ivec2(x, y); ${outName} = undefined; main(); return ${outName}; },`,
    `  functions: { ${functionNames.join(', ')} } };`,
  ].join('\n');
  const builtins = {
    __chk: (value: unknown) => (typeof value === 'number' ? checkInt(value) : value),
    __idiv: (n: number, d: number) => {
      if (d === 0) throw new RangeError('integer division by zero');
      return checkInt(Math.trunc(n / d));
    },
    __int: (value: number) => checkInt(value),
    __uint: (value: number) => {
      if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`uint(${value})`);
      return value;
    },
    __ivec2: (x: number, y: number): Vec2 => Object.freeze({ x: checkInt(x), y: checkInt(y) }),
    ivec2: (x: number, y: number): Vec2 => Object.freeze({ x: checkInt(x), y: checkInt(y) }),
    ivec4: (x: number, y: number, z: number, w: number) => makeVec('i', x, y, z, w),
    uvec4: (x: number, y: number, z: number, w: number) => makeVec('u', x, y, z, w),
    abs: (v: number) => checkInt(Math.abs(v)),
    min: (a: number, b: number) => Math.min(a, b),
    max: (a: number, b: number) => Math.max(a, b),
    clamp: (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi),
    textureSize: (texture: SoftTexture, lod: number): Vec2 => {
      if (lod !== 0) throw new RangeError('lod');
      return Object.freeze({ x: texture.width, y: texture.height });
    },
    texelFetch: (texture: SoftTexture, at: Vec2, lod: number): Vec => {
      if (lod !== 0) throw new RangeError('lod');
      if (!Number.isInteger(at.x) || !Number.isInteger(at.y)) throw new RangeError('texelFetch coordinate');
      if (at.x < 0 || at.y < 0 || at.x >= texture.width || at.y >= texture.height) {
        throw new RangeError(
          `texelFetch outside a ${texture.width}x${texture.height} texture at (${at.x}, ${at.y}): undefined in GLSL`
        );
      }
      const data = texture.data!;
      const o = (at.y * texture.width + at.x) * texture.channels;
      const c = (i: number, missing: number) => (i < texture.channels ? data[o + i]! : missing);
      return makeVec(texture.kind as 'i' | 'u', c(0, 0), c(1, 0), c(2, 0), c(3, 1));
    },
  };
  const names = Object.keys(builtins);
  const factory = new Function('__env', ...names, code) as (
    env: unknown,
    ...rest: unknown[]
  ) => ReturnType<CompiledIntShader['instantiate']>;
  return Object.freeze({
    source,
    uniforms: Object.freeze(uniforms.map((uniform) => Object.freeze(uniform))),
    outKind,
    code,
    instantiate: (env) => factory(env, ...names.map((name) => builtins[name as keyof typeof builtins])),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The software context.
// ---------------------------------------------------------------------------------------------------------------

export const SOFT_GL = {
  NO_ERROR: 0,
  INVALID_ENUM: 0x0500,
  INVALID_VALUE: 0x0501,
  INVALID_OPERATION: 0x0502,
  OUT_OF_MEMORY: 0x0505,
  CONTEXT_LOST_WEBGL: 0x9242,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  FRAMEBUFFER: 0x8d40,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  MAX_TEXTURE_SIZE: 0x0d33,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  TRIANGLES: 0x0004,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  SCISSOR_TEST: 0x0c11,
  UNPACK_ALIGNMENT: 0x0cf5,
  PACK_ALIGNMENT: 0x0d05,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  RGBA: 0x1908,
  RGBA_INTEGER: 0x8d99,
  RG_INTEGER: 0x8228,
  RED_INTEGER: 0x8d94,
  UNSIGNED_BYTE: 0x1401,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_INT: 0x1405,
  INT: 0x1404,
  RGBA8: 0x8058,
  RGBA8UI: 0x8d7c,
  RGBA16UI: 0x8d76,
  R8UI: 0x8232,
  R32UI: 0x8236,
  R32I: 0x8235,
  RG32I: 0x823b,
  RGBA32I: 0x8d82,
} as const;

type FormatInfo = Readonly<{
  format: number;
  type: number;
  channels: number;
  kind: 'i' | 'u' | 'f';
  bytes: number;
  min: number;
  max: number;
}>;

/** WebGL2's sized formats the runner uses, with the one format / type pair each accepts here (ES 3.0 table 3.2). */
const FORMATS: Readonly<Record<number, FormatInfo>> = {
  [SOFT_GL.RGBA8UI]: {
    format: SOFT_GL.RGBA_INTEGER,
    type: SOFT_GL.UNSIGNED_BYTE,
    channels: 4,
    kind: 'u',
    bytes: 4,
    min: 0,
    max: 255,
  },
  [SOFT_GL.RGBA16UI]: {
    format: SOFT_GL.RGBA_INTEGER,
    type: SOFT_GL.UNSIGNED_SHORT,
    channels: 4,
    kind: 'u',
    bytes: 8,
    min: 0,
    max: 65535,
  },
  [SOFT_GL.RGBA8]: {
    format: SOFT_GL.RGBA,
    type: SOFT_GL.UNSIGNED_BYTE,
    channels: 4,
    kind: 'f',
    bytes: 4,
    min: 0,
    max: 255,
  },
  [SOFT_GL.R8UI]: {
    format: SOFT_GL.RED_INTEGER,
    type: SOFT_GL.UNSIGNED_BYTE,
    channels: 1,
    kind: 'u',
    bytes: 1,
    min: 0,
    max: 255,
  },
  [SOFT_GL.R32UI]: {
    format: SOFT_GL.RED_INTEGER,
    type: SOFT_GL.UNSIGNED_INT,
    channels: 1,
    kind: 'u',
    bytes: 4,
    min: 0,
    max: 0xffffffff,
  },
  [SOFT_GL.R32I]: {
    format: SOFT_GL.RED_INTEGER,
    type: SOFT_GL.INT,
    channels: 1,
    kind: 'i',
    bytes: 4,
    min: INT_MIN,
    max: INT_MAX,
  },
  [SOFT_GL.RG32I]: {
    format: SOFT_GL.RG_INTEGER,
    type: SOFT_GL.INT,
    channels: 2,
    kind: 'i',
    bytes: 8,
    min: INT_MIN,
    max: INT_MAX,
  },
  [SOFT_GL.RGBA32I]: {
    format: SOFT_GL.RGBA_INTEGER,
    type: SOFT_GL.INT,
    channels: 4,
    kind: 'i',
    bytes: 16,
    min: INT_MIN,
    max: INT_MAX,
  },
};

export type DrawRecord = Readonly<{
  source: string;
  width: number;
  height: number;
  channels: number;
  /** The target's values after the draw, `channels` per texel. */
  output: Float64Array;
  uniforms: Readonly<Record<string, number>>;
}>;

export type SoftGlOptions = {
  maxTextureSize: number;
  /** Called before draw number `n` (0-based) runs; e.g. to lose the context. */
  beforeDraw: ((n: number, gl: SoftGl) => void) | null;
  /** Framebuffer status for a target of this internal format (default: complete). */
  framebufferStatus: (internalFormat: number) => number;
  /** Keep a copy of every draw's output in `draws`. */
  record: boolean;
};

type Program = {
  id: number;
  shaders: { type: number; source: string }[];
  compiled: CompiledIntShader | 'pack' | null;
  ints: Map<string, number>;
  deleted: boolean;
};

export function softwareGl(overrides: Partial<SoftGlOptions> = {}) {
  const options: SoftGlOptions = {
    maxTextureSize: 16384,
    beforeDraw: null,
    framebufferStatus: () => SOFT_GL.FRAMEBUFFER_COMPLETE,
    record: false,
    ...overrides,
  };
  let lost = false;
  let nextId = 0;
  const errors: number[] = [];
  const textures: SoftTexture[] = [];
  const programs: Program[] = [];
  const framebuffers: { id: number; texture: SoftTexture | null; deleted: boolean }[] = [];
  const units = new Map<number, SoftTexture | null>();
  let activeUnit = 0;
  let boundTexture: SoftTexture | null = null;
  let boundFramebuffer: (typeof framebuffers)[number] | null = null;
  let current: Program | null = null;
  let viewport = [0, 0, 0, 0];
  let liveBytes = 0;
  let highWater = 0;
  let drawCount = 0;
  const draws: DrawRecord[] = [];
  const counts = { createProgram: 0, compileShader: 0, drawArrays: 0, createTexture: 0, deleteTexture: 0 };
  const compileCache = new Map<string, CompiledIntShader | 'pack' | Error>();

  const flag = (error: number) => {
    if (!errors.includes(error)) errors.push(error);
  };

  const compile = (source: string): CompiledIntShader | 'pack' | Error => {
    if (source === PACK_FRAGMENT_SHADER) return 'pack';
    let cached = compileCache.get(source);
    if (!cached) {
      try {
        cached = compileIntGlsl(source);
      } catch (error) {
        cached = error as Error;
      }
      compileCache.set(source, cached);
    }
    return cached;
  };

  const gl = {
    ...SOFT_GL,
    options,
    counts,
    draws,
    textures,
    isContextLost: () => lost,
    lose: () => {
      lost = true;
    },
    liveBytes: () => liveBytes,
    highWater: () => highWater,
    resetHighWater: () => {
      highWater = liveBytes;
    },
    getParameter: (name: number) => (lost ? null : name === SOFT_GL.MAX_TEXTURE_SIZE ? options.maxTextureSize : 0),
    getError: () => (lost ? SOFT_GL.NO_ERROR : (errors.shift() ?? SOFT_GL.NO_ERROR)),
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context'
        ? {
            loseContext: () => {
              lost = true;
            },
          }
        : null,
    createVertexArray: () => (lost ? null : { vao: ++nextId }),
    bindVertexArray: () => {},
    pixelStorei: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      viewport = [x, y, w, h];
    },
    disable: () => {},
    createShader: (type: number) => (lost ? null : { type, source: '', id: ++nextId }),
    shaderSource: (shader: { source: string }, source: string) => {
      shader.source = source;
    },
    compileShader: () => {
      counts.compileShader += 1;
    },
    getShaderParameter: (shader: { type: number; source: string }) =>
      shader.type === SOFT_GL.VERTEX_SHADER ? true : !(compile(shader.source) instanceof Error),
    getShaderInfoLog: (shader: { source: string }) => {
      const result = compile(shader.source);
      return result instanceof Error ? result.message : '';
    },
    deleteShader: () => {},
    createProgram: () => {
      if (lost) return null;
      counts.createProgram += 1;
      const program: Program = { id: ++nextId, shaders: [], compiled: null, ints: new Map(), deleted: false };
      programs.push(program);
      return program;
    },
    attachShader: (program: Program, shader: { type: number; source: string }) => {
      program.shaders.push({ type: shader.type, source: shader.source });
    },
    linkProgram: (program: Program) => {
      const fragment = program.shaders.find((shader) => shader.type === SOFT_GL.FRAGMENT_SHADER);
      const result = fragment ? compile(fragment.source) : null;
      program.compiled = result instanceof Error ? null : result;
    },
    getProgramParameter: (program: Program) => program.compiled !== null,
    getProgramInfoLog: () => 'link failed',
    deleteProgram: (program: Program) => {
      program.deleted = true;
    },
    useProgram: (program: Program | null) => {
      current = program;
    },
    getUniformLocation: (program: Program, name: string) => {
      if (lost || program.compiled === null) return null;
      if (program.compiled === 'pack') return name === 'u_source' ? { program, name } : null;
      return program.compiled.uniforms.some((uniform) => uniform.name === name) ? { program, name } : null;
    },
    uniform1i: (location: { program: Program; name: string } | null, value: number) => {
      if (lost || location === null) return; // WebGL ignores a null location.
      if (location.program !== current) {
        flag(SOFT_GL.INVALID_OPERATION);
        return;
      }
      location.program.ints.set(location.name, value);
    },
    createTexture: () => {
      if (lost) return null;
      counts.createTexture += 1;
      const texture: SoftTexture = {
        id: ++nextId,
        width: 0,
        height: 0,
        internalFormat: 0,
        channels: 0,
        kind: 'u',
        bytesPerTexel: 0,
        data: null,
        deleted: false,
      };
      textures.push(texture);
      return texture;
    },
    activeTexture: (unit: number) => {
      activeUnit = unit - SOFT_GL.TEXTURE0;
    },
    bindTexture: (_target: number, texture: SoftTexture | null) => {
      boundTexture = texture;
      units.set(activeUnit, texture);
    },
    texParameteri: () => {},
    texImage2D: (
      _target: number,
      _level: number,
      internalFormat: number,
      width: number,
      height: number,
      _border: number,
      format: number,
      type: number,
      pixels: ArrayBufferView | null
    ) => {
      if (lost) return;
      const info = FORMATS[internalFormat];
      if (!info || info.format !== format || info.type !== type || !boundTexture) {
        flag(SOFT_GL.INVALID_OPERATION);
        return;
      }
      if (width > options.maxTextureSize || height > options.maxTextureSize) {
        flag(SOFT_GL.INVALID_VALUE);
        return;
      }
      const count = width * height * info.channels;
      const data = new Float64Array(count);
      if (pixels) {
        const expected =
          info.type === SOFT_GL.INT
            ? Int32Array
            : info.type === SOFT_GL.UNSIGNED_INT
              ? Uint32Array
              : info.type === SOFT_GL.UNSIGNED_SHORT
                ? Uint16Array
                : Uint8Array;
        if (!(pixels instanceof expected) || pixels.length < count) {
          flag(SOFT_GL.INVALID_OPERATION);
          return;
        }
        for (let i = 0; i < count; i++) data[i] = (pixels as unknown as ArrayLike<number>)[i]!;
      }
      const texture = boundTexture;
      liveBytes -= texture.data ? texture.width * texture.height * texture.bytesPerTexel : 0;
      Object.assign(texture, {
        width,
        height,
        internalFormat,
        channels: info.channels,
        kind: info.kind,
        bytesPerTexel: info.bytes,
        data,
      });
      liveBytes += width * height * info.bytes;
      highWater = Math.max(highWater, liveBytes);
    },
    deleteTexture: (texture: SoftTexture | null) => {
      if (!texture || texture.deleted) return;
      counts.deleteTexture += 1;
      texture.deleted = true;
      if (texture.data) liveBytes -= texture.width * texture.height * texture.bytesPerTexel;
      texture.data = null;
    },
    createFramebuffer: () => {
      if (lost) return null;
      const framebuffer = { id: ++nextId, texture: null as SoftTexture | null, deleted: false };
      framebuffers.push(framebuffer);
      return framebuffer;
    },
    bindFramebuffer: (_target: number, framebuffer: (typeof framebuffers)[number] | null) => {
      boundFramebuffer = framebuffer;
    },
    framebufferTexture2D: (_t: number, _a: number, _tt: number, texture: SoftTexture) => {
      if (boundFramebuffer) boundFramebuffer.texture = texture;
    },
    checkFramebufferStatus: () => {
      if (lost) return 0;
      const texture = boundFramebuffer?.texture;
      if (!texture?.data) return SOFT_GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
      return options.framebufferStatus(texture.internalFormat);
    },
    deleteFramebuffer: (framebuffer: (typeof framebuffers)[number] | null) => {
      if (framebuffer) framebuffer.deleted = true;
    },
    drawArrays: () => {
      options.beforeDraw?.(drawCount, gl as unknown as SoftGl);
      drawCount += 1;
      counts.drawArrays += 1;
      if (lost) return;
      const program = current;
      const target = boundFramebuffer?.texture;
      if (!program?.compiled || !target?.data) {
        flag(SOFT_GL.INVALID_OPERATION);
        return;
      }
      if (viewport[0] !== 0 || viewport[1] !== 0 || viewport[2] !== target.width || viewport[3] !== target.height) {
        throw new Error('the viewport is not the target');
      }
      const info = FORMATS[target.internalFormat]!;
      const output = new Float64Array(target.data.length);
      const bound: Record<string, SoftTexture> = {};
      const sampler = (name: string, kind: 'i' | 'u') => {
        const unit = program.ints.get(name) ?? 0;
        const texture = units.get(unit);
        if (!texture?.data || texture.deleted) throw new Error(`${name}: no texture on unit ${unit}`);
        if (texture.kind !== kind) throw new Error(`${name}: a ${kind}sampler2D on a ${texture.kind} texture`);
        if (texture === target) throw new Error(`${name}: feedback loop (the draw's own target is bound)`);
        bound[name] = texture;
        return texture;
      };
      if (program.compiled === 'pack') {
        const source = sampler('u_source', 'u');
        if (info.kind !== 'f') throw new Error('pack into a non-normalised target');
        output.set(source.data!);
      } else {
        const compiled = program.compiled;
        const shader = compiled.instantiate({ sampler, int: (name) => program.ints.get(name) ?? 0 });
        if ((info.kind === 'f' ? 'u' : info.kind) !== compiled.outKind || info.kind === 'f') {
          throw new Error(`an ${compiled.outKind}vec4 output into a ${info.kind} target`);
        }
        for (let y = 0; y < target.height; y++) {
          for (let x = 0; x < target.width; x++) {
            const value = shader.run(x, y);
            if (!value || value.kind !== compiled.outKind) throw new Error(`no output at (${x}, ${y})`);
            const o = (y * target.width + x) * info.channels;
            const components = [value.x, value.y, value.z, value.w];
            for (let c = 0; c < info.channels; c++) {
              const v = components[c]!;
              if (v < info.min || v > info.max) throw new RangeError(`${v} does not fit the target at (${x}, ${y})`);
              output[o + c] = v;
            }
          }
        }
      }
      target.data.set(output);
      if (options.record) {
        draws.push(
          Object.freeze({
            source: program.compiled === 'pack' ? PACK_FRAGMENT_SHADER : program.compiled.source,
            width: target.width,
            height: target.height,
            channels: info.channels,
            output: Float64Array.from(output),
            uniforms: Object.freeze(Object.fromEntries(program.ints)),
          })
        );
      }
    },
    readPixels: (
      x: number,
      y: number,
      width: number,
      height: number,
      format: number,
      type: number,
      out: Uint8ClampedArray
    ) => {
      if (lost) return;
      const texture = boundFramebuffer?.texture;
      if (!texture?.data || texture.kind !== 'f' || format !== SOFT_GL.RGBA || type !== SOFT_GL.UNSIGNED_BYTE) {
        flag(SOFT_GL.INVALID_OPERATION);
        return;
      }
      if (x !== 0 || y !== 0 || width !== texture.width || height !== texture.height) throw new Error('partial read');
      for (let i = 0; i < width * height * 4; i++) out[i] = texture.data[i]!;
    },
  };
  return gl;
}

export type SoftGl = ReturnType<typeof softwareGl>;
