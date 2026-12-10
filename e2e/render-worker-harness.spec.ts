/**
 * PEWORK-86 (PH-07): the render-worker prototype in a real browser Worker, loaded the way the
 * application would load it (`new Worker(new URL(...), { type: 'module' })` through Vite).
 *
 * Nothing in the application imports the prototype, so these tests reach it by importing the
 * module from the dev server inside the page. They check results against the CPU oracle, that
 * the caller's thread keeps running, cancellation, a worker that fails to load, and they record
 * the capability report the worker sees in its own scope.
 */
import { expect, test } from './fixtures/extended-test';

const CLIENT_MODULE = '/src/engine/workers/render-client.ts';
const OPS_MODULE = '/src/engine/backends/cpu/tile-ops.ts';

test.describe('render worker harness (PEWORK-86)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('a real worker computes the oracle result while the page keeps running', async ({ page }) => {
    const result = await page.evaluate(
      async ({ clientUrl, opsUrl }) => {
        const { RenderClient } = await import(/* @vite-ignore */ clientUrl);
        const { applyTileOperationOracle } = await import(/* @vite-ignore */ opsUrl);
        const client = new RenderClient({ sessionId: 'e2e', documentId: 'doc' });
        const ready = await client.start();
        const width = 512;
        const height = 512;
        const pixels = new Float32Array(width * height * 4);
        for (let i = 0; i < pixels.length; i++) pixels[i] = ((i * 7919) % 1000) / 500 - 0.5;
        const tile = { width, height, pixels };
        let ticks = 0;
        const timer = setInterval(() => ticks++, 1);
        const started = performance.now();
        const run = client.execute({ kind: 'gain-rgb', gain: 1.75 }, tile);
        const outcome = await run.done;
        const elapsed = performance.now() - started;
        clearInterval(timer);
        const expected = applyTileOperationOracle({ kind: 'gain-rgb', gain: 1.75 }, tile).pixels;
        let mismatches = 0;
        if (outcome.status === 'done') {
          for (let i = 0; i < expected.length; i++) if (outcome.output.pixels[i] !== expected[i]) mismatches++;
        }
        const stats = client.stats();
        client.dispose();
        return {
          ready,
          status: outcome.status,
          mismatches,
          callerLength: tile.pixels.length,
          ticks,
          elapsed,
          stats,
        };
      },
      { clientUrl: CLIENT_MODULE, opsUrl: OPS_MODULE }
    );
    expect(result.ready).toBe(true);
    expect(result.status).toBe('done');
    expect(result.mismatches).toBe(0);
    // The caller's array was copied, not transferred.
    expect(result.callerLength).toBe(512 * 512 * 4);
    // The page's own timers ran while the worker computed.
    expect(result.ticks).toBeGreaterThan(0);
    expect(result.stats).toMatchObject({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0 });
  });

  test('cancel after the first progress report publishes nothing', async ({ page }) => {
    const outcome = await page.evaluate(async (clientUrl) => {
      const { RenderClient } = await import(/* @vite-ignore */ clientUrl);
      const client = new RenderClient({ sessionId: 'e2e', documentId: 'doc' });
      await client.start();
      const width = 1024;
      const height = 1024;
      const tile = { width, height, pixels: new Float32Array(width * height * 4) };
      let id = '';
      let progressCalls = 0;
      const run = client.execute({ kind: 'invert-rgb' }, tile, () => {
        progressCalls++;
        if (progressCalls === 1) client.cancel(id);
      });
      id = run.operationId;
      const result = await run.done;
      client.dispose();
      return { status: result.status, progressCalls };
    }, CLIENT_MODULE);
    expect(outcome.status).toBe('cancelled');
    // Progress after the cancel request is not passed on.
    expect(outcome.progressCalls).toBe(1);
  });

  test('a worker that fails to load leaves the client failed and refuses work', async ({ page }) => {
    const outcome = await page.evaluate(async (clientUrl) => {
      const { RenderClient } = await import(/* @vite-ignore */ clientUrl);
      const client = new RenderClient({
        sessionId: 'e2e',
        documentId: 'doc',
        startTimeoutMs: 15_000,
        createWorker: () => new Worker('/pework-86-no-such-worker.js', { type: 'module' }),
      });
      const ready = await client.start();
      const run = client.execute({ kind: 'invert-rgb' }, { width: 1, height: 1, pixels: new Float32Array(4) });
      return { ready, state: client.getState(), run: (await run.done).status };
    }, CLIENT_MODULE);
    expect(outcome).toEqual({ ready: false, state: 'failed', run: 'failed' });
  });

  test('records the capability report seen inside the worker', async ({ page }, testInfo) => {
    const report = await page.evaluate(async (clientUrl) => {
      const { RenderClient } = await import(/* @vite-ignore */ clientUrl);
      const client = new RenderClient({ sessionId: 'e2e', documentId: 'doc' });
      await client.start();
      const r = await client.probeCapabilities();
      client.dispose();
      return r;
    }, CLIENT_MODULE);
    expect(report).not.toBeNull();
    expect(report.environment).toBe('worker');
    expect(['absent', 'no-adapter', 'device-failed', 'available']).toContain(report.webgpu.status);
    await testInfo.attach('worker-capability-report.json', {
      body: JSON.stringify({ userAgent: await page.evaluate(() => navigator.userAgent), report }, null, 2),
      contentType: 'application/json',
    });
    console.log(`PEWORK-86 capability report: ${JSON.stringify(report)}`);
  });
});
