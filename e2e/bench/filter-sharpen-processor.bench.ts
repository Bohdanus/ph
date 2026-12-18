/**
 * PEWORK-246 (FLT-07): what Unsharp Mask and High Pass cost in the `filter` processor, beside Gaussian
 * Blur, in system Chrome on the GPU path, and (PEWORK-1039, DF-6) Reduce Color Fringing at its defaults and at
 * its largest window: one processor call (`drawImage`, `getImageData`, the GPU
 * blur, the integer combine, `putImageData`) on a generated 2048 x 2048 (4 MP) and 4096 x 4096
 * (16 MP) photograph-like opaque image, median of `PH_BENCH_RUNS` (5) after one warm-up call.
 *
 * A benchmark, not a test: skipped unless `PH_BENCH=1`, and collected only by the bench config.
 *
 *   PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts filter-sharpen-processor
 *
 * It is the processor alone, not the dialog: the dialog adds the same frame and input costs as
 * `filter-gaussian-dialog.bench.ts` measures. Every sample is written to
 * `test-results/bench/filter-sharpen-processor-<timestamp>.json` and the medians are printed.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { getWorkspaceCanvas } from '../helpers/canvas-helpers';

const ENABLED = process.env.PH_BENCH === '1';
const RUNS = Math.max(1, Number(process.env.PH_BENCH_RUNS ?? 5));

type Sample = { size: string; filter: string; backend: string | null; samples: number[] };

test('the filter processor for Gaussian Blur, Unsharp Mask, High Pass and Reduce Color Fringing at 4 MP and 16 MP', async ({
  page,
}) => {
  test.skip(!ENABLED, 'benchmark only: set PH_BENCH=1 and use e2e/bench/playwright.bench.config.ts');
  test.setTimeout(30 * 60_000);
  await page.route('https://www.googletagmanager.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  );
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('lightshopy_landing_viewed', 'true');
      window.localStorage.setItem('ph.firstUseTourSeen', 'true');
      window.localStorage.setItem('theme', 'light');
      window.sessionStorage.setItem('ph.e2e.defaultDocument', '1');
    } catch {
      // Storage can be unavailable; the app then shows its landing page and the wait below fails.
    }
  });
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();

  const rows: Sample[] = await page.evaluate(async (runs) => {
    const filterUrl = '/src/tools/filter.ts';
    const { filter, getLastFilterBackend } = (await import(
      /* @vite-ignore */ filterUrl
    )) as typeof import('../../src/tools/filter.ts');
    const out: Sample[] = [];
    for (const [label, side] of [
      ['4MP', 2048],
      ['16MP', 4096],
    ] as const) {
      const canvas = new OffscreenCanvas(side, side);
      const image = new ImageData(side, side);
      let state = 0x2545f491;
      for (let i = 0; i < image.data.length; i += 4) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const x = (i / 4) % side;
        const y = Math.floor(i / 4 / side);
        image.data[i] = ((x >> 2) + (state >>> 28)) & 255;
        image.data[i + 1] = ((y >> 2) + ((state >>> 24) & 15)) & 255;
        image.data[i + 2] = (((x + y) >> 3) + ((state >>> 20) & 15)) & 255;
        image.data[i + 3] = 255;
      }
      canvas.getContext('2d')!.putImageData(image, 0, 0);
      const bitmap = await createImageBitmap(canvas);
      const size = { width: side, height: side };
      type Args = Parameters<ReturnType<typeof filter>>[0];
      const cases: [string, string, Record<string, number>][] = [
        ['Gaussian Blur r2.5', 'blur.gaussian', { radius: 2.5 }],
        ['Gaussian Blur r64', 'blur.gaussian', { radius: 64 }],
        ['Unsharp Mask 100%/r2.5/t0', 'sharpen.unsharp-mask', { amount: 100, radius: 2.5, threshold: 0 }],
        ['Unsharp Mask 300%/r2.5/t10', 'sharpen.unsharp-mask', { amount: 300, radius: 2.5, threshold: 10 }],
        ['Unsharp Mask 100%/r64/t0', 'sharpen.unsharp-mask', { amount: 100, radius: 64, threshold: 0 }],
        ['High Pass r2.5', 'other.high-pass', { radius: 2.5 }],
        ['High Pass r64', 'other.high-pass', { radius: 64 }],
        [
          'Reduce Color Fringing 100/100/w1/reach4',
          'other.fringe-reduction',
          { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 },
        ],
        [
          'Reduce Color Fringing 100/100/w3/reach8',
          'other.fringe-reduction',
          { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 },
        ],
      ];
      for (const [name, type, params] of cases) {
        const run = () => {
          const start = performance.now();
          filter({ bitmap, size })({
            toolName: 'filter',
            stack: { version: 2, edge: 'clamp', filters: [{ id: 'f', type, algo: 1, enabled: true, params }] },
          } as unknown as Args);
          return performance.now() - start;
        };
        run();
        const samples = Array.from({ length: runs }, run);
        out.push({ size: label, filter: name, backend: getLastFilterBackend(), samples });
      }
    }
    return out;
  }, RUNS);

  const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!;
  for (const row of rows) {
    const sorted = [...row.samples].sort((a, b) => a - b);
    console.log(
      `[bench] ${row.size} ${row.filter}: ${median(row.samples).toFixed(0)} ms (${sorted[0]!.toFixed(0)}-${sorted.at(-1)!.toFixed(0)}, n=${sorted.length}) ${row.backend}`
    );
    expect(row.backend, `${row.filter} ran on the GPU path`).toBe('webgl2');
  }
  const directory = path.join(process.cwd(), 'test-results', 'bench');
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, `filter-sharpen-processor-${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
    JSON.stringify({ startedAt: new Date().toISOString(), runs: RUNS, rows }, null, 2)
  );
});
