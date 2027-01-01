/**
 * PEWORK-213 (pass 3): a 200-stroke undo/redo leak audit of the REAL application, on a 4 megapixel document.
 *
 * It drives the application's own brush path (the Draw tool, a CPU 2D canvas: the repository has no GPU stroke
 * path), so what it can prove is limited to what a page can see about itself. What "leak" means, what the
 * numbers are and what they cannot show is written once, in `helpers/leak-audit.ts` (which is unit tested)
 * and in docs/implementation/ph-gpu-verification-harness.md. In short: JS heap, DOM nodes, event listeners,
 * canvas elements and live canvas/bitmap objects, read after a forced garbage collection once the page has
 * stopped changing. GPU memory, native backing stores and other processes are NOT seen; the resident memory of
 * the browser process tree is sampled from outside and reported as ADVISORY only.
 *
 * The run: 20 blocks of (10 strokes, 5 undos, 3 redos) = 200 strokes, 160 of them visible at the end and 40 thrown
 * away by the redo-tail truncation that a stroke after an undo causes. At every block it checks the history panel
 * against a model, the canvas elements against "one thumbnail per visible layer", the heap and DOM against the
 * per-layer rate measured early in the same run, and EVERY pixel of the 4 MP canvas against an oracle computed
 * here (tri-state: ink where it must be, paper where it must be, a blend only in a one-pixel anti-aliasing band).
 * Then: undo and redo over states already visited must leave nothing behind; a full rewind must return the canvas
 * elements to the baseline and the pixels to paper; a full replay must restore the pixels; and discarding the
 * document must return canvases, listeners and history to the baseline.
 *
 * FINDING, recorded rather than fixed (the audit does not touch application code): after the document is discarded
 * the page still holds live OffscreenCanvas and ImageBitmap objects and some JS heap. Their counts are
 * held to ceilings derived from the measurement, so the test fails if the retention grows. The harness document
 * ("App finding B") shows that, in the Vite development server this audit runs against, most of them are held by
 * React's development-only `_debugStack`, not by an application cache.
 *
 * OPT-IN. This spec is not collected by a default `playwright test`: `playwright.config.ts` ignores it unless
 * `PH_LEAK_AUDIT=1` is set (see `e2e/global-setup/opt-in-specs.ts`). On the pinned Chrome for Testing 156 on Linux
 * and Windows its first `Runtime.queryObjects` never returned and took a CI shard past its budget; the audit has
 * only ever been calibrated on macOS arm64. Run it with `npm run test:e2e:leak-audit`, or on a CI runner with
 * `npm run test:e2e:mirror -- --spec e2e/gpu-harness-leak-audit.spec.ts --platform linux` (the focused workflow sets
 * the variable). It never retries, and every protocol call, and the whole run, is time-bounded: see
 * `helpers/leak-audit-cdp.ts`, which also explains what it records when a call does not answer.
 */
import { writeFileSync } from 'node:fs';

