import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  QUALITY_FIXTURES,
  QUALITY_PARAMS,
  blobRimScene,
  lcg,
  strokeScene,
} from '../../util/__tests__/defringe-quality-fixtures.ts';
import {
  AXIAL_Q15,
  EDGE_MAX_Q16,
  EDGE_SPAN_Q16,
  cbrtQ16,
  cbrtQ16Table,
  decodeQ20Table,
  dot3Q16,
  encodeQ16,
  encodeQ16Table,
  fringeGateQ12,
  hueGreenQ12Table,
  huePurpleQ12Table,
  isqrt,
  linearQ16,
  linearToOklabQ16,
  lumaQ16,
  mixQ16,
  mulQ16,
  rangeQ14Table,
  reduceColorFringingInt,
  roundDiv512,
  smoothstepQ12,
  sobelMagnitudeQ15,
  spatialQ14Table,
} from '../defringe-int.ts';
import { defringeRunItems } from '../filter-memory-plan.ts';
import type { ReduceColorFringingParams } from '../reduce-color-fringing.ts';
import {
  DEFRINGE_FRAGMENT_SHADERS,
  DEFRINGE_GPU_BYTES_PER_PIXEL,
  DEFRINGE_PROGRAM_KEYS,
  DEFRINGE_PROPAGATE_FRAGMENT_SHADER,
  DEFRINGE_TABLE_BYTES,
  DEFRINGE_TABLE_HEIGHT,
  DEFRINGE_TABLE_ROWS,
  DEFRINGE_TABLE_WIDTH,
  defringeTableTexels,
  type DefringeProgramKey,
} from '../webgl2-defringe.ts';
import {
  FilterGpuUnavailableError,
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../webgl2-filter-runner.ts';
import { fakeGl, installCanvas } from '../../__tests__/fixtures/fake-webgl2.ts';
import {
  SOFT_GL,
  compileIntGlsl,
  softwareGl,
  type DrawRecord,
  type SoftGl,
  type SoftGlOptions,
  type SoftTexture,
} from './glsl-int-emulator.ts';

/**
 * PEWORK-1039 (DF-3): the WebGL2 form of Reduce Color Fringing against its byte oracle, `defringe-int.ts`.
 *
 * The transcription is mechanical: `glsl-int-emulator.ts` translates the shader TEXT the runner compiles into
 * JavaScript line by line (int32 checked at every assignment, truncating `/`, GLSL's built-ins), and runs the REAL
 * runner on a software WebGL2 context whose draws execute it. So every test below runs the bytes of the shader
 * sources, the runner's pass wiring (which texture on which unit, which uniform, which target format, pool reuse)
 * and its lifecycle, and a change to any of them is seen here, not only on a GPU. A `texelFetch` outside its
 * texture throws in the emulator (GLSL leaves it undefined), so the propagation window's bounds checks are
 * tested by every gated pixel near a border. The real-GPU parity is a pane run (docs/GPU-VERIFICATION.md).
 */

afterEach(() => {
  resetWebGL2FilterRunnerForTests();
  vi.unstubAllGlobals();
  vi.doUnmock('../webgl2-defringe.ts');
});

const DEFAULTS: ReduceColorFringingParams = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };

type Image = { width: number; height: number; data: Uint8ClampedArray };

/** Installs a software WebGL2 context (a fresh one per `getContext`) and returns the runner and its context. */
const install = (options: Partial<SoftGlOptions> = {}, now?: () => number) => {
  const contexts: SoftGl[] = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext(kind: string) {
        if (kind !== 'webgl2') return null;
        const gl = softwareGl(options);
        contexts.push(gl);
        return gl;
      }
    }
  );
  resetWebGL2FilterRunnerForTests(now ? { now } : {});
  const runner = getWebGL2FilterRunner();
  if (!runner) throw new Error('no runner on the software context');
  return { runner, contexts, gl: contexts[0]! };
};

const differing = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let count = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) count++;
  return count;
};

/**
 * A seeded image full of fringe-prone pixels: white, black, purples, greens, greys and random colours, with alpha
 * 0, 255 and anything between. Its border is a purple / white / green stripe, so the four corners and every edge
 * hold gated pixels (asserted where it matters).
 */
const fringeImage = (width: number, height: number, seed: number): Image => {
  const next = lcg(seed);
  const palette = [
    [255, 255, 255],
    [0, 0, 0],
    [190, 40, 230],
    [150, 20, 200],
    [60, 230, 90],
    [40, 180, 60],
    [128, 128, 128],
    [250, 235, 255],
  ];
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      const kind = next() % 10;
      let rgb: number[];
      const corner = (x === 0 || x === width - 1) && (y === 0 || y === height - 1);
      const nearCorner = (x <= 1 || x >= width - 2) && (y <= 1 || y >= height - 2);
      if (corner) rgb = palette[2]!;
      else if (nearCorner) rgb = palette[0]!;
      else if (border) rgb = [palette[2]!, palette[0]!, palette[4]!][(x + y) % 3]!;
      else if (kind < 7) rgb = palette[next() % palette.length]!.map((v) => v + ((next() % 9) - 4));
      else rgb = [next() & 255, next() & 255, next() & 255];
      const alphaKind = next() % 8;
      const alpha = border || alphaKind > 2 ? 255 : alphaKind === 0 ? 0 : next() & 255;
      data.set([...rgb, alpha], o);
    }
  }
  return { width, height, data };
};

/**
 * A 5x5 image from `seed` (fringe palette with jitter, some random colours, a quarter of the alphas random). Seeds
 * 1826 (fringe width 1, reach 1) and 121 (fringe width 1, reach 2) were found by a search (scratch, not kept) as
 * images where a one-unit change of the propagation's rounding (the weighted sum's `+ 256`, the mix's `+ 2048`)
 * changes an output byte: the ties those roundings decide, made visible.
 */
