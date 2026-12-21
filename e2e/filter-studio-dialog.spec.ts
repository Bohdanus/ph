import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo, useAppDefaultTheme } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS, STUDIO_FILTER_12MP_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-248 (FLT-09): `Filter ▸ Noise ▸ Median…`, `Filter ▸ Noise ▸ Dust & Scratches…` and
 * `Filter ▸ Blur ▸ Surface Blur…` end to end. They run in slices on the main thread (no live preview)
 * with progress and Cancel, and commit one history state whose pixels are the CPU reference's.
 *
 * - **Exact** (3 MP): the document's own pixels are kept, the expected result is computed in the page
 *   by `util/studio-filters.ts` (the oracle) from them, and the committed document, undo and redo are
 *   compared with it as a digest of every byte.
 * - **Cancel**: a run is started on a layer where it takes seconds, stopped at a few percent by the
 *   button and by Escape, and the document and the History panel are as they were.
 * - **Responsive** (12 MP): a probe in the page records every long task and the gap between animation
 *   frames while a run goes on; the longest of either is asserted under 200 ms and written to the
 *   test's annotations, with the end to end time.
 *
 * The photographs are built in the page (a gradient, hard-edged blocks and per-pixel noise, with some
 * salt and pepper) and opened through File > Open, so the filters have something to change and the
 * spec needs no large fixture.
 */
const MENU_ITEMS = {
  median: { category: 'noise', item: 'median', title: 'Median', text: 'Median…' },
  dust: { category: 'noise', item: 'dust-scratches', title: 'Dust & Scratches', text: 'Dust & Scratches…' },
  surface: { category: 'blur', item: 'surface-blur', title: 'Surface Blur', text: 'Surface Blur…' },
} as const;
type FilterKey = keyof typeof MENU_ITEMS;

/** What a case types into the dialog, each as the field shows it and as the slider then reads it. */
type Edit = { key: 'radius' | 'threshold'; text: string; valuetext: string };

type Case = {
  filter: FilterKey;
  edits: Edit[];
  /** The same values, for the oracle. */
  params: { radius: number; threshold?: number };
  /** The hint under each field, as the dialog states this app's limits. */
  hints: Record<string, string>;
};

const THREE_MP = { width: 2000, height: 1500 };
const TWELVE_MP = { width: 4000, height: 3000 };
const RUN_TIMEOUT_MS = 120_000;

const CASES: Case[] = [
  {
    filter: 'median',
    edits: [{ key: 'radius', text: '3', valuetext: '3 pixels' }],
    params: { radius: 3 },
    hints: { radius: "Radius 1 to 100 px (this app's limit)" },
  },
  {
    filter: 'surface',
    edits: [
      { key: 'radius', text: '3', valuetext: '3 pixels' },
      { key: 'threshold', text: '25', valuetext: '25 levels' },
    ],
    params: { radius: 3, threshold: 25 },
    hints: { radius: "Radius 1 to 64 px (this app's limit)", threshold: 'Threshold 1 to 255 levels' },
  },
  {
    filter: 'dust',
    edits: [
      { key: 'radius', text: '3', valuetext: '3 pixels' },
      { key: 'threshold', text: '30', valuetext: '30 levels' },
    ],
    params: { radius: 3, threshold: 30 },
    hints: { radius: "Radius 1 to 16 px (this app's limit)", threshold: 'Threshold 0 to 255 levels' },
  },
];

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const dialogOf = (page: Page, filter: FilterKey) => page.getByRole('dialog', { name: MENU_ITEMS[filter].title });
const field = (page: Page, key: string) => page.getByTestId(`filter-dialog-param-${key}-input`);

async function settledHistoryCount(page: Page): Promise<number> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await historyRows(page).count();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { message: 'the History panel settles', intervals: [750], timeout: 15_000 }
    )
    .toBe(true);
  return previous;
}

