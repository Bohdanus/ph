import { expect, test } from '../fixtures/extended-test';
import { getWorkspaceCanvas } from '../helpers/canvas-helpers';
import { classifyWebGLRenderer } from '../../src/engine/verification/webgl-renderer-record';
import {
  FILTER_QUALIFY_ENV,
  FILTER_QUALIFY_PROBE_ANNOTATION,
  FILTER_QUALIFY_STRICT,
} from '../../src/engine/verification/filter-qualification';

/**
 * PEWORK-1029: the renderer probe of the filter GPU qualification run. Only `playwright.filters-gpu.config.ts`
 * collects it (the default configuration matches `*.spec.ts` / `*.test.ts`, and this file is `*.qualify.ts`).
 *
 * It records the page's WebGL2 renderer, the browser build and the user agent as one JSON annotation, which
 * `scripts/qualify-filters.mjs local` turns into the receipt's `gpu` and `browser` blocks, and it FAILS the
 * run unless `classifyWebGLRenderer` calls that renderer hardware: a SwiftShader, llvmpipe, virtual or masked
 * renderer cannot qualify anything, so the run must not look green on one.
 */
test('qualification probe: the WebGL2 renderer is a hardware GPU', async ({ page, browser }, testInfo) => {
  if (process.env[FILTER_QUALIFY_ENV] !== FILTER_QUALIFY_STRICT)
    throw new Error('the renderer probe belongs to the qualification run: npm run qualify:filters:local');
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  // The same reads as `readWebGLRendererInput`, inline: a page.evaluate body cannot import app modules.
  const input = await page.evaluate(() => {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
    if (!gl) return { available: false, unmasked: false, vendor: '', renderer: '', maxTextureSize: 0 };
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      available: true,
      unmasked: debug !== null,
      vendor: String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
      renderer: String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
      maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)),
    };
  });
  const userAgent = await page.evaluate(() => navigator.userAgent);
  const headless = (testInfo.project.use as { headless?: boolean }).headless !== false;
  testInfo.annotations.push({
    type: FILTER_QUALIFY_PROBE_ANNOTATION,
    description: JSON.stringify({ ...input, browserVersion: browser.version(), userAgent, headless }),
  });
  const record = classifyWebGLRenderer(input);
  console.log(`[qualify:filters] renderer ${record.kind} (${record.basis}): ${record.renderer}`);
  expect(record.kind, `the WebGL2 renderer must be a hardware GPU: ${record.renderer || '(none)'}`).toBe('hardware');
});
