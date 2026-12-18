/**
 * PEWORK-1029 (audit A10): the filter stress ladder, on demand and local only. NOT a test: only
 * `e2e/bench/playwright.bench.config.ts` collects `*.bench.ts`, no workflow runs it
 * (scripts/__tests__/filter-qualification-ci-isolation.test.mjs pins that), and it REFUSES to run unless
 *   - `PH_STRESS=1` is set (otherwise every test here is skipped, so a plain `PH_BENCH=1` bench run is unaffected);
 *   - it holds the machine's heavy slot under `ph-heavy` with `PH_HEAVY_REQUIRE_PROTECTION=1` (an idle machine:
 *     pushing a GPU to its limit beside another heavy run measures the other run);
 *   - the page's WebGL2 renderer classifies as HARDWARE (`classifyWebGLRenderer`): a SwiftShader, llvmpipe,
 *     virtual or masked renderer has no limits worth recording, so the run fails before any case.
 *
 *   PH_STRESS=1 npm run stress:filters
 *   PH_STRESS=1 PH_STRESS_MAX_MP=40 PH_STRESS_RADII=10 npm run stress:filters
 *
 * WHAT IT DOES. For the WebGL2 runner's Gaussian (each radius in `PH_STRESS_RADII`, default 10,64) and Invert,
 * it walks the size ladder of `filter-stress-ladder.ts` (4..25 MP, then the fixed above-cap steps 32, 40, 48 and
 * 64 MP up to `PH_STRESS_MAX_MP`, an integer in [25, 64], default 64; radii are integers in [1, 64]) through the runner called directly in the page (the kernel phase: no UI, no processor cap), with
 * a step-back bisection after a crash, a lost context, a timeout or an RSS over the ceiling, and the
 * `MAX_TEXTURE_SIZE +- 1` strips, each judged against the contract (over the limit must be refused). Every case
 * runs in a FRESH browser context, under a wall-clock cap (`caseWallCapMs`), with the browser's process-tree
 * RSS sampled (`process-memory.ts`; Metal allocations are only partly visible as RSS).
 *
 * CONTAINMENT. Every knob is validated at startup (`readStressEnv`: a typo is a refusal, never NaN). Each case
 * first re-reads the renderer in its fresh context: Chrome can fall back to SwiftShader after repeated
 * GPU-process crashes, and a case on any renderer other than the fingerprint's ABORTS the run (recorded, then
 * `complete: false`). A watchdog samples the browser's RSS every 250 ms during the case and KILLS the browser
 * this bench launched (only that process tree, through its own `BrowserServer`) when it passes the ceiling.
 * After a crash, lost context, timeout, RSS breach or unexplained error the browser server is closed and
 * relaunched, so a hung allocation never overlaps the next case. Every series is bounded by the planner's
 * step cap. The record is rewritten atomically after EVERY case (`complete: false` until the end), so a throw
 * loses at most the case in flight. The record
 * (`ph.filter-stress-ladder/1`, `filter-stress-ladder-record.ts`, with the same hardware fingerprint as the
 * qualifier's receipt) goes to `test-results/filter-stress/<ts>.ladder.json`.
 *
 * It writes NO `ph.filter-stress-receipt/1` (`filter-stress-receipt.ts`, the PEWORK-1028 qualifier's input):
 * receipt cases are PROCESSOR-phase cases (preview, apply, undo, redo) with `planFilterPeak` bytes and >= 3
 * repetitions, and kernel cases are neither. NOT YET (handoff, see docs/briefs/filter-gpu-qualification.md):
 * those processor phases and the receipt they write, stacks and selections, fault injection
 * (`WEBGL_lose_context`, cancel, stale store), leak loops, and oracle byte-equality on a probe grid.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, test, type Browser, type BrowserServer, type Page } from '@playwright/test';

import { classifyWebGLRenderer, type WebGLRendererRecord } from '../../src/engine/verification/webgl-renderer-record';
import { ProcessTreeSampler } from './process-memory';
import {
  buildLadder,
  caseWallCapMs,
  classifyStressError,
  createLadderState,
  isFailure,
  nextCase,
  readStressEnv,
  recordOutcome,
  type StressCase,
  type StressOutcome,
} from './filter-stress-ladder';
import {
  serializeStressLadderRecord,
  STRESS_LADDER_SCHEMA,
  summarizeSeries,
  type StressCaseRecord,
} from './filter-stress-ladder-record';
import { fingerprintFromObservation } from './filter-stress-receipt';
import type { KernelOp } from './filter-cost-page';

type PageModule = typeof import('./filter-cost-page');
type GpuInfo = Awaited<ReturnType<PageModule['gpuInfo']>>;

const ENABLED = process.env.PH_STRESS === '1';
const PAGE_MODULE = '/e2e/bench/filter-cost-page.ts';
const WATCHDOG_MS = 250;
const CLOSE_GRACE_MS = 30_000;

type Series = { filter: string; radius: number; op: (radius: number) => KernelOp };
const seriesFor = (radii: readonly number[]): Series[] => [
  ...radii.map((radius) => ({
    filter: 'blur.gaussian',
    radius,
    op: (r: number): KernelOp => ({ kind: 'gaussian-webgl2-runner', radius: r }),
  })),
  { filter: 'adjustment.invert', radius: 0, op: (): KernelOp => ({ kind: 'invert-webgl2-runner' }) },
];

/** The decoder pilot's rule: the heavy slot must be held, by a live ancestor, with protection required. */
function requireIdleHeavySlot(): void {
  if (process.env.PH_HEAVY_REQUIRE_PROTECTION !== '1' || process.env.PH_HEAVY_HELD !== '1')
    throw new Error('refusing: run it as `PH_STRESS=1 npm run stress:filters` (ph-heavy, protection required)');
  // Playwright may load this file as CommonJS; check the ESM lock helpers in a short-lived child whose
  // ancestors include this runner (the same check as e2e/bench/decoder-qualification.bench.ts).
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { listHolders } from './scripts/lib/ph-lock/index.mjs';
    import { ancestorPids } from './scripts/lib/ph-lock/suite-exclusion.mjs';
    import { processStartToken } from './scripts/lib/process-identity.mjs';
    const ancestors = new Set(ancestorPids());
    if (!listHolders({ className: 'heavy' }).some(h => ancestors.has(h.pid) &&
      h.startToken && processStartToken(h.pid) === h.startToken)) process.exit(1);
  `,
    ],
    { stdio: 'pipe', timeout: 10_000 }
  );
}

let server: BrowserServer | null = null;
let browser: Browser | null = null;
let sampler: ProcessTreeSampler | null = null;

/** Launches the browser this bench owns. Only this process tree is ever sampled or killed. */
async function launch(): Promise<void> {
  server = await chromium.launchServer({
    channel: 'chrome',
    headless: true,
    args: ['--js-flags=--expose-gc', '--enable-precise-memory-info'],
  });
  browser = await chromium.connect(server.wsEndpoint());
  sampler = new ProcessTreeSampler(server.process().pid!);
}

/** Closes (or, when it does not answer, kills) the browser this bench launched. */
async function shutdown(): Promise<void> {
  const owned = server;
  const connection = browser;
  server = null;
  browser = null;
  sampler = null;
  await Promise.race([
    connection?.close().catch(() => undefined),
    new Promise((r) => {
      setTimeout(r, CLOSE_GRACE_MS);
    }),
  ]);
  if (owned) {
    const closed = await Promise.race([
      owned.close().then(
        () => true,
        () => false
      ),
      new Promise<boolean>((r) => {
        setTimeout(() => r(false), CLOSE_GRACE_MS);
      }),
    ]);
    if (!closed) await owned.kill().catch(() => undefined);
  }
}

async function openPage(baseURL: string): Promise<Page> {
  if (!browser) throw new Error('the bench browser is not running');
  const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await context.route('https://www.googletagmanager.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  );
  const page = await context.newPage();
  page.setDefaultTimeout(600_000);
  await page.goto('/');
  // The app's own module instances, imported where Vite does not rewrite the import (see filter-cost-page.ts).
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

/**
 * Calls an export of the page module. A throw inside the page comes back as `{ thrown: { name, reason,
 * message } }`, so the typed `reason` of a `FilterGpuUnavailableError` (PEWORK-1027) survives serialisation.
 */
const callPage = async <T>(page: Page, name: keyof PageModule, ...args: unknown[]): Promise<T> => {
  const result = (await page.evaluate(
    async ({ url, name: exported, args: inner }) => {
      try {
        const module = (await import(/* @vite-ignore */ url)) as Record<string, (...a: unknown[]) => unknown>;
        return { value: await module[exported]!(...inner) };
      } catch (error) {
        const e = error as { name?: unknown; reason?: unknown; message?: unknown };
        return {
          thrown: {
            name: typeof e?.name === 'string' ? e.name : 'Error',
            reason: typeof e?.reason === 'string' ? e.reason : null,
            message: typeof e?.message === 'string' ? e.message : String(error),
          },
        };
      }
    },
    { url: PAGE_MODULE, name: name as string, args }
  )) as { value?: T; thrown?: { name: string; reason: string | null; message: string } };
  if (result.thrown) throw Object.assign(new Error(result.thrown.message), result.thrown);
  return result.value as T;
};

const classify = (gpu: GpuInfo): WebGLRendererRecord =>
  gpu.webgl2
    ? classifyWebGLRenderer({
        available: true,
        unmasked: gpu.unmasked,
        vendor: gpu.vendor,
        renderer: gpu.renderer,
        maxTextureSize: gpu.maxTextureSize,
      })
    : classifyWebGLRenderer({ available: false });

/** The error text kept in the record: `name[reason]: message`, so the reason reaches `receiptOutcome`. */
const describeError = (caught: unknown): string => {
  const e = caught as { name?: unknown; reason?: unknown; message?: unknown };
  const reason = typeof e?.reason === 'string' && e.reason !== '' ? `[${e.reason}]` : '';
  const name = typeof e?.name === 'string' ? e.name : 'Error';
  const message = typeof e?.message === 'string' ? e.message : String(caught);
  return `${name}${reason}: ${message}`.slice(0, 1000);
};

/**
 * One case in a fresh context, under its wall cap and the live RSS watchdog. A crash, a timeout or an
 * exception is an outcome, not a harness failure. A renderer change is an `error` case the caller aborts on.
 */
async function runCase(
  baseURL: string,
  series: Series,
  c: StressCase,
  expectedRenderer: string,
  rssCeilingMiB: number
): Promise<StressCaseRecord> {
  if (!server || !sampler) await launch();
  const capMs = caseWallCapMs(c.pixels);
  let page: Page | null = null;
  let outcome: StressOutcome = 'completed';
  let error: string | null = null;
  let wallMs: number | null = null;
  let gpuKind: StressCaseRecord['gpuKind'] = null;
  let gpuRenderer: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  let breachMiB: number | null = null;
  const owned = server!;
  const watch = sampler!;
  const watchdog = setInterval(() => {
    watch
      .sample()
      .then((sample) => {
        if (breachMiB === null && sample.totalMiB > rssCeilingMiB) {
          breachMiB = sample.totalMiB;
          void owned.kill().catch(() => undefined); // only the browser this bench launched
        }
      })
      .catch(() => undefined);
  }, WATCHDOG_MS);
  watch.start();
  try {
    page = await openPage(baseURL);
    const crashed = new Promise<never>((_, reject) => {
      page!.once('crash', () => reject(Object.assign(new Error('page crashed'), { name: 'PageCrash' })));
    });
    crashed.catch(() => undefined); // a crash after the race settled is not an unhandled rejection
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`timeout after ${capMs} ms`), { name: 'CaseTimeout' })),
        capMs
      );
    });
    const work = (async () => {
      // The renderer of THIS context, before anything runs in it.
      const record = classify(await callPage<GpuInfo>(page!, 'gpuInfo'));
      gpuKind = record.kind;
      gpuRenderer = record.renderer;
      if (record.kind !== 'hardware' || record.renderer !== expectedRenderer)
        throw Object.assign(new Error(`the renderer is now ${record.kind}: ${record.renderer}`), {
          name: 'RendererChanged',
        });
      await callPage(page!, 'prepareSource', c.width, c.height);
      const started = Date.now();
      await callPage(page!, 'runKernel', series.op(series.radius));
      wallMs = Date.now() - started;
    })();
    await Promise.race([work, crashed, timedOut]);
  } catch (caught) {
    error = describeError(caught);
    outcome = (caught as { name?: unknown })?.name === 'CaseTimeout' ? 'timeout' : classifyStressError(caught);
  } finally {
    clearTimeout(timer);
    clearInterval(watchdog);
  }
  const peak = await watch.stop().catch(() => ({ totalMiB: 0 }));
  if (breachMiB !== null || (outcome === 'completed' && peak.totalMiB > rssCeilingMiB)) {
    outcome = 'over-ceiling';
    error = `browser RSS ${Math.max(breachMiB ?? 0, peak.totalMiB).toFixed(0)} MiB over the ${rssCeilingMiB} MiB ceiling`;
  }
  if (isFailure(outcome)) {
    // The browser may still hold a hung allocation, or be dead: never let it overlap the next case.
    await shutdown();
  } else {
    await Promise.race([
      page
        ?.context()
        .close()
        .catch(() => undefined),
      new Promise((r) => {
        setTimeout(r, CLOSE_GRACE_MS);
      }),
    ]);
  }
  const record: StressCaseRecord = {
    filter: series.filter,
    radius: series.radius,
    label: c.label,
    shape: c.shape,
    width: c.width,
    height: c.height,
    expect: c.expect,
    outcome,
    wallMs,
    peakRssMiB: Math.round(Math.max(peak.totalMiB, breachMiB ?? 0)),
    error: outcome === 'completed' ? null : error,
    gpuKind,
    gpuRenderer,
  };
  console.log(
    `[stress] ${series.filter} r=${series.radius} ${c.label} ${c.width}x${c.height}: ${outcome}` +
      (wallMs !== null ? ` ${wallMs} ms` : '') +
      ` peak ${record.peakRssMiB} MiB on ${gpuKind ?? '?'}${error ? ` (${error.slice(0, 120)})` : ''}`
  );
  return record;
}

/** Writes `text` to `file` atomically (a temporary file in the same directory, then rename). */
async function writeAtomically(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, file);
}

test.describe('filter stress ladder (PEWORK-1029)', () => {
  test.skip(!ENABLED, 'stress only: PH_STRESS=1 npm run stress:filters');
  test.describe.configure({ mode: 'serial', timeout: 6 * 60 * 60_000 });

  test.beforeAll(async () => {
    requireIdleHeavySlot();
    await launch();
  });

  test.afterAll(async () => {
    await shutdown();
  });

  test('ladder, bisection and texture-limit strips on this machine', async ({ baseURL }) => {
    if (!baseURL) throw new Error('missing the bench base URL');
    const env = readStressEnv(process.env, os.totalmem() / 2 ** 20);
    if (!env.ok) throw new Error(`refusing: ${env.reason}`);
    const { radii, maxMegapixels, rssCeilingMiB } = env.value;

    const probePage = await openPage(baseURL);
    const gpu = await callPage<GpuInfo>(probePage, 'gpuInfo');
    // The UA-CH values the fingerprint is formatted from (the same ones the app reads at startup).
    const uaCh = await probePage.evaluate(async () => {
      type UaData = {
        platform: string;
        getHighEntropyValues(
          hints: string[]
        ): Promise<{ platformVersion?: string; fullVersionList?: { brand: string; version: string }[] }>;
      };
      const data = (navigator as Navigator & { userAgentData?: UaData }).userAgentData;
      if (!data) return null;
      const values = await data.getHighEntropyValues(['platformVersion', 'fullVersionList']);
      const chrome = values.fullVersionList?.find((entry) => /^(Google Chrome|Chromium)$/.test(entry.brand));
      return {
        platform: data.platform,
        platformVersion: values.platformVersion ?? '',
        fullVersion: chrome?.version ?? '',
      };
    });
    await probePage.context().close();
    if (!gpu.webgl2) throw new Error('refusing: no WebGL2 context in this browser');
    const record = classify(gpu);
    console.log(`[stress] renderer ${record.kind} (${record.basis}): ${record.renderer}`);
    if (record.kind !== 'hardware' || record.maxTextureSize === null)
      throw new Error(`refusing: the WebGL2 renderer is ${record.kind}, not a hardware GPU: ${record.renderer}`);
    const fingerprint = fingerprintFromObservation({
      gpuVendor: gpu.vendor,
      renderer: gpu.renderer,
      unmasked: record.unmasked,
      browserFullVersion: uaCh?.fullVersion,
      platform: uaCh?.platform,
      platformVersion: uaCh?.platformVersion,
      deviceMemory: gpu.deviceMemory,
      hardwareConcurrency: gpu.hardwareConcurrency,
    });
    if (typeof fingerprint === 'string') throw new Error(`refusing: no hardware fingerprint: ${fingerprint}`);

    const ladder = buildLadder({ maxTextureSize: record.maxTextureSize, maxMegapixels });
    if (!ladder.ok) throw new Error(`refusing: ${ladder.reason}`);
    const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain=v1', '-z'], { encoding: 'utf8' }).length > 0;
    const directory = path.join(process.cwd(), 'test-results', 'filter-stress');
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${Date.now()}.ladder.json`);
    const ranAt = new Date().toISOString();
    const cases: StressCaseRecord[] = [];
    const save = (complete: boolean, abortReason: string | null) =>
      writeAtomically(
        file,
        serializeStressLadderRecord({
          schema: STRESS_LADDER_SCHEMA,
          ranAt,
          gitSha,
          dirty,
          fingerprint,
          gpu: { maxTextureSize: record.maxTextureSize, angleBackend: record.angleBackend, driver: record.driver },
          complete,
          abortReason,
          cases,
          series: summarizeSeries(cases),
        })
      );
    /** Runs and records one case; returns the abort reason when the renderer changed under it. */
    const step = async (series: Series, c: StressCase): Promise<StressCaseRecord> => {
      const result = await runCase(baseURL, series, c, fingerprint.renderer, rssCeilingMiB);
      cases.push(result);
      const changed =
        result.gpuKind !== null && (result.gpuKind !== 'hardware' || result.gpuRenderer !== fingerprint.renderer);
      if (changed) {
        const reason = `the renderer changed to ${result.gpuKind} (${String(result.gpuRenderer)}); run aborted`;
        await save(false, reason);
        throw new Error(`[stress] ${reason}; partial record ${file}`);
      }
      await save(false, null);
      return result;
    };

    for (const series of seriesFor(radii)) {
      const start = createLadderState(ladder.value.squares);
      if (!start.ok) throw new Error(start.reason);
      let state = start.value;
      for (let c = nextCase(state); c !== null; c = nextCase(state)) {
        const result = await step(series, c);
        const next = recordOutcome(state, c, result.outcome);
        if (!next.ok) throw new Error(next.reason);
        state = next.value;
      }
      if (state.stepCapReached) console.log(`[stress] ${series.filter} r=${series.radius}: stopped at the step cap`);
      for (const strip of ladder.value.strips) await step(series, strip);
    }
    await save(true, null);
    for (const s of summarizeSeries(cases))
      console.log(
        `[stress] ${s.filter} r=${s.radius}: largest completed ${s.largestCompletedPixels ?? '-'} px, first failed ${s.firstFailedPixels ?? '-'} px, first refused ${s.firstRefusedPixels ?? '-'} px, strips missed ${s.stripsMissed}`
      );
    console.log(`[stress] wrote ${file}`);
  });
});
