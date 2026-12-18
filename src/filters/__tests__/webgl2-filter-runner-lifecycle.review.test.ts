import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  gaussianBlurRgba8Accelerated,
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../webgl2-filter-runner.ts';
import { getFilterDefinition } from '../filter-registry.ts';
import { runFilterAlgorithm } from '../gpu-filter-dispatch.ts';
import type { GpuFailureReason } from '../gpu-runner-lifecycle.ts';
import { GL, fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';

/**
 * Review of PEWORK-1027 (non-author): failure classification and lifecycle wiring that
 * webgl2-filter-runner-lifecycle.test.ts leaves unpinned. Same helpers as that file.
 */

const image = (width: number, height: number) =>
  Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 29 + 3) & 255);
const gaussian = getFilterDefinition('blur.gaussian').algorithms[1]!;
const invert = getFilterDefinition('adjustment.invert').algorithms[1]!;

function refusalOf(run: () => unknown): FilterGpuUnavailableError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    return error as FilterGpuUnavailableError;
  }
  throw new Error('expected a FilterGpuUnavailableError, and the run returned');
}
const gaussianRun =
  (width = 4, height = 3) =>
  () =>
    runFilterAlgorithm(gaussian, { data: image(width, height), width, height }, { radius: 1 }, 'clamp');
const invertRun =
  (width = 4, height = 3) =>
  () =>
    runFilterAlgorithm(invert, { data: image(width, height), width, height }, {}, 'clamp');

let now = 0;
beforeEach(() => {
  now = 0;
  resetWebGL2FilterRunnerForTests({ now: () => now });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetWebGL2FilterRunnerForTests();
});

describe('review: failure classification', () => {
  it('a loss that makes the next call fail some other way (an incomplete framebuffer) is still context-lost', () => {
    const gl = fakeGl();
    gl.texImage2D = () => {
      gl.options.lost = true;
    };
    gl.checkFramebufferStatus = () =>
      gl.options.lost ? GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT : GL.FRAMEBUFFER_COMPLETE;
    installCanvas(() => gl);
    expect(refusalOf(invertRun()).reason).toBe('context-lost');
    expect(getGpuState()).toMatchObject({ state: 'lost', lastRunFailure: 'context-lost', runFailures: 1 });
  });

  it('an error that is not the GPU’s passes through untyped and uncounted; with a lost context it is context-lost', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    gl.texImage2D = () => {
      throw new TypeError('a bug in the filter, not the GPU');
    };
    expect(() => invertRun()()).toThrow(TypeError);
    expect(getGpuState().runFailures).toBe(0);
    gl.texImage2D = () => {
      gl.options.lost = true;
      throw new TypeError('thrown after the loss');
    };
    expect(refusalOf(invertRun()).reason).toBe('context-lost');
  });

  it('a texture-limit refusal is counted as a failed run and names itself', () => {
    installCanvas(() => fakeGl({ maxTextureSize: 8 }));
    const refusal = refusalOf(gaussianRun(9, 1));
    expect(refusal.reason).toBe('texture-limit');
    expect(refusal.name).toBe('FilterGpuUnavailableError');
    expect(getGpuState()).toMatchObject({ state: 'available', runFailures: 1, lastRunFailure: 'texture-limit' });
  });

  it('a held runner on a lost context refuses before it compiles or allocates anything', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    const runner = getWebGL2FilterRunner()!;
    gl.options.lost = true;
    expect(refusalOf(() => runner.gaussianBlur(image(3, 3), 3, 3, 1)).reason).toBe('context-lost');
    expect(gl.calls.createShader).toBe(0);
    expect(gl.calls.createTexture).toBe(0);
    expect(getGpuState()).toMatchObject({ state: 'lost', runFailures: 1, lastRunFailure: 'context-lost' });
  });

  it.each([[null], [0], [Number.NaN]])(
    'a texture limit that reads %s is a lost context, nothing allocated',
    (limit) => {
      const gl = fakeGl();
      installCanvas(() => gl);
      const runner = getWebGL2FilterRunner()!;
      gl.options.maxTextureSize = limit as number;
      expect(refusalOf(() => runner.gaussianBlur(image(3, 3), 3, 3, 1)).reason).toBe('context-lost');
      expect(gl.calls.createTexture).toBe(0);
    }
  );

  it.each<[string, (gl: FakeGl) => void, GpuFailureReason]>([
    ['createShader gives null: compile', (gl) => void (gl.createShader = (() => null) as never), 'compile'],
    ['createProgram gives null: compile', (gl) => void (gl.createProgram = (() => null) as never), 'compile'],
    ['a program that does not link: compile', (gl) => void (gl.getProgramParameter = () => false), 'compile'],
    ['createTexture gives null: gl-error', (gl) => void (gl.createTexture = (() => null) as never), 'gl-error'],
    ['createFramebuffer gives null: gl-error', (gl) => void (gl.createFramebuffer = (() => null) as never), 'gl-error'],
  ])('%s', (_label, breakGl, reason) => {
    const gl = fakeGl();
    breakGl(gl);
    installCanvas(() => gl);
    expect(refusalOf(invertRun()).reason).toBe(reason);
    expect(getGpuState().lastRunFailure).toBe(reason);
  });

  it.each([
    [0, 3],
    [3, 0],
    [2.5, 2],
  ])('a %s x %s raster is a RangeError from the runner, not a GL run', (width, height) => {
    const gl = fakeGl();
    installCanvas(() => gl);
    const runner = getWebGL2FilterRunner()!;
    expect(() => runner.gaussianBlur(new Uint8ClampedArray(Math.max(0, width * height * 4)), width, height, 1)).toThrow(
      RangeError
    );
    expect(gl.calls.createTexture).toBe(0);
    expect(getGpuState().runFailures).toBe(0);
  });

  it('a context that cannot answer isContextLost is lost to the runner', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    const runner = getWebGL2FilterRunner()!;
    expect(runner.contextLost).toBe(false);
    gl.isContextLost = () => {
      throw new Error('the context is gone');
    };
    expect(runner.contextLost).toBe(true);
  });
});

