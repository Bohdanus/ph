/**
 * PEWORK-88 slice 2b: the WGSL normal-composition and translation kernels against the CPU
 * references, on the real adapter, with tiles spread across several atlas banks.
 *
 * Tolerances are fixed before comparing, not fitted to the results:
 *  - Translation copies samples, so it must be exact.
 *  - Normal composition does about four float32 roundings per layer on the GPU (multiply, the
 *    `1 - a*o` factor, multiply, add; fused or not) where the CPU rounds once per layer. Each
 *    rounding is at most 2^-24 relative, applied to terms bounded by the largest input magnitude
 *    M, so per sample |gpu - cpu| <= layers * 8 * 2^-24 * (1 + M).
 * With rgba16float banks the inputs are quantized to half before the CPU reference runs, so
 * quantization is not counted as kernel error.
 */
import { expect, test } from './fixtures/extended-test';
import { WEBGPU_COMPOSITE_KERNEL_TEST_TIMEOUT_MS } from './helpers/timeouts';

const MODULES = {
  gpu: '/src/engine/backends/webgpu/composite-gpu.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
  half: '/src/engine/backends/webgpu/half.ts',
};

test.describe('WebGPU composition kernels (PEWORK-88)', () => {
  test.describe.configure({ timeout: WEBGPU_COMPOSITE_KERNEL_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('normal composition and translation match the CPU references across banks and seams', async ({
    page,
  }, testInfo) => {
    const run = await page.evaluate(async (urls) => {
      const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
      const adapter = await gpu?.requestAdapter();
      if (!adapter) return { skipped: 'no WebGPU adapter' };
      const device = await adapter.requestDevice();
      const G = await import(/* @vite-ignore */ urls.gpu);
      const R = await import(/* @vite-ignore */ urls.ref);
      const H = await import(/* @vite-ignore */ urls.half);

      let seed = 7;
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const W = 37;
      const Ht = 29;
      const TS = 8;
      const grid = { width: W, height: Ht, tileSize: TS };
      const makeImage = () => {
        const straight = new Float32Array(W * Ht * 4);
        for (let i = 0; i < straight.length; i += 4) {
          for (let c = 0; c < 3; c++) straight[i + c] = random() * 3.5 - 0.5;
          const roll = random();
          straight[i + 3] = roll < 0.15 ? 0 : roll > 0.85 ? 1 : random();
        }
        return { width: W, height: Ht, pixels: R.premultiply(straight) };
      };
      const quantize = (img: { width: number; height: number; pixels: Float32Array }, format: string) =>
        format === 'rgba16float' ? { ...img, pixels: img.pixels.map((v: number) => H.quantizeToHalf(v)) } : img;
      const report: Record<string, unknown>[] = [];
      let failures = 0;

      for (const format of ['rgba32float', 'rgba16float']) {
        // --- normal: three visible layers (one with an empty tile) and one hidden nonresident layer
        const images = [makeImage(), makeImage(), makeImage()].map((img) => quantize(img, format));
        const opacities = [1, 0.6, 0.85];
        const tiles = images.map((img) => R.splitIntoTiles(img, TS));
        const emptyKey = R.tileKey(2, 1);
        const cleared = new Float32Array(images[1].pixels);
        for (let y = TS; y < 2 * TS; y++) cleared.fill(0, (y * W + 2 * TS) * 4, (y * W + 3 * TS) * 4);
        const refImages = [images[0], { ...images[1], pixels: cleared }, images[2]];
        const expected = R.compositeNormal(
          W,
          Ht,
          refImages.map((image, i) => ({ image, opacity: opacities[i] }))
        ).pixels;
        const layers: { store: (tx: number, ty: number) => unknown; opacity: number }[] = tiles.map(
          (t: Map<string, Float32Array>, i: number) => ({
            store: (tx: number, ty: number) =>
              i === 1 && R.tileKey(tx, ty) === emptyKey ? 'empty' : t.get(R.tileKey(tx, ty)),
            opacity: opacities[i],
          })
        );
        layers.push({ store: () => 'nonresident', opacity: 0 });
        const out = await G.runGpuComposite(device, grid, { mode: 'normal', layers }, { format, slicesPerBank: 15 });
        let maxAbs = 0;
        for (const img of images) for (const v of img.pixels) maxAbs = Math.max(maxAbs, Math.abs(v));
        const tol = 3 * 8 * 2 ** -24 * (1 + maxAbs);
        let maxErr = 0;
        if (out.status === 'done') {
          for (let i = 0; i < expected.length; i++) maxErr = Math.max(maxErr, Math.abs(out.pixels[i] - expected[i]));
        }
        if (out.status !== 'done' || maxErr > tol) failures++;
        report.push({
          format,
          mode: 'normal',
          status: out.status,
          banksUsed: out.banksUsed,
          tilesUploaded: out.tilesUploaded,
          maxErr,
          tol,
        });

        // --- translation across seams, partial tiles and both directions
        const source = images[0];
        const store = (tx: number, ty: number) => tiles[0].get(R.tileKey(tx, ty));
        for (const [dx, dy] of [
          [0, 0],
          [1, 0],
          [-1, 3],
          [8, -8],
          [13, 7],
          [-20, -11],
          [36, 28],
          [37, 0],
        ]) {
          const t = await G.runGpuComposite(
            device,
            grid,
            { mode: 'translate', source: store, dx, dy },
            { format, slicesPerBank: 6 }
          );
          const want = R.translateClone(source, dx, dy).pixels;
          let mismatches = 0;
          if (t.status === 'done') for (let i = 0; i < want.length; i++) if (t.pixels[i] !== want[i]) mismatches++;
          if (t.status !== 'done' || mismatches > 0) failures++;
          report.push({ format, mode: 'translate', dx, dy, status: t.status, banksUsed: t.banksUsed, mismatches });
        }
      }

      // --- a footprint larger than four banks is refused before dispatch
      const refusal = await G.runGpuComposite(
        device,
        grid,
        {
          mode: 'translate',
          source: (tx: number, ty: number) => {
            const { w, h } = R.tileExtent(grid, tx, ty);
            return new Float32Array(w * h * 4);
          },
          dx: 0,
          dy: 0,
        },
        { format: 'rgba16float', slicesPerBank: 2 }
      );
      device.destroy();
      const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
      return {
        adapter: { vendor: info?.vendor ?? '', architecture: info?.architecture ?? '' },
        failures,
        report,
        refusal,
      };
    }, MODULES);

    if ('skipped' in run) {
      test.skip(true, run.skipped as string);
      return;
    }
    console.log(`PEWORK-88 kernels: ${JSON.stringify(run)}`);
    await testInfo.attach('webgpu-composite-report.json', {
      body: JSON.stringify(run, null, 2),
      contentType: 'application/json',
    });
    expect(run.failures, JSON.stringify(run.report)).toBe(0);
    // Tiles really were spread across banks.
    expect(Math.max(...run.report.map((r) => Number(r.banksUsed ?? 0)))).toBeGreaterThan(1);
    expect(run.refusal).toEqual({ status: 'refused', reason: 'atlas-full' });
  });
});
