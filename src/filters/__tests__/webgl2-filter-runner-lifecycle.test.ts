import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  getGpuState,
  getWebGL2FilterRunner,
  gaussianBlurRgba8Accelerated,
  resetWebGL2FilterRunnerForTests,
  subscribeGpuState,
} from '../webgl2-filter-runner.ts';
import { getFilterDefinition } from '../filter-registry.ts';
import { runFilterAlgorithm, runFilterStackV1OnGpu } from '../gpu-filter-dispatch.ts';
import type { GpuFailureReason, GpuLifecycleSnapshot } from '../gpu-runner-lifecycle.ts';
import { GL, fakeGl, installCanvas, type FakeGl, type FakeOptions } from '../../__tests__/fixtures/fake-webgl2.ts';

/**
 * PEWORK-1027 (audit A1 and A3) on a fake WebGL2 context: the typed refusal for each failure the GPU
 * can have (a lost context, OUT_OF_MEMORY, an incomplete framebuffer, a raster over
 * MAX_TEXTURE_SIZE = 8, a program that does not compile), the CPU oracle never called, a construction
 * failure that is a failed creation and not a throw, a stale GL error drained, the context events,
 * the lazy recompile after a restore, and the creation budget.
 */

const image = (width: number, height: number) =>
  Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 29 + 3) & 255);

const gaussian = getFilterDefinition('blur.gaussian').algorithms[1]!;
const invert = getFilterDefinition('adjustment.invert').algorithms[1]!;
const unsharp = getFilterDefinition('sharpen.unsharp-mask').algorithms[1]!;
const highPass = getFilterDefinition('other.high-pass').algorithms[1]!;
const fringe = getFilterDefinition('other.fringe-reduction').algorithms[1]!;

