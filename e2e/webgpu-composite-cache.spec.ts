/**
 * PEWORK-88 slice 5: the caching compositor (resident tiles, cached pipeline and banks).
 * Correctness against the CPU reference and against the uncached runner, residency and
 * eviction behaviour, then cold and warm latency at representative sizes.
 */
import { expect, test } from './fixtures/extended-test';
import { WEBGPU_COMPOSITE_CACHE_TEST_TIMEOUT_MS } from './helpers/timeouts';

const MODULES = {
  cache: '/src/engine/backends/webgpu/composite-cache.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
  half: '/src/engine/backends/webgpu/half.ts',
};

test.describe('WebGPU caching compositor (PEWORK-88)', () => {
  test.describe.configure({ timeout: WEBGPU_COMPOSITE_CACHE_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('resident tiles are reused, evicted safely, and match the CPU reference; latency recorded', async ({
    page,
  }, testInfo) => {
    const run = await page.evaluate(async (urls) => {
      const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
      const adapter = await gpu?.requestAdapter();
      if (!adapter) return { skipped: 'no WebGPU adapter' };
      const C = await import(/* @vite-ignore */ urls.cache);
      const R = await import(/* @vite-ignore */ urls.ref);
      const H = await import(/* @vite-ignore */ urls.half);
      const device = await adapter.requestDevice({
        requiredLimits: {
          maxBufferSize: adapter.limits.maxBufferSize,
          maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        },
      });

      let seed = 11;
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const makeImage = (w: number, h: number, half: boolean) => {
        const straight = new Float32Array(w * h * 4);
        for (let i = 0; i < straight.length; i++) straight[i] = i % 4 === 3 ? random() : random() * 2 - 0.25;
        const pixels = R.premultiply(straight);
        if (half) for (let i = 0; i < pixels.length; i++) pixels[i] = H.quantizeToHalf(pixels[i]);
        return { width: w, height: h, pixels };
      };
      const maxDiff = (a: Float32Array, b: Float32Array) => {
        let m = a.length === b.length ? 0 : Infinity;
        for (let i = 0; i < a.length && m !== Infinity; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
        return m;
      };
      const identical = (a: Float32Array, b: Float32Array) => a.length === b.length && a.every((v, i) => v === b[i]);
      const failures: string[] = [];

      // --- A. correctness, reuse, and a changed tile
      {
        const W = 300;
        const Ht = 200;
        const TS = 64;
        const grid = { width: W, height: Ht, tileSize: TS };
        const images = [makeImage(W, Ht, true), makeImage(W, Ht, true), makeImage(W, Ht, true)];
        const tiles = images.map((img) => R.splitIntoTiles(img, TS));
        const opacities = [1, 0.5, 0.75];
        const request = () => ({
          mode: 'normal',
          layers: tiles.map((t: Map<string, Float32Array>, i: number) => ({
            store: (tx: number, ty: number) => t.get(R.tileKey(tx, ty)),
            opacity: opacities[i],
          })),
        });
        const compositor = new C.GpuCompositor(device, {
          format: 'rgba16float',
          tileSize: TS,
          slicesPerBank: 64,
          budgetBytes: 256 << 20,
        });
        const tol = 3 * 8 * 2 ** -24 * 3;
        const ref = () =>
          R.compositeNormal(
            W,
            Ht,
            tiles.map((t: Map<string, Float32Array>, i: number) => ({
              image: R.assembleTiles(grid, t),
              opacity: opacities[i],
            }))
          ).pixels;
        const first = await compositor.run(grid, request());
        const second = await compositor.run(grid, request());
        if (first.status !== 'done' || maxDiff(first.pixels, ref()) > tol)
          failures.push('A: first render differs from reference');
        if (second.status !== 'done' || second.uploaded !== 0 || second.reused !== first.uploaded)
          failures.push(`A: warm render uploaded ${second.uploaded}`);
        if (second.status === 'done' && first.status === 'done' && !identical(first.pixels, second.pixels))
          failures.push('A: warm render not bit-identical');
        // Replace one tile of layer 1 with a new array (copy-on-write) holding different content.
        const key = R.tileKey(2, 1);
        const changed = new Float32Array(tiles[1].get(key)!.length);
        for (let i = 0; i < changed.length; i += 4)
          changed.set([H.quantizeToHalf(0.25), 0, H.quantizeToHalf(0.5), H.quantizeToHalf(0.5)], i);
        tiles[1].set(key, changed);
        const third = await compositor.run(grid, request());
        if (third.status !== 'done' || third.uploaded !== 1 || maxDiff(third.pixels, ref()) > tol)
          failures.push(`A: changed tile: uploaded ${third.uploaded}`);
        await compositor.destroy();
      }

      // --- B. eviction when two documents do not fit together
      let evictionReport: unknown;
      {
        const TS = 32;
        const grid = { width: 128, height: 96, tileSize: TS }; // 12 tiles per document
        const docs = [makeImage(128, 96, false), makeImage(128, 96, false)];
        const tiles = docs.map((d) => R.splitIntoTiles(d, TS));
        // 4 banks x 4 slices = 16 slots: one document fits, two do not.
        const compositor = new C.GpuCompositor(device, {
          format: 'rgba32float',
          tileSize: TS,
          slicesPerBank: 4,
          budgetBytes: 256 << 20,
        });
        const order = [0, 1, 0, 1, 1, 0];
        const stats = [];
        for (const [step, d] of order.entries()) {
          const dx = step - 2;
          const out = await compositor.run(grid, {
            mode: 'translate',
            source: (tx: number, ty: number) => tiles[d].get(R.tileKey(tx, ty)),
            dx,
            dy: 1,
          });
          const want = R.translateClone(docs[d], dx, 1).pixels;
          if (out.status !== 'done' || !identical(out.pixels, want))
            failures.push(`B: step ${step} doc ${d} mismatch (${out.status})`);
          stats.push({ doc: d, uploaded: out.uploaded, reused: out.reused, evicted: out.evicted });
        }
        // A document needing 20 tiles cannot fit in 16 slots: refused, and nothing it placed but
        // never wrote may be reused by the next render.
        const big = makeImage(160, 128, false);
        const bigTiles = R.splitIntoTiles(big, TS);
        const refused = await compositor.run(
          { width: 160, height: 128, tileSize: TS },
          { mode: 'translate', source: (tx: number, ty: number) => bigTiles.get(R.tileKey(tx, ty)), dx: 0, dy: 0 }
        );
        if (refused.status !== 'refused' || refused.reason !== 'atlas-full')
          failures.push(`B: oversized document not refused (${refused.status})`);
        // Its first tile column was placed before the refusal; shifting right by 128 reads only that
        // column, so a placement left resident without its upload would show here.
        const bigGrid = { width: 160, height: 128, tileSize: TS };
        const column = await compositor.run(bigGrid, {
          mode: 'translate',
          source: (tx: number, ty: number) => bigTiles.get(R.tileKey(tx, ty)),
          dx: 128,
          dy: 0,
        });
        if (column.status !== 'done' || !identical(column.pixels, R.translateClone(big, 128, 0).pixels)) {
          failures.push('B: tiles placed by a refused render were reused without their upload');
        }
        for (const d of [0, 1]) {
          const after = await compositor.run(grid, {
            mode: 'translate',
            source: (tx: number, ty: number) => tiles[d].get(R.tileKey(tx, ty)),
            dx: 0,
            dy: 0,
          });
          if (after.status !== 'done' || !identical(after.pixels, docs[d].pixels))
            failures.push(`B: doc ${d} wrong after a refused render`);
        }
        evictionReport = {
          slots: 16,
          tilesPerDoc: 12,
          stats,
          resident: compositor.residentTiles,
          oversized: refused,
          column: { uploaded: column.uploaded, reused: column.reused },
        };
        if (!stats.some((s) => (s.evicted ?? 0) > 0)) failures.push('B: no eviction happened');
        await compositor.destroy();
      }

      // --- C. latency at representative sizes (normal, 3 layers, rgba16float banks, 256 tiles)
      const latency: Record<string, unknown>[] = [];
      for (const size of [1024, 2048]) {
        const TS = 256;
        const grid = { width: size, height: size, tileSize: TS };
        const layerTiles = [0, 1, 2].map(() => R.splitIntoTiles(makeImage(size, size, false), TS));
        const req = () => ({
          mode: 'normal',
          layers: layerTiles.map((t: Map<string, Float32Array>, i: number) => ({
            store: (tx: number, ty: number) => t.get(R.tileKey(tx, ty)),
            opacity: [1, 0.6, 0.8][i],
          })),
        });
        const compositor = new C.GpuCompositor(device, {
          format: 'rgba16float',
          tileSize: TS,
          slicesPerBank: 64,
          budgetBytes: 1024 << 20,
        });
        let t = performance.now();
        const cold = await compositor.run(grid, req(), { readback: false });
        const coldMs = performance.now() - t;
        const warm: number[] = [];
        for (let i = 0; i < 7; i++) {
          t = performance.now();
          await compositor.run(grid, req(), { readback: false });
          warm.push(performance.now() - t);
        }
        const oneTile: number[] = [];
        for (let i = 0; i < 5; i++) {
          const k = R.tileKey(i % (size / TS), 0);
          layerTiles[1].set(k, new Float32Array(layerTiles[1].get(k)!));
          t = performance.now();
          const r = await compositor.run(grid, req(), { readback: false });
          oneTile.push(performance.now() - t);
          if (r.uploaded !== 1) failures.push(`C: one-tile edit uploaded ${r.uploaded}`);
        }
        t = performance.now();
        const withReadback = await compositor.run(grid, req());
        const readbackMs = performance.now() - t;
        const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
        latency.push({
          size: `${size}x${size}`,
          layers: 3,
          tiles: (size / TS) ** 2 * 3,
          coldMs: Math.round(coldMs * 10) / 10,
          coldUploaded: cold.uploaded,
          warmNoChangeMedianMs: Math.round(median(warm) * 10) / 10,
          warmOneTileMedianMs: Math.round(median(oneTile) * 10) / 10,
          warmWithFullReadbackMs: Math.round(readbackMs * 10) / 10,
          status: withReadback.status,
        });
        await compositor.destroy();
      }
      device.destroy();
      const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
      return { adapter: `${info?.vendor ?? ''} ${info?.architecture ?? ''}`, failures, evictionReport, latency };
    }, MODULES);

    if ('skipped' in run) {
      test.skip(true, run.skipped as string);
      return;
    }
    console.log(`PEWORK-88 cache: ${JSON.stringify(run)}`);
    await testInfo.attach('webgpu-composite-cache.json', {
      body: JSON.stringify(run, null, 2),
      contentType: 'application/json',
    });
    expect(run.failures).toEqual([]);
  });
});
