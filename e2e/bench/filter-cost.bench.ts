/**
 * PEWORK-242 (FLT-04): filter preview, apply and undo cost at 4, 12, 16 and 24 MP in Chrome.
 *
 * A benchmark, not a test: it is never collected by the default e2e run (the file is not a
 * `.spec.ts`, and `playwright.config.ts` only matches specs), and it skips unless `PH_BENCH=1`.
 * Run it through its own config; see "How to rerun" in `docs/adr/0005-filter-execution-model.md`:
 *
 *   PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts
 *
 * Optional: `PH_BENCH_SIZES=4,12` (megapixel labels), `PH_BENCH_RUNS=3`, `PH_BENCH_PARTS=env,kernels,roundtrip,app`,
 * `PH_BENCH_KERNELS=WebGL2` (run only kernels whose name contains one of these comma-separated strings).
 *
 * It writes every sample to `test-results/bench/filter-cost-<timestamp>.json` and prints medians.
 * The browser is launched as a server so its process tree can be sampled with `ps` for peak RSS.
 */
import { mkdir, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserServer, type Page } from '@playwright/test';
import { readWorkspaceDocumentSize, getWorkspaceCanvas } from '../helpers/canvas-helpers';
import { expectNoDiscardPrompt } from '../helpers/discard-prompt';
import { getRedoButton, getUndoButton } from '../helpers/history-helpers';
import { ProcessTreeSampler, type MemorySample } from './process-memory';
import type { KernelOp, KernelResult, ProcessorCall } from './filter-cost-page';

type PageModule = typeof import('./filter-cost-page');

const ENABLED = process.env.PH_BENCH === '1';
const PAGE_MODULE = '/e2e/bench/filter-cost-page.ts';
const RUNS = Math.max(1, Number(process.env.PH_BENCH_RUNS ?? 3));
const KERNEL_FILTER = process.env.PH_BENCH_KERNELS ? process.env.PH_BENCH_KERNELS.split(',') : null;
const PARTS = new Set((process.env.PH_BENCH_PARTS ?? 'env,kernels,roundtrip,app').split(','));
const ALL_SIZES = [
  { label: '4MP', width: 2304, height: 1728 },
  { label: '12MP', width: 4000, height: 3000 },
  { label: '16MP', width: 4608, height: 3456 },
  { label: '24MP', width: 6000, height: 4000 },
  // The whole-layer cap itself (PEWORK-264), square, and the same pixel count as a wide, thin strip.
  { label: '25MP', width: 5000, height: 5000 },
  { label: '25MP-wide', width: 10_000, height: 2500 },
] as const;
const SIZES = process.env.PH_BENCH_SIZES
  ? ALL_SIZES.filter((size) => process.env.PH_BENCH_SIZES!.split(',').includes(size.label.replace('MP', '')))
  : ALL_SIZES;
/** `MAX_RASTER_FILTER_PIXELS` in `src/util/raster-filter-limit.ts`; Invert, Curves and the gallery refuse above it. */
const RASTER_COMMAND_PIXEL_CAP = 25_000_000;
const HISTORY_ROW = '[title="Click to go back to this state"]';
const MOD = 'Control';

type Measured<T> = {
  value: T;
  memory: { baselineMiB: number; peakMiB: number; deltaMiB: number; byTypeDeltaMiB: Record<string, number> };
};

const results: Record<string, unknown> = { startedAt: new Date().toISOString(), runs: RUNS };
let server: BrowserServer;
let browser: Browser;
let sampler: ProcessTreeSampler;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const spread = (values: number[]) => ({
  median: median(values),
  min: Math.min(...values),
  max: Math.max(...values),
  n: values.length,
});
const fmt = (values: number[]) => {
  const s = spread(values);
  return `${s.median.toFixed(1)} ms (${s.min.toFixed(1)}-${s.max.toFixed(1)}, n=${s.n})`;
};