describe('review: lifecycle wiring', () => {
  it('a rebuild after a restore that fails is a failed creation: context-lost if it lost the context again, else gl-error', () => {
    for (const [loseOnRebuild, expected] of [
      [true, 'context-lost'],
      [false, 'gl-error'],
    ] as const) {
      resetWebGL2FilterRunnerForTests({ now: () => now });
      const gl = fakeGl();
      const canvases = installCanvas(() => gl);
      expect(getWebGL2FilterRunner()).not.toBeNull();
      gl.options.lost = true;
      canvases[0]!.fire('webglcontextlost');
      gl.options.lost = false;
      canvases[0]!.fire('webglcontextrestored');
      gl.createVertexArray = () => {
        if (loseOnRebuild) gl.options.lost = true;
        return null as never;
      };
      expect(getWebGL2FilterRunner()).toBeNull();
      expect(getGpuState(), expected).toMatchObject({ state: 'lost', reason: expected, failedCreations: 1 });
    }
  });

  it('a construction that loses the context on its way is a failed creation for context-lost', () => {
    const gl = fakeGl();
    gl.createVertexArray = () => {
      gl.options.lost = true;
      return null as never;
    };
    installCanvas(() => gl);
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost', failedCreations: 1 });
  });

  it('a getContext that throws after a context existed is a lost GPU that is retried, not no-webgl2', () => {
    let attempt = 0;
    installCanvas(() => {
      attempt += 1;
      return attempt === 1 ? fakeGl() : 'throw';
    });
    const first = getWebGL2FilterRunner()!;
    (first as unknown as { gl: FakeGl }).gl.options.lost = true;
    expect(getWebGL2FilterRunner()).toBeNull();
    now += 2_000;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(attempt).toBe(2);
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost' });
  });

  it('gaussianBlurRgba8Accelerated checks the raster before it asks the GPU: a bad size is a RangeError even with no GPU', () => {
    installCanvas(() => 'throw');
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(12), 2.5, 2, 1)).toThrow(RangeError);
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(12), 2, 2, 1)).toThrow(RangeError);
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(image(2, 2), 2, 2, 1)).reason).toBe('no-webgl2');
  });

  it('gaussianBlurRgba8Accelerated refuses with the lifecycle’s reason, not always no-webgl2', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    expect(getWebGL2FilterRunner()).not.toBeNull();
    gl.options.lost = true;
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(image(3, 3), 3, 3, 1)).reason).toBe('context-lost');
  });
});