/** A JPEG of `size`, built and encoded in the page, with detail for the filters to work on. */
async function makePhotoJpeg(page: Page, size: { width: number; height: number }): Promise<Buffer> {
  const base64 = await page.evaluate(async ({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d')!;
    const gradient = context.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#2a4d8f');
    gradient.addColorStop(0.5, '#c9a35a');
    gradient.addColorStop(1, '#3b7a57');
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    let state = 0x2545f491;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let i = 0; i < 60; i++) {
      context.fillStyle = `hsl(${(i * 47) % 360} 55% ${25 + ((i * 7) % 45)}%)`;
      context.fillRect(next() % width, next() % height, 40 + (next() % 400), 40 + (next() % 300));
    }
    const image = context.getImageData(0, 0, width, height);
    const { data } = image;
    for (let i = 0; i < width * height; i++) {
      const noise = (next() >>> 24) % 21;
      data[i * 4] = data[i * 4]! + noise - 10;
      data[i * 4 + 1] = data[i * 4 + 1]! + noise - 10;
      data[i * 4 + 2] = data[i * 4 + 2]! + noise - 10;
      // Dust: a few pixels far from their neighbours.
      if (i % 997 === 0) data.fill(i % 2 === 0 ? 255 : 0, i * 4, i * 4 + 3);
    }
    context.putImageData(image, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('no JPEG'))), 'image/jpeg', 0.9);
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }, size);
  return Buffer.from(base64, 'base64');
}

/** Opens a photograph of `size` through File > Open, as a user opens a file. */
async function openPhoto(page: Page, size: { width: number; height: number }) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const buffer = await makePhotoJpeg(page, size);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles({ name: 'studio-photo.jpg', mimeType: 'image/jpeg', buffer });
  await expect.poll(() => readWorkspaceDocumentSize(page, 'generated photograph'), { timeout: 60_000 }).toEqual(size);
  await expect(page.getByTestId('layer-row')).toHaveCount(1);
}

/** The document's composited pixels, whole, as a digest; the canvas must hold the document at its own size. */
async function readDocument(page: Page, size: { width: number; height: number }): Promise<string> {
  return getWorkspaceCanvas(page).evaluate((node, expected) => {
    const canvas = node as HTMLCanvasElement;
    if (canvas.hasAttribute('data-hidpi-ratio')) {
      throw new Error(`the workspace canvas is at ${canvas.getAttribute('data-hidpi-ratio')}x; exact reads need 1x`);
    }
    if (canvas.width !== expected.width || canvas.height !== expected.height) {
      throw new Error(`the workspace canvas is ${canvas.width}x${canvas.height}, not the document's size`);
    }
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i]!, 0x01000193) >>> 0;
    return hash.toString(16).padStart(8, '0');
  }, size);
}

/** Keeps the document's current pixels in the page, under `window.__studioKept`, for the oracle. */
async function keepDocument(page: Page): Promise<void> {
  await getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    (window as unknown as { __studioKept: unknown }).__studioKept = {
      width: canvas.width,
      height: canvas.height,
      data,
    };
  });
}

/** The oracle's result for the kept pixels, as a digest: `util/studio-filters.ts`, the reference. */
async function oracleDigest(page: Page, testCase: Case): Promise<string> {
  return page.evaluate(
    async ({ filter, params }) => {
      const url = '/src/util/studio-filters.ts';
      const util = (await import(/* @vite-ignore */ url)) as typeof import('../src/util/studio-filters.ts');
      const kept = (window as unknown as { __studioKept: { width: number; height: number; data: Uint8ClampedArray } })
        .__studioKept;
      const out =
        filter === 'median'
          ? util.medianFilter(kept, { radius: params.radius })
          : filter === 'surface'
            ? util.surfaceBlur(kept, { radius: params.radius, threshold: params.threshold! })
            : util.dustAndScratches(kept, { radius: params.radius, threshold: params.threshold! });
      let hash = 0x811c9dc5;
      for (let i = 0; i < out.data.length; i++) hash = Math.imul(hash ^ out.data[i]!, 0x01000193) >>> 0;
      return hash.toString(16).padStart(8, '0');
    },
    { filter: testCase.filter, params: testCase.params }
  );
}

/** Opens a filter's dialog through the Filter menu, as a user does, and checks the menu's names. */
async function openFilter(page: Page, filter: FilterKey) {
  const entry = MENU_ITEMS[filter];
  // A menu or submenu left open by the caller is used as it is: clicking its button again would close it.
  if (!(await page.getByTestId('header-filter-menu').isVisible())) {
    await page.getByTestId('header-filter-menu-button').click();
  }
  if (!(await page.getByTestId(`filter-menu-${entry.category}`).isVisible())) {
    await page.getByTestId(`filter-menu-${entry.category}-button`).click();
  }
  const item = page.getByTestId(`filter-menu-${entry.item}-button`);
  await expect(item).toHaveText(entry.text);
  await item.click();
  await expect(dialogOf(page, filter)).toBeVisible();
  await expect(field(page, 'radius')).toBeFocused();
}