const tieImage = (seed: number): Image => {
  const next = lcg(seed);
  const palette = [
    [255, 255, 255],
    [0, 0, 0],
    [190, 40, 230],
    [150, 20, 200],
    [60, 230, 90],
    [40, 180, 60],
    [128, 128, 128],
    [250, 235, 255],
  ];
  const data = new Uint8ClampedArray(5 * 5 * 4);
  for (let i = 0; i < 25; i++) {
    const kind = next() % 10;
    const rgb =
      kind < 6
        ? palette[next() % 8]!.map((v) => Math.max(0, Math.min(255, v + ((next() % 31) - 15))))
        : [next() & 255, next() & 255, next() & 255];
    const alpha = next() % 4 === 0 ? next() & 255 : 255;
    data.set([...rgb, alpha], i * 4);
  }
  return { width: 5, height: 5, data };
};
const TIE_CASES: readonly [Image, ReduceColorFringingParams][] = [
  [tieImage(1826), { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 1 }],
  [tieImage(121), { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 2 }],
];

/** The draws of one recorded run, by program (`shaders`: the sources the runner under test compiled). */
const drawsByProgram = (draws: readonly DrawRecord[], shaders: Readonly<Record<DefringeProgramKey, string>>) => {
  const byKey = new Map<DefringeProgramKey | 'pack' | 'unknown', DrawRecord>();
  for (const draw of draws) {
    const key = (Object.keys(shaders) as DefringeProgramKey[]).find((candidate) => shaders[candidate] === draw.source);
    byKey.set(key ?? (draw.source.includes('precision highp float') ? 'pack' : 'unknown'), draw);
  }
  return byKey;
};

/** An independent 2D window max or min, clamped (the oracle's separable window is this square). */
const windowExtreme = (plane: ArrayLike<number>, width: number, height: number, radius: number, max: boolean) => {
  const out = new Int32Array(width * height);
  const clamp = (v: number, hi: number) => Math.min(Math.max(v, 0), hi);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = plane[y * width + x]!;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const u = plane[clamp(y + dy, height - 1) * width + clamp(x + dx, width - 1)]!;
          v = max ? Math.max(v, u) : Math.min(v, u);
        }
      }
      out[y * width + x] = v;
    }
  }
  return out;
};

/** The same window along rows only (the first half of a separable window). */
const rowExtreme = (plane: ArrayLike<number>, width: number, radius: number, max: boolean) =>
  windowExtreme(plane, width, plane.length / width, radius, max).map((_, i) => {
    const x = i % width;
    const row = i - x;
    let v = plane[i]!;
    for (let dx = -radius; dx <= radius; dx++) {
      const u = plane[row + Math.min(Math.max(x + dx, 0), width - 1)]!;
      v = max ? Math.max(v, u) : Math.min(v, u);
    }
    return v;
  });

/** The oracle's stage planes for `image`, from its exported stage functions. */
const oracleStages = (image: Image, params: ReduceColorFringingParams) => {
  const { width, height, data } = image;
  const count = width * height;
  const decode = decodeQ20Table();
  const linear = new Int32Array(count * 3);
  const lab = new Int32Array(count * 3);
  const alpha = new Uint8Array(count);
  const luma = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) linear[i * 3 + c] = linearQ16(data[i * 4 + c]!);
    alpha[i] = data[i * 4 + 3]!;
    linearToOklabQ16(decode[data[i * 4]!]!, decode[data[i * 4 + 1]!]!, decode[data[i * 4 + 2]!]!, lab, i * 3);
    luma[i] = lumaQ16(linear[i * 3]!, linear[i * 3 + 1]!, linear[i * 3 + 2]!);
  }
  const lumaMax = windowExtreme(luma, width, height, 3, true);
  const lumaMin = windowExtreme(luma, width, height, 3, false);
  const phiEdge = Int32Array.from({ length: count }, (_, i) => {
    const span = smoothstepQ12(EDGE_SPAN_Q16[0], EDGE_SPAN_Q16[1], lumaMax[i]! - lumaMin[i]!);
    return (span * smoothstepQ12(EDGE_MAX_Q16[0], EDGE_MAX_Q16[1], lumaMax[i]!) + 2048) >> 12;
  });
  const channel = (c: number) => Int32Array.from({ length: count }, (_, i) => linear[i * 3 + c]!);
  const [gradR, gradG, gradB] = [0, 1, 2].map((c) => sobelMagnitudeQ15(channel(c), width, height));
  const axialRaw = Int32Array.from({ length: count }, (_, i) =>
    smoothstepQ12(AXIAL_Q15[0], AXIAL_Q15[1], Math.abs(gradR![i]! + gradB![i]! - 2 * gradG![i]!))
  );
  const axial = windowExtreme(axialRaw, width, height, params.fringeWidth, true);
  const gate = fringeGateQ12(width, height, linear, alpha, lab, params);
  return { lab, luma, phiEdge, axialRaw, axial, gate, alpha, out: reduceColorFringingInt(image, params) };
};

type RunnerModule = Pick<
  typeof import('../webgl2-filter-runner.ts'),
  'getWebGL2FilterRunner' | 'resetWebGL2FilterRunnerForTests'
>;

/**
 * Runs `image` through the runner of `runnerModule` on a recording software context and compares every pass's
 * output with the oracle's stage. Returns the names of the stages that differ (empty when all are equal), the
 * oracle's gate plane and the output. A run that throws is reported as the stage `run: <message>`.
 */
