import { expect, test } from '../fixtures/extended-test';
import { getWorkspaceCanvas } from '../helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from '../helpers/timeouts';

/**
 * PEWORK-2203: deliberately isolated candidate shader qualification, not an activated filter.
 * A software renderer is useful byte evidence but is not native GPU latency, capacity, admission
 * or retirement qualification. No production runner is acquired by this fixture.
 */
const HARNESS = '/src/filters/__tests__/webgl2-box-blur-proof-harness.ts';
const CASES = '/src/filters/__tests__/box-blur-gpu-proof-fixtures.ts';
const CPU = '/src/filters/box-blur.ts';
const CONTRACT = '/src/filters/filter-contract.ts';
const PLAN = '/src/filters/__tests__/webgl2-box-blur-proof-shaders.ts';

test.describe('dormant WebGL2 Box Blur (PEWORK-2203)', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('two integer passes + existing pack equal CPU bytes and account for live textures', async ({ page }) => {
    const result = await page.evaluate(
      async ({ harnessUrl, casesUrl, cpuUrl, contractUrl, planUrl }) => {
        const { runBoxBlurProof } = (await import(
          /* @vite-ignore */ harnessUrl
        )) as typeof import('../../src/filters/__tests__/webgl2-box-blur-proof-harness.ts');
        const { boxBlurProofCases } = (await import(
          /* @vite-ignore */ casesUrl
        )) as typeof import('../../src/filters/__tests__/box-blur-gpu-proof-fixtures.ts');
        const { boxBlur } = (await import(/* @vite-ignore */ cpuUrl)) as typeof import('../../src/filters/box-blur.ts');
        const { applyFilterStackV2, readStoredFilterStack, runFilterCpu } = (await import(
          /* @vite-ignore */ contractUrl
        )) as typeof import('../../src/filters/filter-contract.ts');
        const { estimateBoxBlurGpu } = (await import(
          /* @vite-ignore */ planUrl
        )) as typeof import('../../src/filters/__tests__/webgl2-box-blur-proof-shaders.ts');

        const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
        if (!gl) return { available: false as const };
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        const renderer = String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
        const cases = boxBlurProofCases();
        const differences = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
          if (a.length !== b.length) return -1;
          return a.reduce((n, value, i) => n + (value === b[i] ? 0 : 1), 0);
        };
        const outcomes = cases.map(({ name, image, radius }) => {
          const before = image.data.slice();
          const actual = runBoxBlurProof(gl, image, radius);
          const plan = estimateBoxBlurGpu(image.width, image.height, radius);
          return {
            name,
            mismatches: differences(actual.data, boxBlur(image, radius).data),
            unchanged: differences(before, image.data) === 0,
            bytesMatch: actual.textureBytes === plan.gpuTextureBytes && actual.readbackBytes === plan.readbackBytes,
          };
        });
        const { image, radius } = cases.find(({ name }) => name === 'selection endpoints and partial alpha')!;
        const mask = Uint8Array.from([0, 128, 255]);
        const stack = readStoredFilterStack({
          version: 2,
          edge: 'clamp',
          filters: [{ id: 'box', type: 'blur.box', algo: 1, enabled: true, params: { radius } }],
        });
        if (stack.version !== 2) throw new Error('expected V2 stack');
        let runs = 0;
        const actual = applyFilterStackV2(image.data, image.width, image.height, stack, mask, (_algo, raster) => {
          ++runs;
          return runBoxBlurProof(gl, raster, radius).data;
        });
        const expected = applyFilterStackV2(image.data, image.width, image.height, stack, mask, runFilterCpu);
        return {
          available: true as const,
          renderer,
          outcomes,
          runs,
          selectionMismatches: differences(actual, expected),
          straightBlendDiffers: differences(actual, boxBlur(image, radius, mask).data) > 0,
        };
      },
      { harnessUrl: HARNESS, casesUrl: CASES, cpuUrl: CPU, contractUrl: CONTRACT, planUrl: PLAN }
    );

    expect(result.available, 'WebGL2 is needed for shader proof').toBe(true);
    if (!result.available) return;
    test.info().annotations.push({ type: 'gl-renderer', description: result.renderer });
    expect(result.outcomes).toHaveLength(32);
    for (const outcome of result.outcomes) {
      expect(outcome.mismatches, outcome.name).toBe(0);
      expect(outcome.unchanged, outcome.name).toBe(true);
      expect(outcome.bytesMatch, outcome.name).toBe(true);
    }
    expect(result.runs).toBe(1);
    expect(result.selectionMismatches).toBe(0);
    expect(result.straightBlendDiffers).toBe(true);
  });

  test('fixture refuses invalid budget/extent before allocation, and lost contexts never return bytes', async ({
    page,
  }) => {
    const result = await page.evaluate(async (harnessUrl) => {
      const { runBoxBlurProof, BoxBlurProofRefused } = (await import(
        /* @vite-ignore */ harnessUrl
      )) as typeof import('../../src/filters/__tests__/webgl2-box-blur-proof-harness.ts');
      const image = { width: 2, height: 1, data: Uint8ClampedArray.from([255, 0, 0, 255, 0, 255, 0, 0]) };
      const outcomes: { name: string; reason: string; created: number; deleted: number; draws: number }[] = [];
      const scenario = (name: string, action: (gl: WebGL2RenderingContext, draw: () => void) => unknown) => {
        const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
        if (!gl) throw new Error('no WebGL2');
        let created = 0,
          deleted = 0,
          draws = 0;
        const create = gl.createTexture.bind(gl);
        const del = gl.deleteTexture.bind(gl);
        gl.createTexture = () => {
          const value = create();
          if (value) ++created;
          return value;
        };
        gl.deleteTexture = (value) => {
          if (value) ++deleted;
          del(value);
        };
        let reason = 'returned-bytes';
        try {
          action(gl, () => {
            ++draws;
          });
        } catch (error) {
          if (!(error instanceof BoxBlurProofRefused)) throw error;
          reason = error.reason;
        }
        outcomes.push({ name, reason, created, deleted, draws });
      };
      scenario('invalid radius', (gl) => runBoxBlurProof(gl, image, 101));
      scenario('budget', (gl) => runBoxBlurProof(gl, image, 1, { bytes: 63, reads: 100 }));
      scenario('extent limit', (gl) => {
        const get = gl.getParameter.bind(gl);
        gl.getParameter = (key) => (key === gl.MAX_TEXTURE_SIZE ? 1 : get(key));
        return runBoxBlurProof(gl, image, 1);
      });
      scenario('incomplete framebuffer', (gl) => {
        gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
        return runBoxBlurProof(gl, image, 1);
      });
      for (const pass of [0, 1, 3]) {
        scenario(`loss at pass ${pass}`, (gl, draw) => {
          const loss = gl.getExtension('WEBGL_lose_context');
          if (!loss) throw new Error('WEBGL_lose_context unavailable');
          if (pass === 0) loss.loseContext();
          return runBoxBlurProof(gl, image, 1, undefined, (current) => {
            draw();
            if (current === pass) loss.loseContext();
          });
        });
      }
      return outcomes;
    }, HARNESS);
    expect(result).toEqual([
      { name: 'invalid radius', reason: 'invalid-input', created: 0, deleted: 0, draws: 0 },
      { name: 'budget', reason: 'test-budget', created: 0, deleted: 0, draws: 0 },
      { name: 'extent limit', reason: 'texture-limit', created: 0, deleted: 0, draws: 0 },
      { name: 'incomplete framebuffer', reason: 'framebuffer', created: 2, deleted: 2, draws: 0 },
      { name: 'loss at pass 0', reason: 'context-lost', created: 0, deleted: 0, draws: 0 },
      { name: 'loss at pass 1', reason: 'context-lost', created: 2, deleted: 2, draws: 1 },
      { name: 'loss at pass 3', reason: 'context-lost', created: 4, deleted: 4, draws: 3 },
    ]);
  });
});
