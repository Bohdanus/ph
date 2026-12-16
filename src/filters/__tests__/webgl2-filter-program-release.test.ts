import { afterEach, describe, expect, it, vi } from 'vitest';

import { FilterShaderError, getWebGL2FilterRunner, resetWebGL2FilterRunnerForTests } from '../webgl2-filter-runner';
import { getFilterDefinition } from '../filter-registry';
import { runFilterOnGpuOrCpu } from '../../tools/filter';

type Failure = 'vertex-compile' | 'fragment-create' | 'fragment-compile' | 'program-create' | 'link' | null;
type Handle = { kind: string; id: number };

function installContext() {
  let failure: Failure = null;
  let nextId = 0;
  const shaders: Handle[] = [];
  const programs: Handle[] = [];
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    MAX_TEXTURE_SIZE: 5,
    isContextLost: () => false,
    createVertexArray: () => ({}),
    getParameter: () => 16384,
    createShader: vi.fn((type: number) => {
      if (type === 2 && failure === 'fragment-create') return null;
      const shader = { kind: type === 1 ? 'vertex' : 'fragment', id: ++nextId };
      shaders.push(shader);
      return shader;
    }),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(
      (shader: Handle) => !(shader.kind === 'vertex' ? failure === 'vertex-compile' : failure === 'fragment-compile')
    ),
    getShaderInfoLog: () => 'compile log',
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => {
      if (failure === 'program-create') return null;
      const program = { kind: 'program', id: ++nextId };
      programs.push(program);
      return program;
    }),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => failure !== 'link'),
    getProgramInfoLog: () => 'link log',
    deleteProgram: vi.fn(),
    createTexture: vi.fn(),
    createFramebuffer: vi.fn(),
  };
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext(kind: string) {
        return kind === 'webgl2' ? gl : null;
      }
    }
  );
  const runner = getWebGL2FilterRunner()!;
  return { gl, shaders, programs, runner, fail: (stage: Failure) => (failure = stage) };
}

afterEach(() => {
  resetWebGL2FilterRunnerForTests();
  vi.unstubAllGlobals();
});

describe('WebGL filter program ownership', () => {
  it.each([
    ['vertex-compile', 1, 0, 'The full-screen vertex shader did not compile: compile log'],
    ['fragment-create', 1, 0, 'Could not create the registry fragment fragment shader'],
    ['fragment-compile', 2, 0, 'The registry fragment fragment shader did not compile: compile log'],
    ['program-create', 2, 0, 'Could not create the registry fragment program'],
    ['link', 2, 1, 'The registry fragment program did not link: link log'],
  ] as const)('releases all owned objects on %s', (stage, shaderCount, programCount, message) => {
    const f = installContext();
    f.fail(stage);
    for (let attempt = 0; attempt < 3; attempt++) {
      const run = () => f.runner.runFragment(new Uint8ClampedArray(4), 1, 1, 'test');
      let error: unknown;
      try {
        run();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(FilterShaderError);
      expect((error as Error).message).toBe(message);
    }
    expect(f.shaders).toHaveLength(shaderCount * 3);
    expect(f.programs).toHaveLength(programCount * 3);
    const deleted = f.gl.deleteShader.mock.calls.map(([shader]) => shader);
    expect(deleted).toHaveLength(f.shaders.length);
    for (const shader of f.shaders) expect(deleted.filter((item) => item === shader)).toHaveLength(1);
    expect(f.gl.deleteProgram.mock.calls.map(([program]) => program)).toEqual(f.programs);
    expect(f.gl.createTexture).not.toHaveBeenCalled();
    expect(f.gl.createFramebuffer).not.toHaveBeenCalled();
  });

  it('caches only linked programs and permits a retry after failure', () => {
    const f = installContext();
    const existing = f.runner.program('pack');
    f.fail('link');
    expect(() => f.runner.program('fragment:retry')).toThrow('link log');
    expect(f.gl.deleteProgram.mock.calls.map(([program]) => program)).toEqual([f.programs[1]]);
    f.fail(null);
    const retried = f.runner.program('fragment:retry');
    expect(f.runner.program('fragment:retry')).toBe(retried);
    expect(f.runner.program('pack')).toBe(existing);
    expect(f.programs).toHaveLength(3);
    const deleted = f.gl.deleteShader.mock.calls.map(([shader]) => shader);
    expect(deleted).toHaveLength(f.shaders.length);
    for (const shader of f.shaders) expect(deleted.filter((item) => item === shader)).toHaveLength(1);
    expect(f.gl.deleteProgram.mock.calls.map(([program]) => program)).toEqual([f.programs[1]]);
  });

  it('falls back to the CPU reference on a real runner construction failure', () => {
    const f = installContext();
    f.fail('fragment-compile');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const algorithm = getFilterDefinition('adjustment.invert').algorithms[1]!;
      const data = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 128]);
      const original = data.slice();
      const raster = { data, width: 2, height: 1 };
      const result = runFilterOnGpuOrCpu(algorithm, raster, {}, 'clamp');
      expect(result.backend).toBe('cpu');
      expect(result.pixels).toEqual(algorithm.cpu(raster, {}, 'clamp'));
      expect(data).toEqual(original);
      expect(log).toHaveBeenCalledOnce();
      expect(f.gl.createTexture).not.toHaveBeenCalled();
      expect(f.gl.deleteShader).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });
});