/** Runs `run` expecting a `FilterGpuUnavailableError`, with every GPU-form oracle watched. */
function refusalOf(run: () => unknown): FilterGpuUnavailableError {
  const oracles = [gaussian, invert, unsharp, highPass, fringe].map((algorithm) => vi.spyOn(algorithm, 'cpu'));
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    return error as FilterGpuUnavailableError;
  } finally {
    for (const oracle of oracles) {
      expect(oracle, 'the CPU oracle is never called').not.toHaveBeenCalled();
      oracle.mockRestore();
    }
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

describe('typed refusals from the runner (audit A1)', () => {
  it('runs on a healthy fake: the GPU path completes and nothing is refused', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    expect(gaussianRun()().backend).toBe('webgl2');
    expect(invertRun()().backend).toBe('webgl2');
    expect(getGpuState()).toMatchObject({ state: 'available', runFailures: 0 });
    expect(gl.calls.createTexture).toBe(gl.calls.deleteTexture);
  });

  it('a context lost before the run is context-lost, and the lifecycle is lost', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    expect(getWebGL2FilterRunner()).not.toBeNull();
    gl.options.lost = true;
    const runner = getWebGL2FilterRunner();
    expect(runner).toBeNull();
    expect(refusalOf(gaussianRun()).reason).toBe('context-lost');
    expect(getGpuState().state).toBe('lost');
  });

  it('a context lost during the run is context-lost, whatever the driver did after', () => {
    const gl = fakeGl({ onDraw: () => (gl.options.lost = true) });
    installCanvas(() => gl);
    expect(refusalOf(gaussianRun()).reason).toBe('context-lost');
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost', lastRunFailure: 'context-lost' });
    expect(gl.calls.createTexture).toBe(gl.calls.deleteTexture);
  });

  it('getError giving OUT_OF_MEMORY after the read is out-of-memory; the GPU stays available', () => {
    const gl = fakeGl({ readPixelsError: GL.OUT_OF_MEMORY });
    installCanvas(() => gl);
    expect(refusalOf(gaussianRun()).reason).toBe('out-of-memory');
    expect(getGpuState()).toMatchObject({ state: 'available', runFailures: 1, lastRunFailure: 'out-of-memory' });
    // The next run, with no new error, goes through.
    gl.options.readPixelsError = null;
    expect(gaussianRun()().backend).toBe('webgl2');
  });

  it('another GL error after the read is gl-error', () => {
    installCanvas(() => fakeGl({ readPixelsError: GL.INVALID_OPERATION }));
    expect(refusalOf(gaussianRun()).reason).toBe('gl-error');
  });

  it('an incomplete framebuffer is gl-error, or out-of-memory when the flag says the allocation failed', () => {
    const gl = fakeGl({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
    installCanvas(() => gl);
    const refusal = refusalOf(invertRun());
    expect(refusal.reason).toBe('gl-error');
    expect(refusal.message).toBe('Framebuffer incomplete (0x8cd6)');
    gl.options.onDraw = null;
    // The texture allocation raised OUT_OF_MEMORY before the framebuffer check failed.
    gl.texImage2D = () => gl.options.errors.push(GL.OUT_OF_MEMORY);
    expect(refusalOf(invertRun()).reason).toBe('out-of-memory');
    expect(gl.calls.createTexture).toBe(gl.calls.deleteTexture);
  });

  it.each([
    [9, 1],
    [1, 9],
  ])('MAX_TEXTURE_SIZE = 8: a %i x %i raster is texture-limit, before any texture exists', (width, height) => {
    const gl = fakeGl({ maxTextureSize: 8 });
    installCanvas(() => gl);
    expect(refusalOf(gaussianRun(width, height)).reason).toBe('texture-limit');
    expect(refusalOf(invertRun(width, height)).reason).toBe('texture-limit');
    expect(
      refusalOf(() => runFilterStackV1OnGpu(image(width, height), width, height, { version: 1, filters: [] }, null))
        .reason
    ).toBe('texture-limit');
    // The runner's own check refuses the same, for a caller that goes straight to it.
    const runner = getWebGL2FilterRunner()!;
    expect(refusalOf(() => runner.gaussianBlur(image(width, height), width, height, 1)).reason).toBe('texture-limit');
    expect(gl.calls.createTexture).toBe(0);
    // 8 x 8 is at the limit and runs.
    expect(gaussianRun(8, 8)().backend).toBe('webgl2');
  });

  it('a program that does not compile is compile, with the driver log', () => {
    installCanvas(() => fakeGl({ compiles: false }));
    const refusal = refusalOf(gaussianRun());
    expect(refusal.reason).toBe('compile');
    expect(refusal.message).toContain('forced compile failure');
    expect(getGpuState().state).toBe('available');
  });

  it('no WebGL2 is no-webgl2 for every GPU-form filter, the oracle never called', () => {
    installCanvas(() => null);
    for (const algorithm of [gaussian, invert, unsharp, highPass, fringe]) {
      expect(
        refusalOf(() =>
          runFilterAlgorithm(
            algorithm,
            { data: image(2, 2), width: 2, height: 2 },
            algorithm === fringe
              ? { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 }
              : { radius: 1, amount: 100, threshold: 0 },
            'clamp'
          )
        ).reason
      ).toBe('no-webgl2');
    }
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'no-webgl2' });
  });

  it('a filter error that is not the GPU’s passes through untyped and is not counted', () => {
    installCanvas(() => fakeGl());
    expect(() =>
      runFilterAlgorithm(gaussian, { data: image(2, 2), width: 3, height: 2 }, { radius: 1 }, 'clamp')
    ).toThrow(RangeError);
    expect(getGpuState().runFailures).toBe(0);
  });
});

describe('gaussianBlurRgba8Accelerated is GPU-only', () => {
  it('returns the GPU result with no fallback reason, or refuses; never the CPU', () => {
    installCanvas(() => fakeGl());
    const done = gaussianBlurRgba8Accelerated(image(3, 3), 3, 3, 1);
    expect(done.backend).toBe('webgl2');
    expect(done.fallbackReason).toBeNull();
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(image(9, 1), 9, 1, 1)).reason).toBe('texture-limit');
  });

  it('refuses where WebGL2 is missing, and still reports an invalid radius or raster as a RangeError', () => {
    installCanvas(() => null);
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(image(5, 4), 5, 4, 2)).reason).toBe('no-webgl2');
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(16), 2, 2, 65)).toThrow(RangeError);
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(15), 2, 2, 1)).toThrow(RangeError);
  });
});

