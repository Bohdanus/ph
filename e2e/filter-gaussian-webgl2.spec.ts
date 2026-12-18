import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-244 (FLT-05b): the WebGL2 Gaussian passes in `src/filters/webgl2-filter-runner.ts` on a
 * real GPU driver, byte for byte against the CPU reference `src/filters/gaussian.ts`, and, since the
 * filters are GPU-only (PEWORK-1027), the typed refusal in every case the card named for the former
 * CPU fallback, then a context the browser restored running again. The GL backend is recorded as
 * an annotation (`gl-renderer`), because a result on software GL says nothing about a hardware
 * driver, and the reverse.
 *
 * Unit tests (`src/filters/__tests__/webgl2-gaussian.test.ts`) pin the shader text and its
 * arithmetic in JavaScript; only this file runs the shaders.
 */

const RUNNER_URL = '/src/filters/webgl2-filter-runner.ts';
const GAUSSIAN_URL = '/src/filters/gaussian.ts';
const STACK_URL = '/src/filters/filter-stack.ts';

async function recordRenderer(page: Page) {
  const renderer = await page.evaluate(() => {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
    if (!gl) return 'no WebGL2';
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  });
  test.info().annotations.push({ type: 'gl-renderer', description: renderer });
  return renderer;
}

test.describe('WebGL2 Gaussian blur (PEWORK-244)', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('the GPU passes equal the CPU reference byte for byte', async ({ page }) => {
    await recordRenderer(page);
    const result = await page.evaluate(
      async ({ runnerUrl, gaussianUrl, stackUrl }) => {
        const runnerModule = (await import(
          /* @vite-ignore */ runnerUrl
        )) as typeof import('../src/filters/webgl2-filter-runner.ts');
        const { gaussianBlurRgba8 } = (await import(
          /* @vite-ignore */ gaussianUrl
        )) as typeof import('../src/filters/gaussian.ts');
        const { applyFilterStackCpu } = (await import(
          /* @vite-ignore */ stackUrl
        )) as typeof import('../src/filters/filter-stack.ts');
        runnerModule.resetWebGL2FilterRunnerForTests();
        const runner = runnerModule.getWebGL2FilterRunner();
        if (!runner) return { available: false as const };

        let seed = 0x2545f491;
        const next = () => {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          return (seed >>> 0) & 0xff;
        };
        // A third of the alphas are 0 and a third below 4, so the D = 0 and alpha-rounds-to-0 paths run.
        const randomImage = (width: number, height: number) =>
          Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => {
            const value = next();
            if (i % 4 !== 3) return value;
            const kind = next() % 3;
            return kind === 0 ? 0 : kind === 1 ? value & 3 : value;
          });
        const rgba = (pixels: number[][]) => Uint8ClampedArray.from(pixels.flat());

        const cases: { name: string; width: number; height: number; radius: number; src: Uint8ClampedArray }[] = [
          {
            name: 'V1 7x1 white dot',
            width: 7,
            height: 1,
            radius: 1,
            src: rgba(Array.from({ length: 7 }, (_, x) => (x === 3 ? [255, 255, 255, 255] : [0, 0, 0, 255]))),
          },
          {
            name: 'V2 transparent green beside opaque red',
            width: 6,
            height: 1,
            radius: 1,
            src: rgba([
              [0, 255, 0, 0],
              [0, 255, 0, 0],
              [0, 255, 0, 0],
              [255, 0, 0, 255],
              [255, 0, 0, 255],
              [255, 0, 0, 255],
            ]),
          },
          ...[4, 64].map((radius) => ({
            name: `V3 5x5 constant r=${radius}`,
            width: 5,
            height: 5,
            radius,
            src: rgba(Array.from({ length: 25 }, () => [37, 200, 5, 91])),
          })),
          {
            name: 'zero alpha, D > 0',
            width: 2,
            height: 1,
            radius: 1,
            src: Uint8ClampedArray.from([0, 255, 0, 0, 255, 0, 0, 1]),
          },
          {
            name: 'zero alpha, D = 0 control',
            width: 2,
            height: 1,
            radius: 1,
            src: Uint8ClampedArray.from([9, 8, 7, 0, 9, 8, 7, 0]),
          },
        ];
        for (const [width, height, radius] of [
          [1, 1, 3],
          [1, 37, 2.5],
          [53, 1, 10],
          [17, 13, 1],
          [31, 7, 0.5],
          [9, 5, 64],
          [6, 11, 20],
          [64, 48, 64],
          [257, 129, 10],
          [1, 300, 64],
          [300, 1, 64],
          [40, 30, 0],
        ]) {
          for (let trial = 0; trial < 3; trial++) {
            cases.push({
              name: `random ${width}x${height} r=${radius} #${trial}`,
              width,
              height,
              radius,
              src: randomImage(width, height),
            });
          }
        }

        const outcomes = cases.map(({ name, width, height, radius, src }) => {
          const before = Array.from(src);
          const gpu = runner.gaussianBlur(src, width, height, radius);
          const cpu = gaussianBlurRgba8(src, width, height, radius);
          let mismatches = 0;
          for (let i = 0; i < cpu.length; i++) if (gpu[i] !== cpu[i]) mismatches++;
          const unchanged = before.every((value, i) => src[i] === value);
          return { name, mismatches, unchanged, gpu: name.startsWith('zero') ? Array.from(gpu) : null };
        });

        // The byte readback keeps Invert identical too: a two-filter stack (pooled targets) with a mask.
        const invertMismatches: number[] = [];
        for (const [width, height] of [
          [3, 2],
          [1, 7],
          [129, 65],
        ]) {
          const src = randomImage(width, height);
          const mask = Uint8Array.from({ length: width * height }, () => next());
          for (const count of [1, 2, 3]) {
            const stack = {
              version: 1 as const,
              filters: Array.from({ length: count }, (_, i) => ({
                id: `f${i}`,
                type: 'adjustment.invert' as const,
                enabled: true,
              })),
            };
            const gpu = runner.run(src, width, height, stack, mask);
            const cpu = new Uint8ClampedArray(src);
            applyFilterStackCpu(cpu, stack, mask);
            invertMismatches.push(cpu.reduce((n, value, i) => n + (gpu[i] === value ? 0 : 1), 0));
          }
        }

        const accelerated = runnerModule.gaussianBlurRgba8Accelerated(randomImage(8, 8), 8, 8, 2);
        return {
          available: true as const,
          outcomes,
          invertMismatches,
          backend: accelerated.backend,
          fallbackReason: accelerated.fallbackReason,
        };
      },
      { runnerUrl: RUNNER_URL, gaussianUrl: GAUSSIAN_URL, stackUrl: STACK_URL }
    );

    expect(result.available, 'this Chrome exposes WebGL2 to OffscreenCanvas').toBe(true);
    if (!result.available) return;
    expect(result.outcomes.length).toBeGreaterThan(40);
    for (const outcome of result.outcomes) {
      expect(outcome.mismatches, `${outcome.name}: GPU bytes equal the CPU reference`).toBe(0);
      expect(outcome.unchanged, `${outcome.name}: the input is not mutated`).toBe(true);
    }
    expect(result.outcomes.find((o) => o.name === 'zero alpha, D > 0')?.gpu).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
    expect(result.outcomes.find((o) => o.name === 'zero alpha, D = 0 control')?.gpu).toEqual([9, 8, 7, 0, 9, 8, 7, 0]);
    expect(result.invertMismatches).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(result.backend).toBe('webgl2');
    expect(result.fallbackReason).toBeNull();
  });

  // PEWORK-1035: GPU-only (PEWORK-1027). With no GPU there is no CPU answer: each case is a typed
  // refusal with its reason, and the input is untouched. Nothing here needs the context restored.
  test('refuses with a typed reason: no WebGL2, too large, context lost at the first and the last draw', async ({
    page,
  }) => {
    await recordRenderer(page);
    const result = await page.evaluate(
      async ({ runnerUrl, gaussianUrl }) => {
        const runnerModule = (await import(
          /* @vite-ignore */ runnerUrl
        )) as typeof import('../src/filters/webgl2-filter-runner.ts');
        const { gaussianBlurRgba8 } = (await import(
          /* @vite-ignore */ gaussianUrl
        )) as typeof import('../src/filters/gaussian.ts');
        const image = (width: number, height: number) =>
          Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 97 + (i >> 2) * 31) & 255);
        const describe = (label: string, error: unknown, before: Uint8ClampedArray, src: Uint8ClampedArray) => ({
          label,
          ran: error === null,
          typed: error instanceof runnerModule.FilterGpuUnavailableError,
          name: error instanceof Error ? error.name : String(error),
          reason: error instanceof runnerModule.FilterGpuUnavailableError ? error.reason : null,
          inputUntouched: before.every((value, i) => src[i] === value),
          state: runnerModule.getGpuState().state,
        });
        const refusal = (label: string, width: number, height: number, radius: number) => {
          const src = image(width, height);
          const before = src.slice();
          let error: unknown = null;
          try {
            runnerModule.gaussianBlurRgba8Accelerated(src, width, height, radius);
          } catch (thrown) {
            error = thrown;
          }
          return describe(label, error, before, src);
        };

        // WebGL2 missing: the first creation fails and the lifecycle blocks.
        const originalGetContext = OffscreenCanvas.prototype.getContext;
        runnerModule.resetWebGL2FilterRunnerForTests();
        OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, kind: string, ...rest: unknown[]) {
          if (kind === 'webgl2') return null;
          return (originalGetContext as (...args: unknown[]) => unknown).call(this, kind, ...rest);
        } as typeof OffscreenCanvas.prototype.getContext;
        let missing;
        try {
          missing = refusal('no WebGL2', 23, 17, 3);
        } finally {
          OffscreenCanvas.prototype.getContext = originalGetContext;
          runnerModule.resetWebGL2FilterRunnerForTests();
        }

        // Over MAX_TEXTURE_SIZE: one row one pixel wider than the limit. Refused before any texture
        // exists, and it is not a loss: the next run, a small one, runs on the GPU.
        const runner = runnerModule.getWebGL2FilterRunner();
        if (!runner) return { available: false as const };
        const tooLarge = refusal('wider than MAX_TEXTURE_SIZE', runner.maxTextureSize + 1, 1, 2);
        const small = image(19, 11);
        const afterTooLargeRun = runnerModule.gaussianBlurRgba8Accelerated(small, 19, 11, 2);
        const oracle = gaussianBlurRgba8(small, 19, 11, 2);
        const afterTooLarge = {
          backend: afterTooLargeRun.backend,
          equal: oracle.every((value, i) => afterTooLargeRun.pixels[i] === value),
        };

        // Context lost during the run: a patched draw loses the context, then draws. The first draw
        // fails the passes after it; the last one (the pack, just before the read-back) leaves a
        // read-back of zeros, which the runner must refuse rather than return.
        const proto = WebGL2RenderingContext.prototype;
        const originalDraw = proto.drawArrays;
        let drawsPerRun = 0;
        proto.drawArrays = function (this: WebGL2RenderingContext, ...args: Parameters<typeof originalDraw>) {
          drawsPerRun++;
          return originalDraw.apply(this, args);
        };
        try {
          runnerModule.gaussianBlurRgba8Accelerated(image(31, 29), 31, 29, 5);
        } finally {
          proto.drawArrays = originalDraw;
        }
        const loseAt = (label: string, at: number) => {
          let draws = 0;
          let lost = false;
          proto.drawArrays = function (this: WebGL2RenderingContext, ...args: Parameters<typeof originalDraw>) {
            draws++;
            if (draws === at) {
              const extension = this.getExtension('WEBGL_lose_context');
              extension?.loseContext();
              lost = extension !== null;
            }
            return originalDraw.apply(this, args);
          };
          try {
            return { ...refusal(label, 31, 29, 5), lost };
          } finally {
            proto.drawArrays = originalDraw;
          }
        };
        const lostAtFirstDraw = loseAt('context lost at the first draw', 1);
        // While it is lost: no runner, the same reason.
        const whileLost = refusal('while the context is lost', 7, 5, 1);
        // The Invert path of the runner it handed out refuses with the same class and reason.
        const invertSrc = image(4, 4);
        const invertBefore = invertSrc.slice();
        let invertError: unknown = null;
        try {
          runner.run(
            invertSrc,
            4,
            4,
            { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] },
            null
          );
        } catch (thrown) {
          invertError = thrown;
        }
        const invertWhileLost = describe('Invert while lost', invertError, invertBefore, invertSrc);
        // A fresh lifecycle and context (no restore), lost at the last draw.
        runnerModule.resetWebGL2FilterRunnerForTests();
        const lostAtLastDraw = loseAt('context lost at the last draw, before the read-back', drawsPerRun);
        runnerModule.resetWebGL2FilterRunnerForTests();
        return {
          available: true as const,
          missing,
          tooLarge,
          afterTooLarge,
          drawsPerRun,
          lostAtFirstDraw,
          lostAtLastDraw,
          whileLost,
          invertWhileLost,
        };
      },
      { runnerUrl: RUNNER_URL, gaussianUrl: GAUSSIAN_URL }
    );

    expect(result.available, 'this Chrome exposes WebGL2 to OffscreenCanvas').toBe(true);
    if (!result.available) return;
    const refusals = [
      result.missing,
      result.tooLarge,
      result.lostAtFirstDraw,
      result.lostAtLastDraw,
      result.whileLost,
      result.invertWhileLost,
    ];
    for (const outcome of refusals) {
      expect(outcome.ran, `${outcome.label}: nothing is returned, the run is refused`).toBe(false);
      expect(outcome.typed, `${outcome.label}: a FilterGpuUnavailableError (got ${outcome.name})`).toBe(true);
      expect(outcome.name, `${outcome.label}: the error's name`).toBe('FilterGpuUnavailableError');
      expect(outcome.inputUntouched, `${outcome.label}: the input is untouched`).toBe(true);
    }
    expect(result.missing).toMatchObject({ reason: 'no-webgl2', state: 'blocked' });
    expect(result.tooLarge).toMatchObject({ reason: 'texture-limit', state: 'available' });
    expect(result.afterTooLarge, 'a texture-limit refusal is not a loss').toEqual({ backend: 'webgl2', equal: true });
    expect(result.drawsPerRun, 'a Gaussian run draws more than once').toBeGreaterThan(1);
    expect(result.lostAtFirstDraw).toMatchObject({ reason: 'context-lost', state: 'lost', lost: true });
    expect(result.lostAtLastDraw).toMatchObject({ reason: 'context-lost', state: 'lost', lost: true });
    expect(result.whileLost).toMatchObject({ reason: 'context-lost', state: 'lost' });
    expect(result.invertWhileLost).toMatchObject({ reason: 'context-lost' });
  });

  // PEWORK-1035: needs a context the browser can restore (`WEBGL_lose_context.restoreContext` and
  // `webglcontextrestored` on an OffscreenCanvas); seen on ANGLE Metal only. Kept apart from the
  // refusals above, so a platform without restore cannot hide them.
  test('a restorable lost context comes back: lost, restoring, available, the same runner, oracle bytes', async ({
    page,
  }) => {
    await recordRenderer(page);
    const result = await page.evaluate(
      async ({ runnerUrl, gaussianUrl }) => {
        const runnerModule = (await import(
          /* @vite-ignore */ runnerUrl
        )) as typeof import('../src/filters/webgl2-filter-runner.ts');
        const { gaussianBlurRgba8 } = (await import(
          /* @vite-ignore */ gaussianUrl
        )) as typeof import('../src/filters/gaussian.ts');
        const image = (width: number, height: number) =>
          Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 97 + (i >> 2) * 31) & 255);
        runnerModule.resetWebGL2FilterRunnerForTests();
        const runner = runnerModule.getWebGL2FilterRunner();
        if (!runner) return { available: false as const };
        const states: string[] = [];
        const unsubscribe = runnerModule.subscribeGpuState((snapshot) => states.push(snapshot.state));

        // The first draw loses the context; the run is refused.
        const proto = WebGL2RenderingContext.prototype;
        const originalDraw = proto.drawArrays;
        const lost: { gl: WebGL2RenderingContext | null; extension: WEBGL_lose_context | null } = {
          gl: null,
          extension: null,
        };
        proto.drawArrays = function (this: WebGL2RenderingContext, ...args: Parameters<typeof originalDraw>) {
          if (!lost.gl) {
            lost.gl = this;
            // Kept: a lost context answers `getExtension` with null, and the restore needs it.
            lost.extension = this.getExtension('WEBGL_lose_context');
            lost.extension?.loseContext();
          }
          return originalDraw.apply(this, args);
        };
        let refusedReason: string | null = null;
        try {
          runnerModule.gaussianBlurRgba8Accelerated(image(31, 29), 31, 29, 5);
        } catch (error) {
          refusedReason = error instanceof runnerModule.FilterGpuUnavailableError ? error.reason : String(error);
        } finally {
          proto.drawArrays = originalDraw;
        }

        const within = (promise: Promise<boolean>) =>
          Promise.race([
            promise,
            new Promise<boolean>((resolve) => {
              setTimeout(() => resolve(false), 5_000);
            }),
          ]);
        const canvas = lost.gl?.canvas as OffscreenCanvas | undefined;
        let lostEvent = false;
        let restoredEvent = false;
        if (canvas && lost.extension) {
          // The loss event is a task queued by the loss: a restore asked before its dispatch has
          // ended (the runner's listener calls `preventDefault`) is ignored, so the next task is awaited.
          lostEvent = await within(
            new Promise((resolve) => {
              canvas.addEventListener('webglcontextlost', () => setTimeout(() => resolve(true), 0), { once: true });
            })
          );
          const restored = new Promise<boolean>((resolve) => {
            canvas.addEventListener('webglcontextrestored', () => resolve(true), { once: true });
          });
          lost.extension.restoreContext();
          restoredEvent = await within(restored);
        }
        const stateOnRestore = runnerModule.getGpuState().state;
        const src = image(19, 11);
        const outcome = runnerModule.gaussianBlurRgba8Accelerated(src, 19, 11, 2);
        const oracle = gaussianBlurRgba8(src, 19, 11, 2);
        // The restored context keeps its runner (rebuilt), rather than a new context replacing it.
        const sameRunner = runnerModule.getWebGL2FilterRunner() === runner;
        unsubscribe();
        return {
          available: true as const,
          lostOnce: lost.extension !== null,
          refusedReason,
          lostEvent,
          restoredEvent,
          stateOnRestore,
          backend: outcome.backend,
          equal: oracle.every((value, i) => outcome.pixels[i] === value),
          sameRunner,
          states,
        };
      },
      { runnerUrl: RUNNER_URL, gaussianUrl: GAUSSIAN_URL }
    );

    expect(result.available, 'this Chrome exposes WebGL2 to OffscreenCanvas').toBe(true);
    if (!result.available) return;
    expect(result.lostOnce, 'the patched draw lost the context').toBe(true);
    expect(result.refusedReason).toBe('context-lost');
    expect(result.lostEvent, 'webglcontextlost fired on the runner canvas').toBe(true);
    expect(result.restoredEvent, 'webglcontextrestored fired on the runner canvas').toBe(true);
    expect(result.stateOnRestore).toBe('restoring');
    expect(result.backend).toBe('webgl2');
    expect(result.equal, 'the restored runner equals the oracle').toBe(true);
    expect(result.sameRunner, 'the restored context keeps its runner').toBe(true);
    // Each change of the GPU state, in order (a repeated report of the same state is folded).
    const changes = result.states.filter((state, i, all) => i === 0 || all[i - 1] !== state);
    expect(changes).toEqual(['lost', 'restoring', 'available']);
  });
});