/** Types `text` into a field and waits until its slider reads `valuetext`: the value has been taken. */
async function setField(page: Page, edit: Edit) {
  await field(page, edit.key).fill(edit.text);
  await expect(page.getByTestId(`filter-dialog-param-${edit.key}-slider`)).toHaveAttribute(
    'aria-valuetext',
    edit.valuetext
  );
}

async function expectDocument(page: Page, size: { width: number; height: number }, digest: string, message: string) {
  await expect.poll(() => readDocument(page, size), { message, timeout: 30_000 }).toBe(digest);
}

test.describe('Filter ▸ Noise and Blur: Median, Dust & Scratches, Surface Blur', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('the menu names the three commands, and each dialog states its limits and has no live preview', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const photo = await makePhotoJpeg(page, { width: 300, height: 200 });
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await expectNoDiscardPrompt(page);
    await (await chooser).setFiles({ name: 'small.jpg', mimeType: 'image/jpeg', buffer: photo });
    await expect.poll(() => readWorkspaceDocumentSize(page, 'small photograph')).toEqual({ width: 300, height: 200 });

    await page.getByTestId('header-filter-menu-button').click();
    const submenus = page.getByTestId('header-filter-menu').getByRole('button');
    await expect(submenus).toHaveText(['Filter Gallery…', 'Blur', 'Noise', 'Sharpen', 'Other']);
    await page.getByTestId('filter-menu-blur-button').click();
    await expect(page.getByTestId('filter-menu-blur').getByRole('button')).toHaveText([
      'Gaussian Blur…',
      'Surface Blur…',
    ]);
    await page.getByTestId('filter-menu-noise-button').click();
    await expect(page.getByTestId('filter-menu-noise').getByRole('button')).toHaveText([
      'Median…',
      'Dust & Scratches…',
    ]);

    const before = await settledHistoryCount(page);
    for (const testCase of CASES) {
      await openFilter(page, testCase.filter);
      const dialog = dialogOf(page, testCase.filter);
      for (const [key, hint] of Object.entries(testCase.hints)) {
        await expect(page.getByTestId(`filter-dialog-param-${key}-range`), `${testCase.filter} ${key}`).toHaveText(
          hint
        );
      }
      await expect(page.getByRole('checkbox', { name: 'Preview' })).toHaveCount(0);
      await expect(page.getByTestId('filter-dialog-sliced-note')).toContainText('No live preview.');
      await expect(page.getByTestId('filter-dialog-estimate')).toContainText('This layer has 60,000 pixels.');
      // A value past the cap is held to it.
      await field(page, 'radius').fill('5000');
      const cap = testCase.filter === 'median' ? '100' : testCase.filter === 'surface' ? '64' : '16';
      await expect(page.getByTestId('filter-dialog-param-radius-slider')).toHaveAttribute(
        'aria-valuetext',
        `${cap} pixels`
      );
      // Nothing is previewed: the document is as it was, and no state is recorded, until OK.
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(historyRows(page)).toHaveCount(before);
    }
  });

  for (const testCase of CASES) {
    test(`${MENU_ITEMS[testCase.filter].title}: 3 MP is the reference's bytes, one state, exact undo and redo`, async ({
      page,
    }) => {
      await openPhoto(page, THREE_MP);
      const original = await readDocument(page, THREE_MP);
      await keepDocument(page);
      const before = await settledHistoryCount(page);
      const expected = await oracleDigest(page, testCase);
      expect(expected, 'the filter changes this photograph').not.toBe(original);

      await openFilter(page, testCase.filter);
      for (const edit of testCase.edits) await setField(page, edit);
      // No preview: the document is untouched while the dialog is open.
      await expectDocument(page, THREE_MP, original, 'nothing is previewed');

      await page.getByTestId('filter-dialog-ok').click();
      await expect(dialogOf(page, testCase.filter)).toBeHidden({ timeout: RUN_TIMEOUT_MS });
      await expectDocument(page, THREE_MP, expected, 'OK commits the reference’s bytes');
      await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
      await expect(historyRows(page).first()).toContainText(MENU_ITEMS[testCase.filter].title);

      await getUndoButton(page).click();
      await expectDocument(page, THREE_MP, original, 'undo is exact');
      await getRedoButton(page).click();
      await expectDocument(page, THREE_MP, expected, 'redo replays the stored args to the same bytes');
      await expect(historyRows(page), 'undo and redo add no state').toHaveCount(before + 1);

      // The values are remembered for the session, as the other filter dialogs do.
      await openFilter(page, testCase.filter);
      for (const edit of testCase.edits) await expect(field(page, edit.key)).toHaveValue(edit.text);
      await page.keyboard.press('Escape');
      await expect(dialogOf(page, testCase.filter)).toBeHidden();
    });
  }

  test('Cancel, by its button and by Escape, stops a running filter and leaves the document and history alone', async ({
    page,
  }) => {
    await openPhoto(page, THREE_MP);
    const original = await readDocument(page, THREE_MP);
    const before = await settledHistoryCount(page);

    // Surface Blur at radius 10 takes about 15 s on a layer this size: time enough to stop it.
    await openFilter(page, 'surface');
    await setField(page, { key: 'radius', text: '10', valuetext: '10 pixels' });
    await setField(page, { key: 'threshold', text: '30', valuetext: '30 levels' });
    const progress = page.getByTestId('filter-dialog-progress');

    for (const how of ['button', 'Escape'] as const) {
      await page.getByTestId('filter-dialog-ok').click();
      await expect(progress, `${how}: a progress bar shows`).toBeVisible();
      // It advances while the page stays usable: the value read here is the page's own.
      await expect
        .poll(async () => Number(await progress.getAttribute('aria-valuenow')), {
          message: `${how}: progress rises`,
          timeout: 60_000,
        })
        .toBeGreaterThanOrEqual(2);
      await expect(page.getByTestId('filter-dialog-ok')).toBeDisabled();
      await expect(page.getByTestId('filter-dialog-cancel')).toBeEnabled();

      const pressed = Date.now();
      if (how === 'button') await page.getByTestId('filter-dialog-cancel').click();
      else await page.keyboard.press('Escape');

      await expect(progress, `${how}: the bar goes away`).toBeHidden({ timeout: 30_000 });
      // The run itself stops at its next slice boundary; one that only noticed Cancel when it was
      // over would take the rest of its 15 seconds.
      expect(Date.now() - pressed, `${how}: milliseconds from Cancel to the run stopping`).toBeLessThan(
        CANCEL_STOPS_WITHIN_MS
      );
      await expect(dialogOf(page, 'surface'), `${how}: the dialog stays open`).toBeVisible();
      await expect(page.getByTestId('filter-dialog-status')).toHaveText(
        'Surface Blur was cancelled. Nothing was changed.'
      );
      await expect(page.getByTestId('filter-dialog-ok')).toBeEnabled();
      await expect(field(page, 'radius')).toHaveValue('10');
      await expectDocument(page, THREE_MP, original, `${how}: the document is untouched`);
      await expect(historyRows(page), `${how}: no history state`).toHaveCount(before);
    }

    // With nothing running, Cancel closes the dialog, as it does for every filter.
    await page.keyboard.press('Escape');
    await expect(dialogOf(page, 'surface')).toBeHidden();
    await expectDocument(page, THREE_MP, original, 'closing leaves the document untouched');
    await expect(historyRows(page)).toHaveCount(before);
  });
});