describe('the runner lifecycle wiring (audit A3)', () => {
  it('a construction failure is a failed creation, never a throw: lost at creation, then a retry', () => {
    let attempt = 0;
    installCanvas(() => {
      attempt += 1;
      return attempt === 1 ? fakeGl({ vertexArray: false, lost: true }) : fakeGl();
    });
    expect(() => getWebGL2FilterRunner()).not.toThrow();
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost' });
    // Within the backoff nothing is tried; after it, a fresh context.
    now += 1_999;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(attempt).toBe(1);
    now += 1;
    expect(getWebGL2FilterRunner()).not.toBeNull();
    expect(attempt).toBe(2);
    expect(getGpuState().state).toBe('available');
  });

  it('a context that is lost from its creation is a failed creation, even when its calls still answer', () => {
    installCanvas(() => fakeGl({ lost: true, vertexArray: true }));
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost', creations: [], failedCreations: 1 });
  });

  it('a construction failure on a live context is gl-error', () => {
    installCanvas(() => fakeGl({ vertexArray: false }));
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'gl-error' });
  });

  it('no WebGL2 at first use blocks: getContext is not asked again', () => {
    const canvases = installCanvas(() => null);
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(canvases).toHaveLength(1);
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'no-webgl2' });
  });

  it('a getContext that throws blocks the same way', () => {
    installCanvas(() => 'throw');
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'no-webgl2' });
  });

  it('a getContext that returns null after a context existed is a lost GPU, retried within the budget', () => {
    let attempt = 0;
    installCanvas(() => {
      attempt += 1;
      return attempt === 2 ? null : fakeGl();
    });
    const first = getWebGL2FilterRunner();
    expect(first).not.toBeNull();
    (first as unknown as { gl: FakeGl }).gl.options.lost = true;
    // Seen lost now; the retry waits 2 s from here.
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(attempt).toBe(1);
    now += 1_999;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(attempt).toBe(1);
    now += 1;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(attempt).toBe(2);
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost' });
    now += 2_000;
    expect(getWebGL2FilterRunner()).not.toBeNull();
    expect(attempt).toBe(3);
  });

  it('creates no more than 3 contexts per window, then stays blocked even after the window', () => {
    const contexts: FakeGl[] = [];
    installCanvas(() => {
      const gl = fakeGl();
      contexts.push(gl);
      return gl;
    });
    for (let loss = 0; loss < 6; loss++) {
      now += 2_500;
      getWebGL2FilterRunner();
      contexts.at(-1)!.options.lost = true;
    }
    expect(contexts).toHaveLength(3);
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'context-lost' });
    now += 10 * 60_000;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(contexts).toHaveLength(3);
  });

  it('losses spread wider than the window keep recovering', () => {
    const contexts: FakeGl[] = [];
    installCanvas(() => {
      const gl = fakeGl();
      contexts.push(gl);
      return gl;
    });
    for (let loss = 0; loss < 6; loss++) {
      now += 30_001;
      expect(getWebGL2FilterRunner(), `creation ${loss + 1}`).not.toBeNull();
      contexts.at(-1)!.options.lost = true;
      expect(getWebGL2FilterRunner(), 'seen lost').toBeNull();
    }
    expect(contexts).toHaveLength(6);
  });

  it('listens for webglcontextlost, calling preventDefault so the browser may restore it', () => {
    const gl = fakeGl();
    const canvases = installCanvas(() => gl);
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const lostEvent = canvases[0]!.fire('webglcontextlost');
    expect(lostEvent.preventDefault).toHaveBeenCalledOnce();
    expect(getGpuState().state).toBe('lost');
  });

  it('after webglcontextrestored the runner is reused: vertex array rebuilt, programs compiled again lazily', () => {
    const gl = fakeGl();
    const canvases = installCanvas(() => gl);
    const runner = getWebGL2FilterRunner()!;
    gaussianRun()();
    const shadersBefore = gl.calls.createShader;
    expect(shadersBefore).toBeGreaterThan(0);
    gaussianRun()();
    expect(gl.calls.createShader, 'programs are cached while the context lives').toBe(shadersBefore);

    gl.options.lost = true;
    canvases[0]!.fire('webglcontextlost');
    gl.options.lost = false;
    canvases[0]!.fire('webglcontextrestored');
    expect(getGpuState().state).toBe('restoring');
    // Nothing is compiled until a run needs it.
    expect(gl.calls.createShader).toBe(shadersBefore);

    expect(getWebGL2FilterRunner()).toBe(runner);
    expect(getGpuState().state).toBe('available');
    expect(gl.calls.createVertexArray).toBe(2);
    expect(gl.calls.createShader).toBe(shadersBefore);
    expect(gaussianRun()().backend).toBe('webgl2');
    expect(gl.calls.createShader).toBe(2 * shadersBefore);
    expect(canvases).toHaveLength(1);
  });

  it('a GPU gone for ten seconds comes back: failed attempts back off and do not spend the budget', () => {
    let gpuDown = false;
    let attempts = 0;
    const contexts: FakeGl[] = [];
    installCanvas(() => {
      attempts += 1;
      if (gpuDown) return null;
      const gl = fakeGl();
      contexts.push(gl);
      return gl;
    });
    expect(getWebGL2FilterRunner()).not.toBeNull();
    gpuDown = true;
    contexts[0]!.options.lost = true;
    // Seen lost at 0 (the loss event, or the next request); the backoff runs from here.
    expect(getWebGL2FilterRunner()).toBeNull();
    // The app keeps asking, every 100 ms, for 30 s; the GPU is back at 10 s.
    const created: number[] = [];
    for (let t = 100; t <= 30_000; t += 100) {
      now = t;
      if (t === 10_000) gpuDown = false;
      const before = attempts;
      if (getWebGL2FilterRunner() && attempts > before) created.push(t);
    }
    // Attempts at 2, 4, 8 s failed (backoff 2, 2, 4 s, then 8 s); the one at 16 s succeeded.
    expect(attempts).toBe(5);
    expect(created).toEqual([16_000]);
    expect(getGpuState()).toMatchObject({ state: 'available', failedCreations: 0, creations: [0, 16_000] });
  });

  it('a GPU that never comes back blocks after eight failed attempts in a row', () => {
    let attempts = 0;
    const first = fakeGl();
    installCanvas(() => {
      attempts += 1;
      return attempts === 1 ? first : null;
    });
    expect(getWebGL2FilterRunner()).not.toBeNull();
    first.options.lost = true;
    for (let t = 0; t <= 600_000 && getGpuState().state !== 'blocked'; t += 1_000) {
      now = t;
      getWebGL2FilterRunner();
    }
    expect(attempts).toBe(9);
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'context-lost', failedCreations: 8 });
  });

  it('a context lost after the runner was handed out is context-lost, not a texture limit of null', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    expect(getWebGL2FilterRunner()).not.toBeNull();
    // A lost context answers getParameter with null; the dispatcher must not compare sizes with it.
    const runner = getWebGL2FilterRunner()!;
    vi.spyOn(runner, 'contextLost', 'get').mockReturnValue(false);
    gl.options.maxTextureSize = null as unknown as number;
    const refusal = refusalOf(gaussianRun());
    expect(refusal.reason).toBe('context-lost');
    expect(getGpuState()).toMatchObject({ runFailures: 1, lastRunFailure: 'context-lost' });
    // And when the runner says it is lost, the same.
    vi.restoreAllMocks();
    gl.options.lost = true;
    expect(refusalOf(() => runFilterStackV1OnGpu(image(2, 2), 2, 2, { version: 1, filters: [] }, null)).reason).toBe(
      'context-lost'
    );
  });

  it('gives a dropped context back to the browser, and one that failed to build, but never a lost one', () => {
    const contexts: FakeGl[] = [];
    let next: Partial<FakeOptions> = { vertexArray: false };
    installCanvas(() => {
      const gl = fakeGl(next);
      contexts.push(gl);
      return gl;
    });
    // A construction failure on a live context: released at once.
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(contexts[0]!.calls.loseContext).toBe(1);
    // A context lost from the start: already gone, nothing to release.
    next = { lost: true };
    now += 2_000;
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(contexts[1]!.calls.loseContext).toBe(0);
    // A healthy one, dropped by the test reset: released, and its own loss event is not news.
    next = {};
    now += 4_000;
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const seen: string[] = [];
    const unsubscribe = subscribeGpuState((snapshot) => seen.push(snapshot.state));
    resetWebGL2FilterRunnerForTests({ now: () => now });
    expect(contexts[2]!.calls.loseContext).toBe(1);
    expect(seen).toEqual(['unknown']);
    unsubscribe();
  });

  it('ignores the events of a canvas it has replaced', () => {
    const contexts: FakeGl[] = [];
    const canvases = installCanvas(() => {
      const gl = fakeGl();
      contexts.push(gl);
      return gl;
    });
    getWebGL2FilterRunner();
    contexts[0]!.options.lost = true;
    expect(getWebGL2FilterRunner()).toBeNull();
    now += 2_000;
    expect(getWebGL2FilterRunner()).not.toBeNull();
    expect(canvases).toHaveLength(2);
    // The old canvas was detached; its restore is not the current context's.
    expect(canvases[0]!.listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
    canvases[0]!.fire('webglcontextrestored');
    expect(getGpuState().state).toBe('available');
  });

  it('drains a stale error flag at the start of a run, so a healthy run is not blamed for it', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    getWebGL2FilterRunner();
    // An earlier failed run left INVALID_OPERATION on the flag.
    gl.options.errors.push(GL.INVALID_OPERATION);
    expect(gaussianRun()().backend).toBe('webgl2');
    expect(getGpuState().runFailures).toBe(0);
  });

  it('a stale OUT_OF_MEMORY is not benign: the next run is refused before allocating, and the one after goes through', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    getWebGL2FilterRunner();
    gl.options.errors.push(GL.INVALID_OPERATION, GL.OUT_OF_MEMORY);

    expect(refusalOf(gaussianRun()).reason).toBe('out-of-memory');
    expect(gl.calls.createTexture).toBe(0);
    expect(gaussianRun()().backend).toBe('webgl2');
  });

  it('a stale flag drain is bounded: a context that always reports an error cannot hang the run', () => {
    const gl = fakeGl();
    installCanvas(() => gl);
    getWebGL2FilterRunner();
    gl.getError = () => GL.INVALID_OPERATION;
    expect(refusalOf(gaussianRun()).reason).toBe('gl-error');
  });

  it('tells subscribers of every state change, and stops when unsubscribed', () => {
    const gl = fakeGl();
    const canvases = installCanvas(() => gl);
    const seen: GpuLifecycleSnapshot['state'][] = [];
    const unsubscribe = subscribeGpuState((snapshot) => seen.push(snapshot.state));
    getWebGL2FilterRunner();
    gl.options.lost = true;
    canvases[0]!.fire('webglcontextlost');
    gl.options.lost = false;
    canvases[0]!.fire('webglcontextrestored');
    getWebGL2FilterRunner();
    unsubscribe();
    resetWebGL2FilterRunnerForTests();
    expect(seen).toEqual(['available', 'lost', 'restoring', 'available']);
  });

  it.each<[string, Partial<FakeOptions>, GpuFailureReason]>([
    ['a loss mid-run', {}, 'context-lost'],
    ['OUT_OF_MEMORY', { readPixelsError: GL.OUT_OF_MEMORY }, 'out-of-memory'],
    ['a compile failure', { compiles: false }, 'compile'],
    ['an incomplete framebuffer', { framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT }, 'gl-error'],
  ])('%s is reported to the lifecycle exactly once', (_label, options, reason) => {
    const gl = fakeGl(options);
    installCanvas(() => gl);
    if (reason === 'context-lost') gl.options.onDraw = () => (gl.options.lost = true);
    refusalOf(gaussianRun());
    expect(getGpuState()).toMatchObject({ runFailures: 1, lastRunFailure: reason });
  });
});
