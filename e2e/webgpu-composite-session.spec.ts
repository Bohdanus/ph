/**
 * PEWORK-88 slice 3: frame publication and the device-loss path on a real adapter.
 * The device is destroyed from outside the session (between renders and mid-render), which
 * the browser reports through `device.lost`, the same signal as a real loss. Every published
 * frame must equal the CPU reference, and revisions must publish in order.
 * Also records cold (device + pipeline) and warm render times for the latency report.
 */
import { expect, test } from './fixtures/extended-test';
import { WEBGPU_COMPOSITE_SESSION_TEST_TIMEOUT_MS } from './helpers/timeouts';

const MODULES = {
  session: '/src/engine/backends/webgpu/composite-session.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
};

test.describe('WebGPU composite session (PEWORK-88)', () => {
  test.describe.configure({ timeout: WEBGPU_COMPOSITE_SESSION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('frames publish in order and survive device loss, then fall back to the CPU', async ({ page }, testInfo) => {
    const run = await page.evaluate(async (urls) => {
      const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
      if (!(await gpu?.requestAdapter())) return { skipped: 'no WebGPU adapter' };
      const S = await import(/* @vite-ignore */ urls.session);
      const R = await import(/* @vite-ignore */ urls.ref);

      const W = 256;
      const H = 192;
      const TS = 64;
      const grid = { width: W, height: H, tileSize: TS };
      let seed = 3;
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const straight = new Float32Array(W * H * 4);
      for (let i = 0; i < straight.length; i++) straight[i] = i % 4 === 3 ? random() : random() * 2;
      const source = { width: W, height: H, pixels: R.premultiply(straight) };
      const tiles = R.splitIntoTiles(source, TS);
      const store = (tx: number, ty: number) => tiles.get(R.tileKey(tx, ty));

      const devices: GPUDevice[] = [];
      const provider = async () => {
        const adapter = await gpu!.requestAdapter();
        if (!adapter) return null;
        const d = await adapter.requestDevice();
        devices.push(d);
        return d;
      };
      const published: { revision: number; path: string; generation: number }[] = [];
      let mismatchedFrames = 0;
      const session = new S.CompositeSession(
        provider,
        grid,
        { format: 'rgba32float', slicesPerBank: 64, maxDeviceRecreations: 2 },
        (f: { revision: number; path: string; generation: number; pixels: Float32Array }) => {
          published.push({ revision: f.revision, path: f.path, generation: f.generation });
        }
      );
      const check = (out: { status: string; frame?: { pixels: Float32Array } }, dx: number, dy: number) => {
        if (out.status !== 'published' || !out.frame) return;
        const want = R.translateClone(source, dx, dy).pixels;
        for (let i = 0; i < want.length; i++) {
          if (out.frame.pixels[i] !== want[i]) {
            mismatchedFrames++;
            return;
          }
        }
      };

      const t0 = performance.now();
      check(await session.render(1, { mode: 'translate', source: store, dx: 3, dy: -2 }), 3, -2);
      const coldMs = performance.now() - t0;
      const warm: number[] = [];
      for (let r = 2; r <= 11; r++) {
        const t = performance.now();
        check(await session.render(r, { mode: 'translate', source: store, dx: r, dy: 1 }), r, 1);
        warm.push(performance.now() - t);
      }

      // Loss between renders.
      devices[0].destroy();
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
      check(await session.render(12, { mode: 'translate', source: store, dx: -5, dy: 7 }), -5, 7);

      // Loss mid-render.
      const pending = session.render(13, { mode: 'translate', source: store, dx: 9, dy: 9 });
      devices[1].destroy();
      check(await pending, 9, 9);

      // Recreation budget (2) now spent: next loss ends on the CPU.
      devices[devices.length - 1].destroy();
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
      check(await session.render(14, { mode: 'translate', source: store, dx: 0, dy: 0 }), 0, 0);

      // An older render finishing after a newer one is not published.
      const slow = session.render(15, { mode: 'translate', source: store, dx: 1, dy: 1 });
      const fast = session.render(16, { mode: 'translate', source: store, dx: 2, dy: 2 });
      const [slowOut, fastOut] = await Promise.all([slow, fast]);
      check(slowOut, 1, 1);
      check(fastOut, 2, 2);

      const stats = session.stats;
      session.dispose();
      warm.sort((a, b) => a - b);
      return {
        published,
        stats,
        mismatchedFrames,
        devices: devices.length,
        timing: {
          size: `${W}x${H}`,
          tile: TS,
          coldMs,
          warmMedianMs: warm[Math.floor(warm.length / 2)],
          warmMaxMs: warm[warm.length - 1],
        },
      };
    }, MODULES);

    if ('skipped' in run) {
      test.skip(true, run.skipped as string);
      return;
    }
    console.log(`PEWORK-88 session: ${JSON.stringify(run)}`);
    await testInfo.attach('webgpu-composite-session.json', {
      body: JSON.stringify(run, null, 2),
      contentType: 'application/json',
    });

    expect(run.mismatchedFrames).toBe(0);
    const revisions = run.published.map((p) => p.revision);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b)); // strictly in order
    expect(new Set(revisions).size).toBe(revisions.length);
    expect(revisions.slice(0, 13)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(run.stats.devicesLost).toBeGreaterThanOrEqual(3);
    expect(run.devices).toBe(3); // first device plus the 2 allowed recreations
    expect(run.published.find((p) => p.revision === 14)?.path).toBe('cpu');
    expect(run.published.find((p) => p.revision === 12)?.generation).toBe(2);
  });
});