/** The history index of the autosave record, read from IndexedDB with the app's own database and key. */
async function storedHistoryIndex(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{ metadata: { historyIndex: number } } | null>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error);
      });
      return record?.metadata.historyIndex ?? -1;
    } finally {
      db.close();
    }
  });
}

/** What the in-page probe saw between one OK press and the dialog going away. */
type Probe = {
  longTasks: { start: number; duration: number }[];
  /** Chrome's long animation frames, with what ran in them: where a block went, for the attachment. */
  frames: { start: number; duration: number; renderStart: number; scripts: string[] }[];
  frameGaps: { start: number; gap: number }[];
  ok: number;
  /** When the progress bar went away: the run is over and the commit has begun. */
  runEnd: number;
  done: number;
};

/** Starts watching long tasks and animation frames in the page. */
async function startProbe(page: Page) {
  await page.evaluate(() => {
    const probe: Probe & { stop: boolean } = {
      longTasks: [],
      frames: [],
      frameGaps: [],
      ok: -1,
      runEnd: -1,
      done: -1,
      stop: false,
    };
    (window as unknown as { __studioProbe: typeof probe }).__studioProbe = probe;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) probe.longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ entryTypes: ['longtask'] });
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const loaf = entry as PerformanceEntry & {
            renderStart: number;
            scripts: { invoker: string; sourceFunctionName: string; sourceURL: string; duration: number }[];
          };
          probe.frames.push({
            start: entry.startTime,
            duration: entry.duration,
            renderStart: loaf.renderStart,
            scripts: loaf.scripts.map(
              (script) =>
                `${Math.round(script.duration)} ms ${script.invoker} ${script.sourceFunctionName} ${script.sourceURL.split('/').slice(-2).join('/')}`
            ),
          });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      // Not offered by this browser: the attachment then has no frames.
    }
    let last = performance.now();
    const frame = (now: number) => {
      probe.frameGaps.push({ start: last, gap: now - last });
      last = now;
      if (!probe.stop) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    document.addEventListener(
      'click',
      (event) => {
        if ((event.target as Element | null)?.closest?.('[data-testid="filter-dialog-ok"]')) {
          probe.ok = performance.now();
        }
      },
      true
    );
    let barSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="filter-dialog-progress"]')) barSeen = true;
      else if (barSeen && probe.runEnd < 0) probe.runEnd = performance.now();
      if (probe.ok >= 0 && probe.done < 0 && !document.querySelector('[data-testid="filter-dialog"]')) {
        probe.done = performance.now();
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
}