const stageMismatches = (
  image: Image,
  params: ReduceColorFringingParams,
  runnerModule: RunnerModule = { getWebGL2FilterRunner, resetWebGL2FilterRunnerForTests },
  shaders: Readonly<Record<DefringeProgramKey, string>> = DEFRINGE_FRAGMENT_SHADERS
) => {
  const gl = softwareGl({ record: true });
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return gl;
      }
    }
  );
  runnerModule.resetWebGL2FilterRunnerForTests();
  const oracle = oracleStages(image, params);
  const before = Uint8ClampedArray.from(image.data);
  let out: Uint8ClampedArray;
  try {
    out = runnerModule.getWebGL2FilterRunner()!.defringe(image.data, image.width, image.height, params);
  } catch (error) {
    return { mismatches: [`run: ${(error as Error).message}`], gate: oracle.gate, out: new Uint8ClampedArray(0) };
  }
  const mismatches: string[] = [];
  const check = (name: string, got: ArrayLike<number>, want: ArrayLike<number>) => {
    const n = differing(got, want);
    if (n > 0) mismatches.push(`${name} (${n})`);
  };
  check('input untouched', image.data, before);
  const draws = drawsByProgram(gl.draws, shaders);
  if ([...draws.keys()].join() !== [...DEFRINGE_PROGRAM_KEYS, 'pack'].join()) mismatches.push('pass order');
  const count = image.width * image.height;
  const plane = (key: DefringeProgramKey, channel: number) => {
    const draw = draws.get(key);
    return draw ? Int32Array.from({ length: count }, (_, i) => draw.output[i * draw.channels + channel]!) : [];
  };
  const pick = (values: ArrayLike<number>, stride: number, offset: number) =>
    Int32Array.from({ length: count }, (_, i) => values[i * stride + offset]!);
  for (let c = 0; c < 3; c++) check(`pass 1 Oklab ${'Lab'[c]}`, plane('defringe.lab', c), pick(oracle.lab, 3, c));
  check('pass 1 luminance', plane('defringe.lab', 3), oracle.luma);
  check('pass 2 row max', plane('defringe.lumaRows', 0), rowExtreme(oracle.luma, image.width, 3, true));
  check('pass 2 row min', plane('defringe.lumaRows', 1), rowExtreme(oracle.luma, image.width, 3, false));
  check('pass 3 phiEdge', plane('defringe.edgeAxial', 0), oracle.phiEdge);
  check('pass 3 axialRaw', plane('defringe.edgeAxial', 1), oracle.axialRaw);
  check('pass 4 phiEdge', plane('defringe.dilateRows', 0), oracle.phiEdge);
  check(
    'pass 4 axial rows',
    plane('defringe.dilateRows', 1),
    rowExtreme(oracle.axialRaw, image.width, params.fringeWidth, true)
  );
  check('pass 5 gate', plane('defringe.gate', 0), oracle.gate);
  check('pass 5 alpha', plane('defringe.gate', 1), oracle.alpha);
  check('pass 6 output bytes', out, oracle.out);
  return { mismatches, gate: oracle.gate, out };
};

/** `stageMismatches` on the real modules, asserting that every stage is equal. */
const expectStagesEqual = (image: Image, params: ReduceColorFringingParams, label: string) => {
  const result = stageMismatches(image, params);
  expect(result.mismatches, `${label} ${JSON.stringify(params)}`).toEqual([]);
  return result;
};

// ---------------------------------------------------------------------------------------------------------------