import { ProcessTreeSampler, type MemorySample } from './bench/process-memory';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { acceptDiscardPrompt, expectNoDiscardPrompt } from './helpers/discard-prompt';
import {
  AUDIT_BLOCK_COUNT,
  AUDIT_DOCUMENT,
  DISCARD_CEILINGS,
  AUDIT_STROKE_WIDTH,
  HistoryModel,
  auditStroke,
  blockSteps,
  classifyRaster,
  expectedRegions,
  judgeChurn,
  judgeCheckpoints,
  judgeExactCheckpoint,
  judgeDiscard,
  predictAfterBlocks,
  rasterMatches,
  snapshotKey,
  type AuditCheckpoint,
  type AuditSnapshot,
  type AuditStep,
  type RasterVerdict,
} from './helpers/leak-audit';
import {
  WATCHED_CDP_EVENTS,
  WATCHED_PAGE_EVENTS,
  blankPageQueryObjectsProbe,
  createAuditContext,
  readDocumentCounts,
  settledSnapshot,
  watchEvents,
  type BlankSession,
  type CdpSend,
  type EventSource,
  type StallProbe,
} from './helpers/leak-audit-cdp';
import { clickToolButton } from './helpers/toolbar-helpers';
import { LEAK_AUDIT_BUDGET_MS, LEAK_AUDIT_CDP_CALL_TIMEOUT_MS, LEAK_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/** How long the canvas may take to show a state, and the gap between two looks at it. */
const SETTLE_POLL_MS = 250;
const RASTER_TIMEOUT_MS = 10_000;
/** Undo/redo rounds allowed before the page must have stopped changing, and the size of the measured batches. */
const MAX_REPLAY_ROUNDS = 8;
const CHURN_BATCHES = 3;
const CHURN_ROUNDS_PER_BATCH = 10;

/** Runs the oracle over the whole canvas, inside the page: the 16 MB raster never leaves it. */
async function readRasterVerdict(page: Page, visible: readonly number[]): Promise<RasterVerdict> {
  return page.evaluate(
    ({ source, regions, width, height }) => {
      const classify = new Function(`return (${source})`)() as typeof classifyRaster;
      const canvas = document.querySelector('[data-testid="workspace-canvas"]') as HTMLCanvasElement;
      if (canvas.width !== width || canvas.height !== height) {
        throw new Error(`the canvas is ${canvas.width} x ${canvas.height}, the audit expects ${width} x ${height}`);
      }
      const data = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
      return classify(data, width, height, regions);
    },
    {
      source: classifyRaster.toString(),
      regions: expectedRegions(visible),
      width: AUDIT_DOCUMENT.width,
      height: AUDIT_DOCUMENT.height,
    }
  );
}

/** The canvas shows exactly `visible`: polled, because the redraw after an undo or redo is asynchronous. */
async function expectRaster(page: Page, visible: readonly number[], what: string): Promise<RasterVerdict> {
  const deadline = Date.now() + RASTER_TIMEOUT_MS;
  let verdict = await readRasterVerdict(page, visible);
  while (!rasterMatches(verdict) && Date.now() < deadline) {
    await page.waitForTimeout(SETTLE_POLL_MS);
    verdict = await readRasterVerdict(page, visible);
  }
  expect(
    rasterMatches(verdict),
    `${what}: the 4 MP raster still differs from the oracle after ${RASTER_TIMEOUT_MS} ms, for ${visible.length} visible strokes: ${JSON.stringify(verdict)}`
  ).toBe(true);
  return verdict;
}

async function newDocument(page: Page, acceptDiscard: boolean): Promise<void> {
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  if (acceptDiscard) await acceptDiscardPrompt(page);
  else await expectNoDiscardPrompt(page);
  await page.getByTestId('new-image-width-input').fill(String(AUDIT_DOCUMENT.width));
  await page.getByTestId('new-image-height-input').fill(String(AUDIT_DOCUMENT.height));
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
  await expect(getWorkspaceCanvas(page)).toBeVisible();
}

/** Everything measured so far, filled in phase by phase so that a FAILING run still reports what it saw. */
const report: Record<string, unknown> = {};

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

test.describe('200-stroke undo/redo leak audit on a 4 MP document (PEWORK-213)', () => {
  // A hang is deterministic, and failOnFlakyTests makes a pass after a retry a failure anyway: a retry would only
  // repeat the whole budget. CI retries every other test twice; this one is not run twice.
  test.describe.configure({ retries: 0 });

  // Playwright requires the first parameter of a hook to be an object pattern, even when it takes no fixture.
  // eslint-disable-next-line no-empty-pattern
  test.afterEach(async ({}, testInfo: TestInfo) => {
    const reportText = JSON.stringify(report, null, 2);
    await testInfo.attach('leak-audit.json', { body: reportText, contentType: 'application/json' });
    // A passing test's output directory is removed by Playwright, so a copy can be asked for by path to keep the numbers.
    const reportPath = process.env.PH_LEAK_AUDIT_REPORT;
    if (reportPath) writeFileSync(reportPath, reportText);
  });

  test('heap, canvases, history and every pixel stay inside the model through 200 strokes, 160 undos and 160 redos', async ({
    page,
    context,
    browser,
  }, testInfo: TestInfo) => {
    test.setTimeout(LEAK_AUDIT_TEST_TIMEOUT_MS);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await newDocument(page, false);
    const size = await readWorkspaceDocumentSize(page, 'leak audit');
    expect(size).toEqual(AUDIT_DOCUMENT);

    // The Draw tool, solid red, 4 px: a stroke's interior is exactly (255, 0, 0, 255) and its two long edges sit on pixel rows.
    await clickToolButton(page, 'draw');
    await page.locator('#alpha-slider').fill('1');
    await page.locator('#size-slider').fill(String(AUDIT_STROKE_WIDTH));
    await setForegroundColor(page, '#ff0000', true);
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('leak audit: no canvas bounding box');

    const cdp = await context.newCDPSession(page);
    await cdp.send('Runtime.enable');
    await cdp.send('HeapProfiler.enable');
    await cdp.send('Inspector.enable');
    const send: CdpSend = (method, params) => cdp.send(method as never, params as never);

    // Every reading goes through this: each protocol call is time-bounded and logged, the whole audit has a budget,
    // and when a call does not answer these probes say whether the page, the call or the browser build is stuck.
    const openBlankPage = async (): Promise<BlankSession> => {
      const blank = await context.newPage();
      const session = await context.newCDPSession(blank);
      await session.send('Runtime.enable');
      return { send: (method, params) => session.send(method as never, params as never), close: () => blank.close() };
    };
    const stallProbes = (): StallProbe[] => [
      {
        name: 'same page, Runtime.evaluate(1 + 1)',
        run: async () =>
          (await cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true })).result.value,
      },
      { name: 'same page, page.evaluate(performance.now())', run: () => page.evaluate(() => performance.now()) },
      { name: 'same page, Runtime.getHeapUsage', run: () => cdp.send('Runtime.getHeapUsage') },
      {
        name: 'browser, Browser.getVersion',
        run: async () => {
          const session = await browser.newBrowserCDPSession();
          try {
            return (await session.send('Browser.getVersion')).product;
          } finally {
            await session.detach().catch(() => undefined);
          }
        },
      },
      blankPageQueryObjectsProbe(openBlankPage, 'Map'),
      blankPageQueryObjectsProbe(openBlankPage, 'HTMLCanvasElement'),
    ];
    const audit = createAuditContext({
      send,
      readDom: () => page.evaluate(readDocumentCounts),
      pause: (ms) => page.waitForTimeout(ms),
      budgetMs: LEAK_AUDIT_BUDGET_MS,
      callTimeoutMs: LEAK_AUDIT_CDP_CALL_TIMEOUT_MS,
      stallProbes,
    });
    watchEvents(cdp as unknown as EventSource, WATCHED_CDP_EVENTS, audit.log, 'cdp ');
    watchEvents(page as unknown as EventSource, WATCHED_PAGE_EVENTS, audit.log, 'page ');
    // The calls and events are written into the report from the start, so a run that fails or stalls reports them too.
    Object.assign(report, { cdp: audit.log });

    // Resident memory of the whole browser process tree, from outside: ADVISORY. `ps` does not exist on Windows.
    let sampler: ProcessTreeSampler | null = null;
    if (process.platform !== 'win32') {
      const browserSession = await browser.newBrowserCDPSession();
      const info = await browserSession.send('SystemInfo.getProcessInfo');
      const root = info.processInfo.find((process) => process.type === 'browser');
      if (root) sampler = new ProcessTreeSampler(root.id);
    }

    const baseline = await settledSnapshot(audit, 'the empty document');
    Object.assign(report, { chrome: browser.version(), platform: `${process.platform} ${process.arch}`, baseline });
    expect(baseline.historyRows, 'the new document opens with one history row').toBe(1);
    expect(baseline.currentFromNewest).toBe(0);
    expect(baseline.liveHtmlCanvas, 'every live canvas of the empty document is in the document').toBe(
      baseline.domCanvases
    );
    const rssStart: MemorySample | null = sampler ? await sampler.sample() : null;
    sampler?.start();

    const undo = () => page.getByTestId('undo-button').click();
    const redo = () => page.getByTestId('redo-button').click();
    const drawStroke = async (index: number) => {
      const stroke = auditStroke(index);
      const from = documentToCanvasOffset(box, stroke.x0, stroke.y, size);
      const to = documentToCanvasOffset(box, stroke.x1, stroke.y, size);
      await page.mouse.move(box.x + from.x, box.y + from.y);
      await page.mouse.down();
      await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 3 });
      await page.mouse.up();
    };
    const perform = async (step: AuditStep) => {
      if (step.kind === 'stroke') await drawStroke(step.index);
      else if (step.kind === 'undo') await undo();
      else await redo();
    };

    // 1. The interleaved run, with a checkpoint after every block.
    const checkpoints: AuditCheckpoint[] = [];
    const model = new HistoryModel();
    for (let block = 0; block < AUDIT_BLOCK_COUNT; block++) {
      audit.budget.assertRemaining(`block ${block + 1}`);
      for (const step of blockSteps(block)) {
        await perform(step);
        model.apply(step);
      }
      const prediction = predictAfterBlocks(block + 1);
      expect(model.visible(), `block ${block + 1}: the model and the prediction agree`).toEqual(prediction.visible);
      const snapshot = await settledSnapshot(audit, `block ${block + 1}`);
      await expectRaster(page, prediction.visible, `block ${block + 1}`);
      checkpoints.push({ label: `block ${block + 1}`, visibleLayers: prediction.visible.length, snapshot });
      // Fail at the first bad block rather than after the whole run: these are exact, not statistical.
      expect(
        judgeExactCheckpoint(
          checkpoints[block]!,
          { blocks: block + 1, prediction },
          {
            domCanvases: baseline.domCanvases,
            historyRows: baseline.historyRows,
          }
        ),
        `block ${block + 1} against the model`
      ).toEqual([]);
    }
    Object.assign(report, { checkpoints });
    const end = predictAfterBlocks(AUDIT_BLOCK_COUNT);
    expect(end.length, 'the model: 163 history states').toBe(163);
    expect(checkpoints[AUDIT_BLOCK_COUNT - 1]!.snapshot.historyRows).toBe(163);
    expect(end.visible).toHaveLength(160);

    // 2. Undo and redo over states the run has already visited: nothing countable may be left behind. The first replay of
    //    a state fills caches that a stroke's own commit does not, so replay rounds (with the page allowed to settle after
    //    each) until two consecutive readings agree; that reading is the reference. If they never agree, undo and redo
    //    keep adding objects, which is the very thing being looked for.
    const churnRound = async () => {
      for (let i = 0; i < 5; i++) await undo();
      for (let i = 0; i < 5; i++) await redo();
    };
    let reference: AuditSnapshot | null = null;
    let previousRound = await settledSnapshot(audit, 'before the churn');
    let replayRounds = 0;
    while (reference === null && replayRounds < MAX_REPLAY_ROUNDS) {
      replayRounds++;
      audit.budget.assertRemaining(`replay round ${replayRounds}`);
      await churnRound();
      const round = await settledSnapshot(audit, `replay round ${replayRounds}`);
      if (snapshotKey(round) === snapshotKey(previousRound)) reference = round;
      previousRound = round;
    }
    expect(
      reference,
      `undo and redo over visited states still changed the page after ${MAX_REPLAY_ROUNDS} rounds: ${snapshotKey(previousRound)}`
    ).not.toBeNull();
    // Then three batches of ten rapid rounds (100 undos and redos each), one reading after each batch.
    const churnReadings: AuditSnapshot[] = [];
    for (let batch = 0; batch < CHURN_BATCHES; batch++) {
      for (let round = 0; round < CHURN_ROUNDS_PER_BATCH; round++) {
        audit.budget.assertRemaining(`churn batch ${batch + 1}, round ${round + 1}`);
        await churnRound();
      }
      churnReadings.push(await settledSnapshot(audit, `churn batch ${batch + 1}`));
    }
    const churn = judgeChurn(reference!, churnReadings, end.visible.length);
    Object.assign(report, {
      replayRoundsToConverge: replayRounds,
      churnReference: reference,
      churnReadings,
      churn: churn.measured,
    });
    expect(
      churn.findings,
      `${CHURN_BATCHES} batches of ${CHURN_ROUNDS_PER_BATCH} rounds of 5 undos and 5 redos over visited states`
    ).toEqual([]);
    await expectRaster(page, end.visible, 'after the churn');

    // The checkpoints are judged here, not where they were taken, because the newest one is confirmed by the readings of the
    // churn phase: they are further readings of the same state, and a leak is still there in all of them.
    const interleaved = judgeCheckpoints(
      checkpoints,
      checkpoints.map((_, i) => ({ blocks: i + 1, prediction: predictAfterBlocks(i + 1) })),
      { domCanvases: baseline.domCanvases, historyRows: baseline.historyRows },
      [reference!, ...churnReadings].map((reading) => reading.heapUsedBytes)
    );
    Object.assign(report, { interleaved: interleaved.measured });
    expect(interleaved.findings, 'checkpoints against the model and the early per-layer rate').toEqual([]);

    // 3. Rewind to the opening state: every layer gone, canvases back to the baseline, paper everywhere.
    for (let i = 0; i < end.cursor; i++) {
      audit.budget.assertRemaining(`rewind, undo ${i + 1}`);
      await undo();
    }
    const rewound = await settledSnapshot(audit, 'rewound');
    Object.assign(report, { rewound });
    expect(rewound.domCanvases, 'canvas elements after undoing every layer').toBe(baseline.domCanvases);
    expect(rewound.liveHtmlCanvas, 'no detached canvas after undoing every layer').toBe(baseline.domCanvases);
    expect(rewound.historyRows, 'undone states stay in the panel').toBe(163);
    expect(rewound.currentFromNewest, 'the marker is on the opening state, the first row').toBe(162);
    const rewoundRaster = await expectRaster(page, [], 'rewound to the opening state');
    expect(rewoundRaster.inkPixels, 'no ink anywhere').toBe(0);

    // 4. Replay to the newest state: the pixels and the canvas elements come back.
    for (let i = 0; i < end.cursor; i++) {
      audit.budget.assertRemaining(`replay, redo ${i + 1}`);
      await redo();
    }
    const restored = await settledSnapshot(audit, 'restored');
    Object.assign(report, { restored });
    expect(restored.domCanvases).toBe(baseline.domCanvases + 160);
    expect(restored.liveHtmlCanvas).toBe(restored.domCanvases);
    expect(restored.historyRows).toBe(163);
    expect(restored.currentFromNewest).toBe(end.currentFromNewest);
    const restoredRaster = await expectRaster(page, end.visible, 'replayed to the newest state');
    expect(restoredRaster.inkPixels, 'ink: 160 strokes, each at least 160 x 2 px').toBeGreaterThanOrEqual(
      160 * 160 * 2
    );

    // 5. Discard the document: what is countable must go back to the empty document.
    await newDocument(page, true);
    const discarded = await settledSnapshot(audit, 'after the discard');
    const discard = judgeDiscard(baseline, discarded, DISCARD_CEILINGS);

    const peakResident = sampler ? await sampler.stop() : null;
    const residentMemoryAdvisory =
      rssStart && peakResident
        ? { startMiB: rssStart, peakMiB: peakResident, peakDeltaMiB: peakResident.totalMiB - rssStart.totalMiB }
        : 'not sampled on this platform';
    Object.assign(report, { discarded, discard: discard.measured, residentMemoryAdvisory });
    const last = checkpoints[AUDIT_BLOCK_COUNT - 1]!.snapshot;
    const anchor = checkpoints[1]!.snapshot;
    for (const [type, description] of [
      [
        'heap-growth',
        `stroke 20 to 200: ${mib(last.heapUsedBytes - anchor.heapUsedBytes)} (bound ${mib(interleaved.measured.heapBoundAtEndBytes! - anchor.heapUsedBytes)})`,
      ],
      ['heap-per-layer', `early ${Math.round(interleaved.measured.heapSlopeBytesPerLayer!)} bytes`],
      [
        'live-objects-at-end',
        `OffscreenCanvas ${last.liveOffscreenCanvas}, ImageBitmap ${last.liveImageBitmap}, canvases ${last.domCanvases}, nodes ${last.domNodes}`,
      ],
      ['retained-after-discard', JSON.stringify(discard.retention)],
      ['rss-advisory', JSON.stringify(residentMemoryAdvisory)],
    ] as const) {
      testInfo.annotations.push({ type, description });
    }

    expect(discard.findings, 'after discarding the document').toEqual([]);
    expect(pageErrors, 'uncaught page errors during the audit').toEqual([]);
  });
});