/** One phase of a run: the longest block and the longest gap between animation frames in it. */
type Phase = {
  startMs: number;
  endMs: number;
  longestTaskMs: number;
  longTaskCount: number;
  longestFrameGapMs: number;
  /** Where the longest gap began, in ms after OK, so the long animation frames around it can be read. */
  longestFrameGapAtMs: number;
  frames: number;
  worst: string[];
};

/**
 * Stops the probe and returns what it saw between OK and the dialog going away: the run (until its
 * progress bar goes away) and the commit after it, each with its longest block and frame gap.
 */
async function readProbe(page: Page) {
  const probe = await page.evaluate(() => {
    const value = (window as unknown as { __studioProbe: Probe & { stop: boolean } }).__studioProbe;
    value.stop = true;
    return {
      longTasks: value.longTasks,
      frames: value.frames,
      frameGaps: value.frameGaps,
      ok: value.ok,
      runEnd: value.runEnd,
      done: value.done,
    };
  });
  expect(probe.ok, 'the probe saw OK pressed').toBeGreaterThanOrEqual(0);
  expect(probe.runEnd, 'the probe saw the progress bar go away').toBeGreaterThan(probe.ok);
  expect(probe.done, 'the probe saw the dialog go away').toBeGreaterThanOrEqual(probe.runEnd);
  const phase = (from: number, to: number): Phase => {
    const within = <T extends { start: number }>(entries: T[]) =>
      entries.filter((entry) => entry.start >= from - 20 && entry.start < to);
    const tasks = within(probe.longTasks);
    // A gap between two frames belongs to the phase it was spent in. Counting it by where it STARTED put the commit's
    // own stall in the run: the last frame of the run is drawn a few ms before the progress bar goes away, and the
    // commit then holds the main thread for ~300 ms, so a 317 ms gap "began at +12224 ms" of a run that ended at
    // +12227 ms (CI run 49370896024, and the 333 ms gap of 49305168904). Each gap is cut to this phase's window, so a
    // stall inside the run still counts in full and the commit's share is judged against the commit's limit.
    const gaps = probe.frameGaps
      .map((gap) => {
        const start = Math.max(gap.start, from);
        return { start, gap: Math.min(gap.start + gap.gap, to) - start };
      })
      .filter((gap) => gap.gap > 0);
    return {
      startMs: Math.round(from - probe.ok),
      endMs: Math.round(to - probe.ok),
      longestTaskMs: Math.max(0, ...tasks.map((task) => task.duration)),
      longTaskCount: tasks.length,
      longestFrameGapMs: Math.max(0, ...gaps.map((gap) => gap.gap)),
      longestFrameGapAtMs: Math.round(
        gaps.reduce((a, b) => (b.gap > a.gap ? b : a), { start: probe.ok, gap: 0 }).start - probe.ok
      ),
      frames: gaps.length,
      worst: [...tasks]
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 3)
        .map((task) => `${Math.round(task.duration)} ms at +${Math.round(task.start - probe.ok)} ms`),
    };
  };
  return {
    elapsedMs: probe.done - probe.ok,
    run: phase(probe.ok, probe.runEnd),
    commit: phase(probe.runEnd, probe.done + 1),
    slow: probe.frames
      .filter((entry) => entry.start >= probe.ok - 20 && entry.start <= probe.done)
      .map((entry) => ({
        start: Math.round(entry.start - probe.ok),
        duration: Math.round(entry.duration),
        scripts: entry.scripts,
      })),
  };
}