async function measure<T>(action: () => Promise<T>): Promise<Measured<T>> {
  const baseline = await sampler.sample();
  sampler.start();
  let value: T;
  try {
    value = await action();
  } catch (error) {
    await sampler.stop();
    throw error;
  }
  const peak: MemorySample = await sampler.stop();
  const byTypeDeltaMiB: Record<string, number> = {};
  for (const [type, mib] of Object.entries(peak.byTypeMiB))
    byTypeDeltaMiB[type] = mib - (baseline.byTypeMiB[type] ?? 0);
  return {
    value,
    memory: {
      baselineMiB: baseline.totalMiB,
      peakMiB: peak.totalMiB,
      deltaMiB: peak.totalMiB - baseline.totalMiB,
      byTypeDeltaMiB,
    },
  };
}

async function openApp(baseURL: string): Promise<Page> {
  const context = await browser.newContext({ baseURL, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  await context.route('https://www.googletagmanager.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  );
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem('lightshopy_landing_viewed', 'true');
      window.localStorage.setItem('ph.firstUseTourSeen', 'true');
      window.localStorage.setItem('theme', 'light');
      window.sessionStorage.setItem('ph.e2e.defaultDocument', '1');
    } catch {
      // Storage can be unavailable; the app then shows its start page and the open below fails loudly.
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(600_000);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  // Imported here, in code Vite does not transform, so these are the app's own module instances.
  await page.evaluate(async (url) => {
    const load = (moduleUrl: string) => import(/* @vite-ignore */ moduleUrl);
    const bench = (await load(url)) as PageModule;
    bench.bindAppModules({
      invert: await load('/src/tools/invert.ts'),
      runner: await load('/src/filters/webgl2-filter-runner.ts'),
      processors: await load('/src/tools/toolProcessors.ts'),
      history: await load('/src/contexts/useHistory.ts'),
    });
  }, PAGE_MODULE);
  return page;
}

type PageFunctions = {
  [K in keyof PageModule]: PageModule[K] extends (...args: never[]) => unknown ? K : never;
}[keyof PageModule];

/** Calls one export of `filter-cost-page.ts` inside the page, through the dev server's module graph. */
const call = <K extends PageFunctions>(
  page: Page,
  name: K,
  ...args: Parameters<PageModule[K]>
): Promise<Awaited<ReturnType<PageModule[K]>>> =>
  page.evaluate(
    async ({ url, name: exported, args: inner }) => {
      const module = (await import(/* @vite-ignore */ url)) as Record<string, (...a: unknown[]) => unknown>;
      return module[exported]!(...inner);
    },
    { url: PAGE_MODULE, name: name as string, args: args as unknown[] }
  ) as Promise<Awaited<ReturnType<PageModule[K]>>>;

test.describe('filter cost benchmark (PEWORK-242)', () => {
  test.skip(!ENABLED, 'benchmark only: set PH_BENCH=1 and use e2e/bench/playwright.bench.config.ts');
  test.describe.configure({ mode: 'serial', timeout: 90 * 60_000 });

  test.beforeAll(async () => {
    server = await chromium.launchServer({
      channel: 'chrome',
      headless: true,
      args: ['--js-flags=--expose-gc', '--enable-precise-memory-info'],
    });
    browser = await chromium.connect(server.wsEndpoint());
    sampler = new ProcessTreeSampler(server.process().pid!);
  });

  test.afterAll(async () => {
    results.finishedAt = new Date().toISOString();
    const directory = path.join(process.cwd(), 'test-results', 'bench');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `filter-cost-${Date.now()}.json`);
    await writeFile(file, JSON.stringify(results, null, 2));
    console.log(`[bench] wrote ${file}`);
    await browser?.close();
    await server?.close();
  });

  test('environment', async ({ baseURL }) => {
    test.skip(!PARTS.has('env'));
    const page = await openApp(baseURL!);
    const gpu = await call(page, 'gpuInfo');
    results.environment = {
      cpu: os.cpus()[0]?.model,
      logicalCpus: os.cpus().length,
      totalMemoryGiB: os.totalmem() / 2 ** 30,
      platform: `${os.platform()} ${os.release()}`,
      browserVersion: browser.version(),
      gpu,
    };
    console.log('[bench] environment', JSON.stringify(results.environment));
    await page.context().close();
  });

  test('kernels: invert, integer Gaussian and Reduce Color Fringing, CPU and WebGL2', async ({ baseURL }) => {
    test.skip(!PARTS.has('kernels'));
    const page = await openApp(baseURL!);
    const kernels: Record<
      string,
      Record<string, { samples: (KernelResult & { memory: Measured<unknown>['memory'] })[] }>
    > = {};
    results.kernels = kernels;
    const run = async (sizeLabel: string, name: string, op: KernelOp) => {
      if (KERNEL_FILTER && !KERNEL_FILTER.some((part) => name.includes(part))) return;
      kernels[sizeLabel] ??= {};
      const entry = (kernels[sizeLabel][name] ??= { samples: [] });
      for (let i = 0; i < RUNS; i++) {
        const measured = await measure(() => call(page, 'runKernel', op));
        entry.samples.push({ ...measured.value, memory: measured.memory });
      }
      const times = entry.samples.map((sample) => sample.ms);
      const extra = entry.samples[0]?.mismatches !== undefined ? ` mismatches=${entry.samples[0].mismatches}` : '';
      console.log(
        `[bench] ${sizeLabel} ${name}: ${fmt(times)} peakΔ=${median(entry.samples.map((s) => s.memory.deltaMiB)).toFixed(0)} MiB${extra}`
      );
    };
    for (const size of SIZES) {
      await call(page, 'prepareSource', size.width, size.height);
      await run(size.label, 'invert CPU kernel (invertPixels)', { kind: 'invert-cpu-kernel' });
      await run(size.label, 'invert app processor (canvas + getImageData + putImageData)', {
        kind: 'invert-processor',
      });
      await run(size.label, 'invert WebGL2 runner (src/filters)', { kind: 'invert-webgl2-runner' });
      for (const radius of [2, 10, 64]) {
        await run(size.label, `gaussian CPU r=${radius}`, { kind: 'gaussian-cpu', radius, keepReference: true });
        if (radius === 10)
          await run(size.label, `gaussian CPU Uint16 pass-1 r=${radius}`, { kind: 'gaussian-cpu-uint16', radius });
        await run(size.label, `gaussian WebGL2 runner r=${radius} (src/filters)`, {
          kind: 'gaussian-webgl2-runner',
          radius,
        });
        await run(size.label, `gaussian WebGL2 prototype r=${radius} (UNORM readback)`, {
          kind: 'gaussian-webgl2',
          radius,
          readback: 'unorm',
        });
        if (radius === 10) {
          await run(size.label, `gaussian WebGL2 prototype r=${radius} (Uint32 readback)`, {
            kind: 'gaussian-webgl2',
            radius,
            readback: 'uint',
          });
        }
        await call(page, 'dropReference');
      }
      // PEWORK-1039 (DF-6): Reduce Color Fringing at its defaults (halo 7) and at its largest window (halo 12).
      for (const [fringeWidth, reach] of [
        [1, 4],
        [3, 8],
      ] as const) {
        const params = { purpleAmount: 100, greenAmount: 100, fringeWidth, reach };
        await run(size.label, `defringe integer oracle w=${fringeWidth} reach=${reach} (test-only CPU)`, {
          kind: 'defringe-oracle',
          params,
          keepReference: true,
        });
        await run(size.label, `defringe WebGL2 runner w=${fringeWidth} reach=${reach} (src/filters)`, {
          kind: 'defringe-webgl2-runner',
          params,
        });
        await call(page, 'dropReference');
      }
      await call(page, 'releaseSource');
    }
    await page.context().close();
  });

  test('round trips of semi-transparent pixels', async ({ baseURL }) => {
    test.skip(!PARTS.has('roundtrip'));
    const page = await openApp(baseURL!);
    results.roundTrips = await call(page, 'roundTrips');
    console.log('[bench] round trips', JSON.stringify(results.roundTrips, null, 2));
    await page.context().close();
  });

  test('app: preview, apply and undo through the real UI', async ({ baseURL }, testInfo) => {
    test.skip(!PARTS.has('app'));
    const app: Record<string, unknown> = {};
    results.app = app;
    const fixtures = path.join(process.cwd(), 'test-results', 'bench-fixtures');
    await mkdir(fixtures, { recursive: true });

    for (const size of SIZES) {
      const record: Record<string, unknown> = {};
      app[size.label] = record;
      const page = await openApp(baseURL!);
      const consoleErrors: string[] = [];
      record.consoleErrors = consoleErrors;
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500));
      });
      page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message.slice(0, 500)}`));
      const fixture = path.join(fixtures, `photo-${size.width}x${size.height}.jpg`);
      try {
        await access(fixture);
      } catch {
        const base64 = await call(page, 'makePhotoJpeg', size.width, size.height);
        await writeFile(fixture, Buffer.from(base64, 'base64'));
      }

      // Open the photo: it becomes the Background, which Invert and the gallery edit in place.
      const opened = await measure(async () => {
        const chooser = page.waitForEvent('filechooser');
        await page.getByTestId('header-file-menu-button').click();
        await page.getByTestId('header-file-open-button').click();
        await expectNoDiscardPrompt(page);
        await (await chooser).setFiles(fixture);
        await expect
          .poll(() => readWorkspaceDocumentSize(page, 'bench open'), { timeout: 300_000 })
          .toEqual({ width: size.width, height: size.height });
        await expect(page.getByTestId('layer-row')).toHaveCount(1);
        await expect.poll(() => page.locator(HISTORY_ROW).count()).toBeGreaterThan(0);
      });
      record.open = opened.memory;
      await call(page, 'installProcessorCounter');
      await call(page, 'installInputClock');

      if (size.width * size.height > RASTER_COMMAND_PIXEL_CAP) {
        // Above the cap the commands refuse. Record what the user is told, and stop.
        await page.keyboard.press(`${MOD}+i`);
        await expect(page.getByTestId('footer-command-status')).toBeVisible();
        record.invertRefusal = await page.getByTestId('footer-command-status').innerText();
        await page.getByTestId('header-filter-menu-button').click();
        await page.getByTestId('filter-menu-filter-gallery-button').click();
        await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
        const notice = page.getByTestId('raster-command-notice');
        record.galleryRefusal = (await notice.count()) ? await notice.innerText() : null;
        record.galleryApplyEnabled = await page.getByTestId('filter-gallery-apply').isEnabled();
        record.processorCalls = await call(page, 'takeProcessorCalls');
        console.log(`[bench] ${size.label} app: refused`, JSON.stringify(record));
        await page.context().close();
        continue;
      }

      const settle = async () => {
        await page.waitForTimeout(500);
        await call(page, 'takeProcessorCalls');
      };
      const historyCount = () => page.locator(HISTORY_ROW).count();

      // Filter Gallery preview: add Invert, then hide and show it again RUNS times.
      await page.getByTestId('header-filter-menu-button').click();
      await page.getByTestId('filter-menu-filter-gallery-button').click();
      await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
      await settle();
      const previews: { inputToPaintMs: number; calls: ProcessorCall[]; memory: Measured<unknown>['memory'] }[] = [];
      const previewOnce = async (action: () => Promise<void>) => {
        const measured = await measure(async () => {
          await action();
          return call(page, 'waitForProcessorPaint');
        });
        previews.push({ ...measured.value, memory: measured.memory });
      };
      await previewOnce(() => page.getByTestId('filter-gallery-add-adjustment.invert').click());
      for (let i = 0; i < RUNS; i++) {
        await page.getByRole('checkbox', { name: 'Show Invert' }).uncheck();
        await settle();
        await previewOnce(() => page.getByRole('checkbox', { name: 'Show Invert' }).check());
      }
      record.galleryPreview = previews;
      console.log(`[bench] ${size.label} gallery preview input->paint: ${fmt(previews.map((p) => p.inputToPaintMs))}`);

      // Apply the gallery: one history state.
      await settle();
      let before = await historyCount();
      const apply = await measure(async () => {
        const waiting = call(page, 'waitForHistoryRows', before + 1);
        await page.getByTestId('filter-gallery-apply').click();
        return waiting;
      });
      await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
      await page.waitForTimeout(300);
      record.galleryApply = {
        ...apply.value,
        calls: await call(page, 'takeProcessorCalls'),
        memory: apply.memory,
      };
      console.log(`[bench] ${size.label} gallery apply input->paint: ${apply.value.inputToPaintMs.toFixed(1)} ms`);

      // Undo/redo with 1, 5 and 10 filter states on the timeline; Ctrl+I adds the rest.
      const ctrlI: unknown[] = [];
      const undo: Record<string, unknown[]> = {};
      const redo: Record<string, unknown[]> = {};
      let steps = 1;
      targets: for (const target of [1, 5, 10]) {
        while (steps < target) {
          await settle();
          before = await historyCount();
          const measured = await measure(async () => {
            const waiting = call(page, 'waitForHistoryRows', before + 1);
            await page.keyboard.press(`${MOD}+i`);
            return waiting;
          });
          await page.waitForTimeout(300);
          ctrlI.push({
            step: steps + 1,
            ...measured.value,
            calls: await call(page, 'takeProcessorCalls'),
            memory: measured.memory,
          });
          steps++;
        }
        undo[target] = [];
        redo[target] = [];
        for (let i = 0; i < RUNS; i++) {
          for (const [direction, button, bucket] of [
            ['undo', getUndoButton(page), undo[target]],
            ['redo', getRedoButton(page), redo[target]],
          ] as const) {
            await settle();
            let measured: Measured<Awaited<ReturnType<PageModule['waitForHistoryNavigation']>>>;
            try {
              measured = await measure(async () => {
                const waiting = call(page, 'waitForHistoryNavigation');
                await button.click();
                return waiting;
              });
            } catch (error) {
              // A navigation the app refuses or fails is a result, not a harness failure: record it.
              record.navigationFailure = {
                direction,
                steps: target,
                error: String(error).slice(0, 500),
                undoEnabled: await getUndoButton(page).isEnabled(),
                redoEnabled: await getRedoButton(page).isEnabled(),
                footer: await page
                  .getByTestId('footer-command-status')
                  .innerText({ timeout: 1000 })
                  .catch(() => null),
                calls: await call(page, 'takeProcessorCalls'),
              };
              console.log(`[bench] ${size.label} ${direction} failed`, JSON.stringify(record.navigationFailure));
              break targets;
            }
            await page.waitForTimeout(300);
            const calls = await call(page, 'takeProcessorCalls');
            bucket.push({ direction, ...measured.value, calls, memory: measured.memory });
          }
        }
        const undoTimes = (undo[target] as { undoRedoMs: number | null; inputToPaintMs: number }[]).map(
          (sample) => sample.undoRedoMs ?? sample.inputToPaintMs
        );
        const callCounts = (undo[target] as { calls: ProcessorCall[] }[]).map((sample) => sample.calls.length);
        console.log(
          `[bench] ${size.label} undo after ${target} filter step(s): ${fmt(undoTimes)} processor calls/undo=${callCounts.join(',')}`
        );
      }
      record.ctrlI = ctrlI;
      record.undo = undo;
      record.redo = redo;
      testInfo.annotations.push({ type: `app ${size.label}`, description: 'measured' });
      await page.context().close();
    }
  });
});