describe('the defringe shader text', () => {
  const sources = Object.entries(DEFRINGE_FRAGMENT_SHADERS);
  const code = (source: string) => source.replace(/\/\/.*$/gm, '');

  it.each(sources)(
    '%s has no float type, float literal or filtering fetch; its only float is gl_FragCoord',
    (_, src) => {
      const text = code(src);
      expect(text).not.toMatch(/\bfloat\b|\bvec[234]\b|\bmat[234]\b|precision\s+\w+\s+float/);
      expect(text).not.toMatch(/(?<![\w.])\d+\.\d*|(?<![\w)\]])\.\d|\d[eE][-+]?\d/);
      expect(text).not.toMatch(/\btexture\(|\btextureLod|\btextureGrad|\bsampler2D\b|\buniform\s+(?:highp\s+)?sampler/);
      expect(text.match(/\bgl_\w+/g)).toEqual(['gl_FragCoord']);
      expect(text).toContain('ivec2 pixel = ivec2(gl_FragCoord.xy);');
      expect(text).toMatch(/^precision highp int;$/m);
      // The translator agrees: a float construct is a translation error, not a guess.
      expect(() => compileIntGlsl(src)).not.toThrow();
    }
  );

  it('the translator refuses float constructs, a second statement on a line and unknown divisions', () => {
    const shader = (body: string) =>
      `#version 300 es\nprecision highp int;\nout ivec4 outValue;\nvoid main() {\n${body}\n}\n`;
    expect(() => compileIntGlsl(shader('  outValue = ivec4(0, 0, 0, 0);'))).not.toThrow();
    for (const body of [
      '  float x = 1.0;',
      '  int x = int(0.5);',
      '  vec4 v = vec4(0);',
      '  int a = 1; int b = 2;',
      '  int a = (1 + 2) / 3;',
      '  int a = gl_FragCoord.x;',
      '  int a;',
    ]) {
      expect(() => compileIntGlsl(shader(body)), body).toThrow(SyntaxError);
    }
  });

  it('integer division appears once, in udiv, on two names', () => {
    for (const [, src] of sources) {
      const divisions = code(src).match(/[^/*]\/[^/*]/g) ?? [];
      expect(divisions).toHaveLength(1);
      expect(code(src)).toContain('int q = n / d;');
    }
  });

  it('the propagation window tests both coordinates of a neighbour before fetching it', () => {
    const text = code(DEFRINGE_PROPAGATE_FRAGMENT_SHADER);
    const rowTest = text.indexOf('if (ny < 0 || ny >= size.y) {');
    const columnTest = text.indexOf('if (nx < 0 || nx >= size.x || (dx == 0 && dy == 0)) {');
    const firstNeighbourFetch = text.indexOf('ivec2(nx, ny)');
    expect(rowTest).toBeGreaterThan(0);
    expect(columnTest).toBeGreaterThan(rowTest);
    expect(firstNeighbourFetch).toBeGreaterThan(columnTest);
  });

  it('the table texture holds each oracle table at its row, 1024 texels wide, zero elsewhere', () => {
    const texels = defringeTableTexels();
    expect(DEFRINGE_TABLE_WIDTH).toBeLessThanOrEqual(2048);
    expect(texels).toHaveLength(DEFRINGE_TABLE_WIDTH * DEFRINGE_TABLE_HEIGHT);
    expect(DEFRINGE_TABLE_BYTES).toBe(65536);
    const tables: [keyof typeof DEFRINGE_TABLE_ROWS, Int32Array][] = [
      ['decode', decodeQ20Table()],
      ['encode', encodeQ16Table()],
      ['cbrt', cbrtQ16Table()],
      ['spatial', spatialQ14Table()],
      ['range', rangeQ14Table()],
      ['purple', huePurpleQ12Table()],
      ['green', hueGreenQ12Table()],
    ];
    const used = new Uint8Array(texels.length);
    for (const [name, table] of tables) {
      const start = DEFRINGE_TABLE_ROWS[name] * DEFRINGE_TABLE_WIDTH;
      expect(Array.from(texels.subarray(start, start + table.length)), name).toEqual(Array.from(table));
      for (let i = 0; i < table.length; i++) {
        expect(used[start + i], `${name} overlaps another table`).toBe(0);
        used[start + i] = 1;
      }
    }
    for (let i = 0; i < texels.length; i++) if (!used[i]) expect(texels[i]).toBe(0);
    expect(huePurpleQ12Table()).toHaveLength(4097); // five rows of 1024
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('the shader helpers, run from the shader text, equal the oracle functions', () => {
  const tables: SoftTexture = {
    id: 1,
    width: DEFRINGE_TABLE_WIDTH,
    height: DEFRINGE_TABLE_HEIGHT,
    internalFormat: SOFT_GL.R32I,
    channels: 1,
    kind: 'i',
    bytesPerTexel: 4,
    data: Float64Array.from(defringeTableTexels()),
    deleted: false,
  };
  const helpers = (key: DefringeProgramKey) => {
    const dummy = (kind: 'i' | 'u'): SoftTexture => ({
      ...tables,
      kind,
      width: 1,
      height: 1,
      data: new Float64Array(4),
    });
    return compileIntGlsl(DEFRINGE_FRAGMENT_SHADERS[key]).instantiate({
      sampler: (name, kind) => (name === 'u_tables' ? tables : dummy(kind)),
      int: () => 0,
    }).functions as unknown as Record<string, (...args: number[]) => number>;
  };
  const f = helpers('defringe.propagate');
  const random = lcg(1039);
  const rand = (lo: number, hi: number) => lo + (random() % (hi - lo + 1));

  it('udiv is floor(n / d) at the extremes of every call site', () => {
    const cases: [number, number][] = [];
    for (const d of [1, 2, 100, 255, 1023, 1024, 32767, 32768, 65535, (1 << 20) - 1]) {
      for (const n of [0, 1, d - 1, d, d + 1, 2 * d - 1, 268435456, 1073741824 - 1, 2147483648 - 1 - d]) {
        if (n >= 0) cases.push([n, d]);
      }
    }
    for (let i = 0; i < 2000; i++) cases.push([rand(0, 1073741824), rand(1, 1048576)]);
    for (const [n, d] of cases) expect(f.udiv!(n, d), `${n} / ${d}`).toBe(Math.floor(n / d));
  });

  it('isqrt, smoothstepQ12, dot3Q16, mulQ16 and mulQ12 equal the oracle at the extremes and at random', () => {
    const roots = [0, 1, 2, 3, 4, 15, 16, 17, 536870912, 1073741824 - 1, 1073741824, 2147483648 - 1];
    for (let k = 46338; k <= 46340; k++) roots.push(k * k - 1, k * k, k * k + 1);
    for (let i = 0; i < 2000; i++) roots.push(rand(0, 2147483648 - 1));
    for (const n of roots) expect(f.isqrt!(n), `isqrt ${n}`).toBe(isqrt(n));
    for (const [e0, e1] of [EDGE_SPAN_Q16, EDGE_MAX_Q16, AXIAL_Q15, [1311, 16384], [983, 3277]] as const) {
      for (let x = e0 - 2; x <= e1 + 2; x++) {
        if (f.smoothstepQ12!(e0, e1, x) !== smoothstepQ12(e0, e1, x)) {
          expect(f.smoothstepQ12!(e0, e1, x), `smoothstep ${e0} ${e1} ${x}`).toBe(smoothstepQ12(e0, e1, x));
        }
      }
    }
    for (let i = 0; i < 4000; i++) {
      const c = [rand(-300000, 300000), rand(-300000, 300000), rand(-300000, 300000)];
      const v = [rand(-131072, 131072), rand(-131072, 131072), rand(-131072, 131072)];
      // Inside the oracle's stated domain only (hi < 2^31): products of 3 * 300000 * 513 are below that.
      expect(f.dot3Q16!(c[0]!, c[1]!, c[2]!, v[0]!, v[1]!, v[2]!)).toBe(
        dot3Q16(c[0]!, c[1]!, c[2]!, v[0]!, v[1]!, v[2]!)
      );
      const a = rand(-2097152 + 1, 2097152 - 1);
      const b = rand(-262144 + 1, 262144 - 1);
      expect(f.mulQ16!(a, b)).toBe(mulQ16(a, b));
      const p = rand(0, 4096);
      const q = rand(0, 4096);
      expect(f.mulQ12!(p, q)).toBe((p * q + 2048) >> 12);
    }
    for (const [a, b] of [
      [-2097152 + 1, 262144 - 1],
      [2097152 - 1, -262144 + 1],
      [-1, -1],
      [-128, 1],
      [-32768, 1],
    ]) {
      expect(f.mulQ16!(a!, b!)).toBe(mulQ16(a!, b!));
    }
  });

  it('cbrtQ16 equals the oracle over its domain (every 7th value, all powers of two and their neighbours)', () => {
    const xs: number[] = [];
    for (let x = 0; x <= 1 << 20; x += 7) xs.push(x);
    for (let k = 0; k <= 20; k++) xs.push((1 << k) - 1, 1 << k, (1 << k) + 1);
    xs.push(131071, 131072, 131073, (1 << 20) - 1, 1 << 20);
    for (const x of xs) {
      if (f.cbrtQ16!(x) !== cbrtQ16(x)) expect(f.cbrtQ16!(x), `cbrt ${x}`).toBe(cbrtQ16(x));
    }
  });

  it('encodeQ16 equals the oracle for every Q16 value and beyond both ends', () => {
    for (let c = -300000; c <= 500000; c += c < -10 || c > 65600 ? 997 : 1) {
      if (f.encodeQ16!(c) !== encodeQ16(c)) expect(f.encodeQ16!(c), `encode ${c}`).toBe(encodeQ16(c));
    }
  });

  it('lumaQ16, roundDiv512 and mixQ16 equal the oracle at ties and extremes', () => {
    for (let i = 0; i < 4000; i++) {
      const [r, g, b] = [rand(0, 65536), rand(0, 65536), rand(0, 65536)];
      expect(f.lumaQ16!(r, g, b)).toBe(lumaQ16(r, g, b));
    }
    expect(f.lumaQ16!(65536, 65536, 65536)).toBe(65536);
    // Every residue of the rounding: 3483 is odd, so 3483 r mod 16384 takes each value once over r = 0..16383,
    // the exact tie (8192) included.
    for (let r = 0; r < 16384; r++) {
      if (f.lumaQ16!(r, 0, 0) !== lumaQ16(r, 0, 0)) expect(f.lumaQ16!(r, 0, 0), `luma tie ${r}`).toBe(lumaQ16(r, 0, 0));
    }
    for (const d of [1, 2, 3, 511, 512, 513, 16320, (1 << 20) - 1]) {
      const top = Math.min(67108863, 64 * d + 288);
      for (const n of [0, 1, -1, d >> 1, -(d >> 1), d, -d, top, -top, 12345 % top, -(12345 % top)]) {
        expect(f.roundDiv512!(n, d), `roundDiv512 ${n} ${d}`).toBe(roundDiv512(n, d));
      }
    }
    for (let i = 0; i < 4000; i++) {
      // The propagation's domain: |sum| <= 64 sumW + 288 (the oracle's bound), so the quotient stays below 2^15 * 512.
      const d = rand(1, (1 << 20) - 1);
      const n = rand(-Math.min(67108863, 64 * d + 288), Math.min(67108863, 64 * d + 288));
      expect(f.roundDiv512!(n, d)).toBe(roundDiv512(n, d));
      const [v, t, gate] = [rand(-32768, 32767), rand(-32768, 32767), rand(0, 4096)];
      expect(f.mixQ16!(v, t, gate)).toBe(mixQ16(v, t, gate));
    }
    // Exact ties of the mix: (t - v) * G = 2048 mod 4096.
    expect(f.mixQ16!(0, 1, 2048)).toBe(mixQ16(0, 1, 2048));
    expect(f.mixQ16!(0, -1, 2048)).toBe(mixQ16(0, -1, 2048));
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('each pass equals the oracle stage, and the output equals reduceColorFringingInt', () => {
  const SHAPES = [
    [1, 1],
    [1, 9],
    [9, 1],
    [2, 3],
    [3, 5],
    [17, 13],
  ] as const;

  for (let fringeWidth = 0; fringeWidth <= 3; fringeWidth++) {
    it(`fringe width ${fringeWidth}, every reach 1..8, shapes 1x1 to 17x13, alpha 0, 255 and mixed`, () => {
      for (let reach = 1; reach <= 8; reach++) {
        for (const [width, height] of SHAPES) {
          const params = { purpleAmount: 100, greenAmount: 100, fringeWidth, reach };
          expectStagesEqual(fringeImage(width, height, width * 97 + height * 13 + reach), params, `${width}x${height}`);
        }
      }
    });

    it(`fringe width ${fringeWidth}: gated pixels on all four corners and every border, at every reach`, () => {
      const image = fringeImage(20, 16, 7 + fringeWidth);
      for (let reach = 1; reach <= 8; reach++) {
        const { gate } = expectStagesEqual(image, { ...DEFAULTS, fringeWidth, reach }, `20x16 reach ${reach}`);
        const at = (x: number, y: number) => gate[y * 20 + x]!;
        expect(
          [at(0, 0), at(19, 0), at(0, 15), at(19, 15)].every((g) => g > 0),
          'corners gated'
        ).toBe(true);
        let top = 0;
        let bottom = 0;
        let left = 0;
        let right = 0;
        for (let x = 1; x < 19; x++) {
          top += at(x, 0) > 0 ? 1 : 0;
          bottom += at(x, 15) > 0 ? 1 : 0;
        }
        for (let y = 1; y < 15; y++) {
          left += at(0, y) > 0 ? 1 : 0;
          right += at(19, y) > 0 ? 1 : 0;
        }
        expect(Math.min(top, bottom, left, right), 'every border gated').toBeGreaterThan(0);
      }
    });
  }

  it('mixed amounts, alpha-0 everywhere, opaque everywhere and the identity', () => {
    const image = fringeImage(23, 11, 5);
    for (const [purpleAmount, greenAmount] of [
      [0, 100],
      [100, 0],
      [1, 99],
      [37, 63],
    ]) {
      expectStagesEqual(
        image,
        { purpleAmount, greenAmount, fringeWidth: 2, reach: 3 },
        `${purpleAmount}/${greenAmount}`
      );
    }
    const clear = fringeImage(12, 12, 9);
    for (let i = 3; i < clear.data.length; i += 4) clear.data[i] = 0;
    expect(Array.from(expectStagesEqual(clear, DEFAULTS, 'alpha 0').out)).toEqual(Array.from(clear.data));
    const opaque = fringeImage(12, 12, 10);
    for (let i = 3; i < opaque.data.length; i += 4) opaque.data[i] = 255;
    expectStagesEqual(opaque, { ...DEFAULTS, reach: 8, fringeWidth: 3 }, 'opaque');
    const { out } = expectStagesEqual(image, { ...DEFAULTS, purpleAmount: 0, greenAmount: 0 }, 'identity');
    expect(Array.from(out)).toEqual(Array.from(image.data));
  });

  it.each(QUALITY_FIXTURES.map((fixture) => [fixture.name, fixture] as const))(
    'the quality fixture %s at the three contract parameter sets',
    (_, fixture) => {
      const image = fixture.make();
      for (const params of QUALITY_PARAMS) {
        const { runner } = install();
        const out = runner.defringe(image.data, image.width, image.height, params);
        const want = reduceColorFringingInt(image, params);
        expect(differing(out, want), `${fixture.name} ${JSON.stringify(params)}`).toBe(0);
        expect(differing(want, image.data)).toBeGreaterThan(0); // the filter did something
      }
    },
    // Three parameter sets over a 0.2 MP photo-like fixture, each through the shader emulation and the integer oracle.
    // 9.6 s on a busy development machine, but 38 s on the hosted Linux shard (run 50300853623), which timed out the
    // previous 30 s budget. A timeout here says nothing about the filter: a wrong byte fails the assertion at once.
    120_000
  );

  it('the rounding-tie images (where a one-unit rounding change moves a byte) give the oracle bytes', () => {
    for (const [image, params] of TIE_CASES) expectStagesEqual(image, params, 'tie');
  });

  it('THE DOCUMENTED DEVIATION cases give the oracle bytes (the pixel left alone)', () => {
    const field = (size: number, background: number[]) => {
      const bytes = new Uint8ClampedArray(size * size * 4);
      for (let i = 0; i < size * size; i++) bytes.set([...background, 255], i * 4);
      return bytes;
    };
    const isolated = { width: 11, height: 11, data: field(11, [0, 0, 0]) };
    isolated.data.set([200, 240, 184, 255], 60 * 4);
    isolated.data.set([0, 0, 255, 255], 62 * 4);
    const a = expectStagesEqual(
      isolated,
      { purpleAmount: 100, greenAmount: 100, fringeWidth: 2, reach: 1 },
      'isolated'
    );
    expect(Array.from(a.out.subarray(240, 244))).toEqual([200, 240, 184, 255]);
    expect(a.gate[60]).toBeGreaterThan(0); // gated, and still left alone: the weight sum is 0
    const dark = { width: 11, height: 11, data: field(11, [255, 255, 255]) };
    dark.data.set([4, 0, 9, 255], 60 * 4);
    dark.data.set([117, 248, 64, 255], (5 * 11 + 2) * 4);
    const b = expectStagesEqual(dark, { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 }, 'dark');
    expect(Array.from(b.out.subarray(240, 244))).toEqual([4, 0, 9, 255]);
    const light = { width: 9, height: 9, data: field(9, [0, 0, 0]) };
    light.data.set([255, 235, 255, 255], 40 * 4);
    expect(Array.from(expectStagesEqual(light, DEFAULTS, 'light').out.subarray(160, 164))).toEqual([
      255, 235, 255, 255,
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('mutants of the shader text and of the pass wiring are caught by the software GL', () => {
  const images = [fringeImage(17, 13, 3), blobRimScene(40, 32, 7), strokeScene(32, 24, 5), fringeImage(9, 21, 8)];
  const paramSets: ReduceColorFringingParams[] = [
    { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 },
    { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 },
    { purpleAmount: 40, greenAmount: 70, fringeWidth: 0, reach: 1 },
  ];
  const cases: [Image, ReduceColorFringingParams][] = [
    ...images.flatMap((image) => paramSets.map((params) => [image, params] as [Image, ReduceColorFringingParams])),
    ...TIE_CASES,
  ];

  /** Runs every image and parameter set with one shader replaced; the stages that differ, or [] if none. */
  const caught = async (key: DefringeProgramKey, from: string, to: string) => {
    vi.resetModules();
    vi.doMock('../webgl2-defringe.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../webgl2-defringe.ts')>();
      const original = actual.DEFRINGE_FRAGMENT_SHADERS[key];
      if (original.split(from).length !== 2) throw new Error(`"${from}" is not exactly once in ${key}`);
      return {
        ...actual,
        DEFRINGE_FRAGMENT_SHADERS: { ...actual.DEFRINGE_FRAGMENT_SHADERS, [key]: original.replace(from, to) },
      };
    });
    const mutatedRunner = await import('../webgl2-filter-runner.ts');
    const mutatedShaders = (await import('../webgl2-defringe.ts')).DEFRINGE_FRAGMENT_SHADERS;
    expect(mutatedShaders[key]).toContain(to);
    try {
      const found = new Set<string>();
      for (const [image, params] of cases) {
        for (const stage of stageMismatches(image, params, mutatedRunner, mutatedShaders).mismatches) {
          found.add(stage.replace(/ \(\d+\)$/, ''));
        }
      }
      return [...found];
    } finally {
      mutatedRunner.resetWebGL2FilterRunnerForTests();
      vi.doUnmock('../webgl2-defringe.ts');
      vi.resetModules();
    }
  };

  it.each([
    ['mix rounding offset', 'defringe.propagate', '(target - value) * gate + 2048', '(target - value) * gate + 2047'],
    ['row bounds check dropped', 'defringe.propagate', 'if (ny < 0 || ny >= size.y) {', 'if (false) {'],
    ['column bound off by one', 'defringe.propagate', 'nx >= size.x ||', 'nx > size.x ||'],
    ['weighted-sum rounding', 'defringe.propagate', 'sumA += (w * nb.y + 256) >> 9;', 'sumA += (w * nb.y + 255) >> 9;'],
    ['alpha scale divisor', 'defringe.gate', 'udiv(alpha * 65536 + 127, 255)', 'udiv(alpha * 65536 + 127, 256)'],
    [
      'luminance window radius',
      'defringe.lumaRows',
      'for (int k = -3; k <= 3; k++) {',
      'for (int k = -2; k <= 2; k++) {',
    ],
    ['Sobel component rounding', 'defringe.edgeAxial', 'int sx = (abs(gx) + 8) >> 4;', 'int sx = (abs(gx) + 7) >> 4;'],
    ['cube-root interpolation rounding', 'defringe.lab', '* frac + 512) >> 10);', '* frac + 511) >> 10);'],
    [
      'encode search one step short',
      'defringe.propagate',
      'for (int i = 0; i < 8; i++) {\n    if (lo < hi)',
      'for (int i = 0; i < 7; i++) {\n    if (lo < hi)',
    ],
    [
      'dilation radius ignored vertically',
      'defringe.gate',
      'for (int k = -u_radius; k <= u_radius; k++) {',
      'for (int k = 0; k <= 0; k++) {',
    ],
    [
      'source alpha not kept',
      'defringe.propagate',
      'outColor = uvec4(uint(red), uint(green), uint(blue), s.a);',
      'outColor = uvec4(uint(red), uint(green), uint(blue), 255u);',
    ],
  ] as const)(
    '%s',
    async (_, key, from, to) => {
      expect(await caught(key, from, to)).not.toEqual([]);
    },
    60_000
  );
});

// ---------------------------------------------------------------------------------------------------------------

describe('the runner: refusals, program cache, release, memory and lifecycle', () => {
  const refusalOf = (run: () => unknown): FilterGpuUnavailableError => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterGpuUnavailableError);
      return error as FilterGpuUnavailableError;
    }
    throw new Error('expected a FilterGpuUnavailableError, and the run returned');
  };

  it('compiles the six programs and the pack once per context, and reuses them', () => {
    const { runner, gl } = install();
    const image = fringeImage(6, 5, 1);
    runner.defringe(image.data, 6, 5, DEFAULTS);
    expect(gl.counts.createProgram).toBe(7);
    expect(gl.counts.drawArrays).toBe(7);
    runner.defringe(image.data, 6, 5, { ...DEFAULTS, reach: 8, fringeWidth: 0 });
    expect(gl.counts.createProgram).toBe(7); // parameters are uniforms, not program variants
    expect(gl.counts.drawArrays).toBe(14);
    for (const key of DEFRINGE_PROGRAM_KEYS) expect(runner.program(key)).toBe(runner.program(key));
  });

  it('releases every texture and framebuffer, and its peak is the memory plan (44 bytes a pixel + 64 KiB)', () => {
    for (const [width, height] of [
      [1, 1],
      [7, 3],
      [33, 64],
    ] as const) {
      const { runner, gl } = install();
      gl.resetHighWater();
      const image = fringeImage(width, height, 2);
      runner.defringe(image.data, width, height, DEFAULTS);
      expect(gl.liveBytes()).toBe(0);
      expect(gl.textures.every((texture) => texture.deleted)).toBe(true);
      const n = width * height;
      const items = defringeRunItems(n);
      const planned = items.filter((item) => item.domain === 'gpu').reduce((sum, item) => sum + item.bytes, 0);
      expect(gl.highWater()).toBe(planned);
      expect(planned).toBe(DEFRINGE_GPU_BYTES_PER_PIXEL * n + DEFRINGE_TABLE_BYTES);
      expect(gl.counts.createTexture).toBe(7); // source, tables, RGBA32I, two RG32I, result, pack
    }
  });

  it('refuses a side over MAX_TEXTURE_SIZE before any GPU work, leaving the input untouched', () => {
    const { runner, gl } = install({ maxTextureSize: 8 });
    const image = fringeImage(9, 2, 3);
    const before = Array.from(image.data);
    const refusal = refusalOf(() => runner.defringe(image.data, 9, 2, DEFAULTS));
    expect(refusal.reason).toBe('texture-limit');
    expect(refusal.message).toContain("exceeds this GPU's texture size (8)");
    expect(gl.counts.createTexture).toBe(0);
    expect(Array.from(image.data)).toEqual(before);
    expect(getGpuState().state).toBe('available');
  });

  it.each([
    ['the first draw', 0],
    ['the last defringe draw', 5],
    ['the pack draw', 6],
  ])('a context lost at %s is context-lost, the input untouched, and the lifecycle recovers', (_, draw) => {
    let clock = 1000;
    const { runner, contexts } = install(
      {
        beforeDraw: (n, gl) => {
          if (n === draw) gl.lose();
        },
      },
      () => clock
    );
    const image = fringeImage(8, 7, 4);
    const before = Array.from(image.data);
    const refusal = refusalOf(() => runner.defringe(image.data, 8, 7, DEFAULTS));
    expect(refusal.reason).toBe('context-lost');
    expect(Array.from(image.data)).toEqual(before);
    expect(contexts[0]!.liveBytes()).toBe(0);
    expect(getGpuState().state).toBe('lost');
    expect(getWebGL2FilterRunner()).toBeNull(); // inside the backoff
    clock += 2000;
    // A fresh context, whose draws are not sabotaged: the hook was for the first context only.
    contexts.length = 0;
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          const gl = softwareGl();
          contexts.push(gl);
          return gl;
        }
      }
    );
    const again = getWebGL2FilterRunner();
    expect(again).not.toBeNull();
    expect(getGpuState().state).toBe('available');
    expect(differing(again!.defringe(image.data, 8, 7, DEFAULTS), reduceColorFringingInt(image, DEFAULTS))).toBe(0);
  });

  it('a 32-bit integer target the context cannot render to is the one typed refusal gl-error, and nothing leaks', () => {
    const { runner, gl } = install({
      framebufferStatus: (format) =>
        format === SOFT_GL.RG32I ? SOFT_GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT : SOFT_GL.FRAMEBUFFER_COMPLETE,
    });
    const image = fringeImage(5, 5, 5);
    const before = Array.from(image.data);
    const refusal = refusalOf(() => runner.defringe(image.data, 5, 5, DEFAULTS));
    expect(refusal.reason).toBe('gl-error');
    expect(refusal.message).toBe('Framebuffer incomplete (0x8cd6)');
    expect(Array.from(image.data)).toEqual(before);
    expect(gl.liveBytes()).toBe(0);
    expect(getGpuState().state).toBe('available'); // a refused run, not a lost GPU
  });

  it('an allocation the driver refuses (OUT_OF_MEMORY on the flag) is out-of-memory', () => {
    const { runner, gl } = install();
    const original = gl.texImage2D;
    let calls = 0;
    gl.texImage2D = (...args: Parameters<typeof original>) => {
      calls += 1;
      // The Oklab plane (third texture): the driver flags OUT_OF_MEMORY and allocates nothing.
      if (calls === 3) {
        gl.getError = (() => {
          let once = true;
          return () => (once ? ((once = false), SOFT_GL.OUT_OF_MEMORY) : SOFT_GL.NO_ERROR);
        })();
        return;
      }
      original(...args);
    };
    const oomImage = fringeImage(4, 4, 1);
    const oomBefore = Array.from(oomImage.data);
    const refusal = refusalOf(() => runner.defringe(oomImage.data, 4, 4, DEFAULTS));
    expect(refusal.reason).toBe('out-of-memory');
    expect(Array.from(oomImage.data)).toEqual(oomBefore);
  });

  it('a program the driver refuses is compile, with its log, before any texture', () => {
    installCanvas(() => fakeGl({ compiles: false, maxTextureSize: 64 }));
    resetWebGL2FilterRunnerForTests();
    const runner = getWebGL2FilterRunner()!;
    const refusal = refusalOf(() => runner.defringe(new Uint8ClampedArray(16), 2, 2, DEFAULTS));
    expect(refusal.reason).toBe('compile');
    expect(refusal.message).toContain('forced compile failure');
  });

  it('an invalid parameter or raster is the oracle RangeError, before any GPU work', () => {
    const { runner, gl } = install();
    const image = fringeImage(3, 3, 1);
    const bad: [Partial<ReduceColorFringingParams>, string][] = [
      [{ purpleAmount: 101 }, 'purpleAmount must be an integer in 0..100, got 101'],
      [{ greenAmount: -1 }, 'greenAmount must be an integer in 0..100, got -1'],
      [{ fringeWidth: 4 }, 'fringeWidth must be an integer in 0..3, got 4'],
      [{ fringeWidth: 1.5 }, 'fringeWidth must be an integer in 0..3, got 1.5'],
      [{ reach: 0 }, 'reach must be an integer in 1..8, got 0'],
      [{ reach: 9 }, 'reach must be an integer in 1..8, got 9'],
      [{ reach: Number.NaN }, 'reach must be an integer in 1..8, got NaN'],
    ];
    for (const [change, message] of bad) {
      const params = { ...DEFAULTS, ...change };
      expect(() => runner.defringe(image.data, 3, 3, params)).toThrow(new RangeError(message));
      expect(() => reduceColorFringingInt(image, params)).toThrow(new RangeError(message));
    }
    expect(() => runner.defringe(image.data, 3, 4, DEFAULTS)).toThrow(RangeError);
    expect(() => runner.defringe(new Uint8ClampedArray(0), 0, 0, DEFAULTS)).toThrow(RangeError);
    expect(gl.counts.createTexture).toBe(0);
  });

  it('reads the parameters once: a getter that changes its answer cannot run unchecked values', () => {
    const { runner } = install();
    let reads = 0;
    const params = {
      purpleAmount: 100,
      greenAmount: 100,
      fringeWidth: 1,
      get reach() {
        reads += 1;
        return reads === 1 ? 4 : 99;
      },
    };
    const image = fringeImage(6, 6, 2);
    expect(differing(runner.defringe(image.data, 6, 6, params), reduceColorFringingInt(image, DEFAULTS))).toBe(0);
    expect(reads).toBe(1);
  });
});