/**
 * The long animation frames that explain a failure, short enough for a CI annotation to keep: the five longest in
 * the whole run and every one that touches the worst gap between frames (a 333 ms gap whose neighbours are all
 * slices of about 60 ms is then visibly not ours).
 */
function aroundWorstGap(slow: { start: number; duration: number; scripts: string[] }[], phase: Phase) {
  const from = phase.longestFrameGapAtMs - 150;
  const to = phase.longestFrameGapAtMs + phase.longestFrameGapMs + 150;
  const compact = (entry: { start: number; duration: number; scripts: string[] }) =>
    `+${entry.start} ms for ${entry.duration} ms (${entry.scripts.length} scripts, longest ${Math.max(0, ...entry.scripts.map((script) => Number.parseInt(script, 10)))} ms)`;
  const longest = [...slow].sort((a, b) => b.duration - a.duration).slice(0, 5);
  const near = slow.filter((entry) => entry.start + entry.duration >= from && entry.start <= to);
  return `${slow.length} long animation frames; longest five: ${longest.map(compact).join('; ')}; around the worst gap: ${near.length ? near.map(compact).join('; ') : 'none'}`;
}

const summary = (name: string, phase: Phase) =>
  `${name} +${phase.startMs}..${phase.endMs} ms: longest long task ${Math.round(phase.longestTaskMs)} ms ` +
  `(${phase.longTaskCount} over 50 ms${phase.worst.length ? `: ${phase.worst.join(', ')}` : ''}), ` +
  `longest gap between animation frames ${Math.round(phase.longestFrameGapMs)} ms (began at +${phase.longestFrameGapAtMs} ms) over ${phase.frames} frames`;

/** Cancel to the run stopped: a slice is about 10 ms, so this is loose for a machine that is busy. */
const CANCEL_STOPS_WITHIN_MS = 3_000;

/** The card's figure: no main-thread block over this while the filter runs. */
const BLOCK_LIMIT_MS = 200;
/**
 * The commit after the run is one task the filter does not slice: it stages, compares and records a
 * 12 MP raster through the app's ordinary commit path, as every filter's commit does. Measured at
 * about 110 to 150 ms (238 ms once, on a busy machine), so it is bounded at twice the figure above
 * and reported, not held to it.
 *
 * A shared hosted runner is slower and noisier than that machine. CI run 49111752710 (macOS shard 2,
 * 13 Dec 2026) measured 449 ms for Surface Blur r=3 and failed on a flake that passed at once on retry.
 * So on CI the same commit gets 1 s (owner decision, 13 Dec 2026: "1000ms"): still far below the several
 * seconds an unsliced 12 MP filter would block for, which is what this bound exists to catch, and the
 * 200 ms limit on the run itself is unchanged on every machine. Local runs keep 400 ms.
 */
const COMMIT_BLOCK_LIMIT_MS = process.env.CI === 'true' || process.env.CI === '1' ? 1_000 : 400;

