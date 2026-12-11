import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-244 (FLT-05b): the WebGL2 Gaussian passes in `src/filters/webgl2-filter-runner.ts` on a
 * real GPU driver, byte for byte against the CPU reference `src/filters/gaussian.ts`, and the CPU
 * fallback in every case the card names. The GL backend is recorded as an annotation
 * (`gl-renderer`), because a result on software GL says nothing about a hardware driver, and the
 * reverse.
 *
 * Unit tests (`src/filters/__tests__/webgl2-gaussian.test.ts`) pin the shader text and its
 * arithmetic in JavaScript; only this file runs the shaders.
 */

const RUNNER_URL = '/src/filters/webgl2-filter-runner.ts';
const GAUSSIAN_URL = '/src/filters/gaussian.ts';
const REGISTRY_URL = '/src/filters/filter-registry.ts';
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
      async ({ runnerUrl, registryUrl, stackUrl }) => {
        const runnerModule = (await import(
          /* @vite-ignore */ runnerUrl
        )) as typeof import('../src/filters/webgl2-filter-runner.ts');
        const { getFilterDefinition } = (await import(
          /* @vite-ignore */ registryUrl
        )) as typeof import('../src/filters/filter-registry.ts');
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

        const gaussianDefinition = getFilterDefinition('blur.gaussian');
        const gpuPlan = gaussianDefinition.algorithms[1].gpu;
        if (!gpuPlan || !('kind' in gpuPlan) || gpuPlan.kind !== 'multi-pass') {
          throw new Error('Gaussian registry has no multi-pass GPU plan');
        }
        const outcomes = cases.map(({ name, width, height, radius, src }) => {
          const before = Array.from(src);
          const gpu = runner.gaussianBlur(src, width, height, radius);
          const cpu = gaussianDefinition.algorithms[1].cpu({ width, height, data: src }, { radius }, 'clamp');
          let mismatches = 0;
          for (let i = 0; i < cpu.length; i++) if (gpu[i] !== cpu[i]) mismatches++;
          const unchanged = before.every((value, i) => src[i] === value);
          return {
            name,
            mismatches,
            unchanged,
            backend: gpuPlan.backend,
            gpu: name.startsWith('zero') ? Array.from(gpu) : null,
          };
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
      { runnerUrl: RUNNER_URL, registryUrl: REGISTRY_URL, stackUrl: STACK_URL }
    );

    expect(result.available, 'this Chrome exposes WebGL2 to OffscreenCanvas').toBe(true);
    if (!result.available) return;
    expect(result.outcomes.length).toBeGreaterThan(40);
    for (const outcome of result.outcomes) {
      expect(outcome.mismatches, `${outcome.name}: GPU bytes equal the CPU reference`).toBe(0);
      expect(outcome.unchanged, `${outcome.name}: the input is not mutated`).toBe(true);
      expect(outcome.backend, `${outcome.name}: GPU backend is named`).toBe('webgl2');
    }
    expect(result.outcomes.find((o) => o.name === 'zero alpha, D > 0')?.gpu).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
    expect(result.outcomes.find((o) => o.name === 'zero alpha, D = 0 control')?.gpu).toEqual([9, 8, 7, 0, 9, 8, 7, 0]);
    expect(result.invertMismatches).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(result.backend).toBe('webgl2');
    expect(result.fallbackReason).toBeNull();
  });

  test('falls back to the CPU from the original input: no WebGL2, too large, context lost mid-run', async ({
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
        const check = (label: string, width: number, height: number, radius: number) => {
          const src = image(width, height);
          const before = src.slice();
          const outcome = runnerModule.gaussianBlurRgba8Accelerated(src, width, height, radius);
          const cpu = gaussianBlurRgba8(before, width, height, radius);
          return {
            label,
            backend: outcome.backend,
            reason: outcome.fallbackReason,
            equal: cpu.every((value, i) => outcome.pixels[i] === value),
            inputUntouched: before.every((value, i) => src[i] === value),
          };
        };
        const outcomes = [];

        // WebGL2 missing.
        const originalGetContext = OffscreenCanvas.prototype.getContext;
        runnerModule.resetWebGL2FilterRunnerForTests();
        OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, kind: string, ...rest: unknown[]) {
          if (kind === 'webgl2') return null;
          return (originalGetContext as (...args: unknown[]) => unknown).call(this, kind, ...rest);
        } as typeof OffscreenCanvas.prototype.getContext;
        try {
          outcomes.push(check('no WebGL2', 23, 17, 3));
        } finally {
          OffscreenCanvas.prototype.getContext = originalGetContext;
          runnerModule.resetWebGL2FilterRunnerForTests();
        }

        // Over MAX_TEXTURE_SIZE: one row one pixel wider than the limit.
        const runner = runnerModule.getWebGL2FilterRunner();
        if (!runner) return { available: false as const };
        outcomes.push(check('wider than MAX_TEXTURE_SIZE', runner.maxTextureSize + 1, 1, 2));

        // Context lost during the run: the first draw loses the context, then draws.
        const proto = WebGL2RenderingContext.prototype;
        const originalDraw = proto.drawArrays;
        let lost = 0;
        proto.drawArrays = function (this: WebGL2RenderingContext, ...args: Parameters<typeof originalDraw>) {
          if (lost === 0) {
            lost++;
            this.getExtension('WEBGL_lose_context')?.loseContext();
          }
          return originalDraw.apply(this, args);
        };
        let invertError = '';
        try {
          outcomes.push(check('context lost mid-run', 31, 29, 5));
          // The Invert path throws the same error class, which `filter.ts` turns into its CPU fallback.
          lost = 0;
          const invertRunner = runnerModule.getWebGL2FilterRunner();
          try {
            invertRunner?.run(
              image(4, 4),
              4,
              4,
              {
                version: 1,
                filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }],
              },
              null
            );
          } catch (error) {
            invertError = error instanceof runnerModule.FilterShaderError ? error.message : `other: ${String(error)}`;
          }
        } finally {
          proto.drawArrays = originalDraw;
        }

        // And afterwards a fresh context runs on the GPU again.
        outcomes.push(check('after the loss', 19, 11, 2));
        return { available: true as const, outcomes, lost, invertError };
      },
      { runnerUrl: RUNNER_URL, gaussianUrl: GAUSSIAN_URL }
    );

    expect(result.available).toBe(true);
    if (!result.available) return;
    const [missing, tooLarge, lostMidRun, after] = result.outcomes;
    for (const outcome of result.outcomes) {
      expect(outcome.equal, `${outcome.label}: the CPU reference bytes`).toBe(true);
      expect(outcome.inputUntouched, `${outcome.label}: the input is untouched`).toBe(true);
    }
    expect(missing).toMatchObject({ backend: 'cpu', reason: 'WebGL2 is not available' });
    expect(tooLarge?.backend).toBe('cpu');
    expect(tooLarge?.reason).toContain("exceeds this GPU's texture size");
    expect(lostMidRun?.backend).toBe('cpu');
    expect(lostMidRun?.reason).toContain('lost');
    expect(result.invertError).toContain('lost');
    expect(after).toMatchObject({ backend: 'webgl2', reason: null });
  });
});
