/**
 * PEWORK-245 (FLT-06): the Gaussian Blur dialog against ADR 0005's budgets, through the real UI in
 * system Chrome: preview at most 100 ms at 4 MP, apply at most 1 s at 16 MP.
 *
 * A benchmark, not a test: skipped unless `PH_BENCH=1`, and collected only by the bench config.
 *
 *   PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c scripts/e2e-bench/playwright.bench.config.ts filter-gaussian-dialog
 *
 * Optional: `PH_BENCH_RUNS=5`, `PH_BENCH_APPLY_MP=16|24|25`. Times are input to paint: from the last keydown (typing a radius,
 * or Enter for OK), stamped in the capture phase before any app handler, to the second animation
 * frame after the processor call it caused: the preview's, or the commit's on OK. The processor's
 * own time is recorded beside it. Opening the dialog is timed from the click on the menu item, and
 * includes compiling the Gaussian program. Every sample is written to
 * `test-results/bench/filter-gaussian-dialog-<timestamp>.json` and medians are printed.
 */
import { access, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from '../../e2e/helpers/canvas-helpers';
import { expectNoDiscardPrompt } from '../../e2e/helpers/discard-prompt';
import { getUndoButton } from '../../e2e/helpers/history-helpers';
import type { ProcessorCall } from './filter-cost-page';

type PageModule = typeof import('./filter-cost-page');

const ENABLED = process.env.PH_BENCH === '1';
const PAGE_MODULE = '/scripts/e2e-bench/filter-cost-page.ts';
const RUNS = Math.max(1, Number(process.env.PH_BENCH_RUNS ?? 5));
const PREVIEW = { label: '4MP', width: 2304, height: 1728, budgetMs: 100 } as const;
/**
 * The apply size: 16 MP by default, which is the ADR's budget. `PH_BENCH_APPLY_MP=24` or `25` measures
 * the larger layers the whole-layer cap admits (PEWORK-264), with the same 1 s figure printed as the
 * reference rather than a promise: the budget was set at 16 MP.
 */
const APPLY_SIZES = {
  '16': { label: '16MP', width: 4608, height: 3456 },
  '24': { label: '24MP', width: 6000, height: 4000 },
  '25': { label: '25MP', width: 5000, height: 5000 },
} as const;
const APPLY_KEY = (process.env.PH_BENCH_APPLY_MP ?? '16') as keyof typeof APPLY_SIZES;
if (!(APPLY_KEY in APPLY_SIZES)) throw new Error(`PH_BENCH_APPLY_MP must be one of ${Object.keys(APPLY_SIZES)}`);
const APPLY = { ...APPLY_SIZES[APPLY_KEY], budgetMs: 1000 } as const;
const RADII = [1, 4, 16, 64] as const;
const HISTORY_ROW = '[title="Click to go back to this state"]';

const results: Record<string, unknown> = { startedAt: new Date().toISOString(), runs: RUNS };
let browser: Browser;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const summary = (values: number[]) => ({
  median: median(values),
  min: Math.min(...values),
  max: Math.max(...values),
  n: values.length,
});
const fmt = (values: number[]) => {
  const s = summary(values);
  return `${s.median.toFixed(1)} ms (${s.min.toFixed(1)}-${s.max.toFixed(1)}, n=${s.n})`;
};

type PageFunctions = {
  [K in keyof PageModule]: PageModule[K] extends (...args: never[]) => unknown ? K : never;
}[keyof PageModule];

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
      // Storage can be unavailable; the open below then fails loudly.
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(600_000);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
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

async function openPhoto(page: Page, size: { width: number; height: number }) {
  const fixtures = path.join(process.cwd(), 'test-results', 'bench-fixtures');
  await mkdir(fixtures, { recursive: true });
  const fixture = path.join(fixtures, `photo-${size.width}x${size.height}.jpg`);
  try {
    await access(fixture);
  } catch {
    const base64 = await call(page, 'makePhotoJpeg', size.width, size.height);
    await writeFile(fixture, Buffer.from(base64, 'base64'));
  }
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(fixture);
  await expect
    .poll(() => readWorkspaceDocumentSize(page, 'bench open'), { timeout: 300_000 })
    .toEqual({ width: size.width, height: size.height });
  await expect(page.locator(HISTORY_ROW).first()).toBeVisible();
  await call(page, 'installProcessorCounter');
  await call(page, 'installInputClock');
}

async function openDialog(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-blur-button').click();
  await page.getByTestId('filter-menu-gaussian-blur-button').click();
  await expect(page.getByRole('dialog', { name: 'Gaussian Blur' })).toBeVisible();
}

/** Types `radius` into the focused-or-clicked Radius field, replacing it; the last key is the input. */
async function typeRadius(page: Page, radius: number) {
  const field = page.getByTestId('filter-dialog-param-radius-input');
  await field.selectText();
  await page.keyboard.type(radius.toFixed(1), { delay: 0 });
}

const settle = async (page: Page) => {
  await page.waitForTimeout(400);
  await call(page, 'takeProcessorCalls');
};

const processorMs = (calls: ProcessorCall[]) => calls.filter((c) => c.tool === 'filter').map((c) => c.ms);

test.describe('Gaussian Blur dialog budgets (PEWORK-245)', () => {
  test.skip(!ENABLED, 'benchmark only: set PH_BENCH=1 and use scripts/e2e-bench/playwright.bench.config.ts');
  test.describe.configure({ mode: 'serial', timeout: 60 * 60_000 });

  test.beforeAll(async () => {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  });

  test.afterAll(async () => {
    results.finishedAt = new Date().toISOString();
    const directory = path.join(process.cwd(), 'test-results', 'bench');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `filter-gaussian-dialog-${Date.now()}.json`);
    await writeFile(file, JSON.stringify(results, null, 2));
    console.log(`[bench] wrote ${file}`);
    await browser?.close();
  });

  test(`preview at ${PREVIEW.label}, budget ${PREVIEW.budgetMs} ms`, async ({ baseURL }) => {
    const page = await openApp(baseURL!);
    results.environment = {
      cpu: os.cpus()[0]?.model,
      logicalCpus: os.cpus().length,
      platform: `${os.platform()} ${os.release()}`,
      browserVersion: browser.version(),
      gpu: await call(page, 'gpuInfo'),
    };
    console.log('[bench] environment', JSON.stringify(results.environment));
    await openPhoto(page, PREVIEW);

    // Opening the dialog previews the default radius: from the click on the menu item.
    await settle(page);
    const opened = await (async () => {
      const waiting = openDialog(page);
      await waiting;
      return call(page, 'waitForProcessorPaint');
    })();
    const backend = await page.evaluate(async () => {
      const url = '/src/tools/filter.ts';
      return (
        (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null }
      ).getLastFilterBackend();
    });
    const byRadius: Record<string, { inputToPaintMs: number[]; processorMs: number[] }> = {};
    for (const radius of RADII) byRadius[radius] = { inputToPaintMs: [], processorMs: [] };
    for (let run = 0; run < RUNS; run++) {
      for (const radius of RADII) {
        await settle(page);
        await typeRadius(page, radius);
        const { inputToPaintMs, calls } = await call(page, 'waitForProcessorPaint');
        byRadius[radius]!.inputToPaintMs.push(inputToPaintMs);
        byRadius[radius]!.processorMs.push(...processorMs(calls));
      }
    }
    results.preview = {
      size: PREVIEW,
      backend,
      open: { inputToPaintMs: opened.inputToPaintMs, processorMs: processorMs(opened.calls) },
      byRadius: Object.fromEntries(
        Object.entries(byRadius).map(([radius, samples]) => [
          radius,
          { inputToPaint: summary(samples.inputToPaintMs), processor: summary(samples.processorMs), samples },
        ])
      ),
    };
    console.log(
      `[bench] ${PREVIEW.label} preview backend=${backend} open->paint ${opened.inputToPaintMs.toFixed(1)} ms`
    );
    for (const [radius, samples] of Object.entries(byRadius)) {
      console.log(
        `[bench] ${PREVIEW.label} preview radius ${radius}: input->paint ${fmt(samples.inputToPaintMs)}; processor ${fmt(samples.processorMs)}`
      );
    }
    await page.keyboard.press('Escape');
    await page.context().close();
  });

  test(`apply at ${APPLY.label}, budget ${APPLY.budgetMs} ms`, async ({ baseURL }) => {
    const page = await openApp(baseURL!);
    await openPhoto(page, APPLY);
    const byRadius: Record<string, { inputToPaintMs: number[]; processorMs: number[]; previewToPaintMs: number[] }> =
      {};
    for (const radius of RADII) {
      const samples = { inputToPaintMs: [] as number[], processorMs: [] as number[], previewToPaintMs: [] as number[] };
      byRadius[radius] = samples;
      for (let run = 0; run < RUNS; run++) {
        await openDialog(page);
        await settle(page);
        await typeRadius(page, radius === 1 ? 1.1 : radius - 0.1);
        await call(page, 'waitForProcessorPaint');
        await typeRadius(page, radius);
        samples.previewToPaintMs.push((await call(page, 'waitForProcessorPaint')).inputToPaintMs);
        await settle(page);
        const before = await page.locator(HISTORY_ROW).count();
        // From Enter to the paint after the commit's processor call. (Not the History row count: after
        // the undo below, the next OK replaces the undone row, so the count does not grow.)
        await page.keyboard.press('Enter');
        const { inputToPaintMs, calls } = await call(page, 'waitForProcessorPaint');
        await expect(page.getByRole('dialog', { name: 'Gaussian Blur' })).toBeHidden();
        await expect(page.locator(HISTORY_ROW)).toHaveCount(run === 0 && radius === RADII[0] ? before + 1 : before);
        await page.waitForTimeout(300);
        samples.inputToPaintMs.push(inputToPaintMs);
        samples.processorMs.push(...processorMs(calls));
        await getUndoButton(page).click();
        await expect(getUndoButton(page)).toBeDisabled();
        await page.waitForTimeout(500);
      }
      console.log(
        `[bench] ${APPLY.label} apply radius ${radius}: Enter->paint ${fmt(samples.inputToPaintMs)}; processor ${fmt(samples.processorMs)}; preview ${fmt(samples.previewToPaintMs)}`
      );
    }
    results.apply = {
      size: APPLY,
      byRadius: Object.fromEntries(
        Object.entries(byRadius).map(([radius, samples]) => [
          radius,
          {
            enterToPaint: summary(samples.inputToPaintMs),
            processor: summary(samples.processorMs),
            preview: summary(samples.previewToPaintMs),
            samples,
          },
        ])
      ),
    };
    await page.context().close();
  });
});