test.describe('12 MP: the page stays responsive while a filter runs', () => {
  test.describe.configure({ timeout: STUDIO_FILTER_12MP_TEST_TIMEOUT_MS });

  test('Median r=10 and Surface Blur r=3 on 4000 x 3000: no block over 200 ms while it runs', async ({
    page,
  }, testInfo: TestInfo) => {
    await openPhoto(page, TWELVE_MP);
    const original = await readDocument(page, TWELVE_MP);
    const before = await settledHistoryCount(page);
    let previous = original;
    let rows = before;

    for (const run of [
      {
        filter: 'median' as const,
        edits: [{ key: 'radius' as const, text: '10', valuetext: '10 pixels' }],
        label: 'Median r=10',
      },
      {
        filter: 'surface' as const,
        edits: [
          { key: 'radius' as const, text: '3', valuetext: '3 pixels' },
          { key: 'threshold' as const, text: '25', valuetext: '25 levels' },
        ],
        label: 'Surface Blur r=3',
      },
    ]) {
      // The app autosaves a document after a change and loads its PSD writer the first time it does.
      // That module load (about 270 ms in the dev server) is the app's, not the filter's, and it fires a
      // few seconds after the first commit, so the second run starts only when the autosave has finished.
      if (rows > before) {
        await expect
          .poll(() => storedHistoryIndex(page), { message: 'the autosave has caught up', timeout: 60_000 })
          .toBeGreaterThanOrEqual(rows - 1);
      }
      await openFilter(page, run.filter);
      for (const edit of run.edits) await setField(page, edit);
      await expect(page.getByTestId('filter-dialog-estimate')).toContainText('This layer has 12.0 megapixels.');
      await startProbe(page);
      await page.getByTestId('filter-dialog-ok').click();
      await expect(dialogOf(page, run.filter)).toBeHidden({ timeout: RUN_TIMEOUT_MS });
      const seen = await readProbe(page);

      testInfo.annotations.push({
        type: `${run.label} on 12 MP`,
        description: `end to end ${(seen.elapsedMs / 1000).toFixed(1)} s. ${summary('run', seen.run)}. ${summary('commit', seen.commit)}`,
      });
      expect(seen.run.frames, `${run.label}: the page kept drawing frames while it ran`).toBeGreaterThan(20);
      const detail = (name: string, phase: Phase) =>
        `${run.label}: ${summary(name, phase)}; ${aroundWorstGap(seen.slow, phase)}`;
      expect(seen.run.longestTaskMs, detail('run', seen.run)).toBeLessThan(BLOCK_LIMIT_MS);
      expect(seen.run.longestFrameGapMs, detail('run', seen.run)).toBeLessThan(BLOCK_LIMIT_MS);
      expect(seen.commit.longestTaskMs, detail('commit', seen.commit)).toBeLessThan(COMMIT_BLOCK_LIMIT_MS);
      expect(seen.commit.longestFrameGapMs, detail('commit', seen.commit)).toBeLessThan(COMMIT_BLOCK_LIMIT_MS);

      const after = await readDocument(page, TWELVE_MP);
      expect(after, `${run.label} changed the photograph`).not.toBe(previous);
      previous = after;
      rows = await settledHistoryCount(page);
    }
    await expect(historyRows(page), 'one state each').toHaveCount(before + 2);
  });
});

test.describe('filter dialog accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`${theme}: Median, Dust & Scratches and Surface Blur`, async ({ page }) => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS * 3);
      if (theme === 'dark') {
        await page.goto('/');
        await useAppDefaultTheme(page);
      }
      // A tiny generated photo enables the commands without running any filter.
      await openPhoto(page, { width: 300, height: 200 });
      if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
      else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);

      for (const filter of ['median', 'dust', 'surface'] as const) {
        await openFilter(page, filter);
        const dialog = dialogOf(page, filter);
        await expect(dialog.getByTestId('filter-dialog-param-radius-input')).toBeVisible();
        const results = await new AxeBuilder({ page })
          .include('[data-testid="filter-dialog"]')
          .withRules(['color-contrast', 'label', 'button-name', 'select-name', 'aria-allowed-attr', 'aria-valid-attr-value'])
          .analyze();
        expect(
          results.violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) })),
          `${MENU_ITEMS[filter].title} accessibility in ${theme}`
        ).toEqual([]);
        await dialog.getByTestId('filter-dialog-cancel').click();
        await expect(dialog).toBeHidden();
      }
    });
  }
});
