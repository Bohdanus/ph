import { expect, test, type Page } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  drawLine,
  getWorkspaceCanvas,
  readWorkspaceDocumentSize,
} from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton, newestOf } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import type { Selection } from '../src/contexts/general-types.ts';
import type { Layer } from '../src/contexts/layer-types.ts';

/**
 * PEWORK-1039 (DF-6): `Filter ▸ Other ▸ Reduce Color Fringing…` end to end, in the manner of
 * `filter-sharpen-dialog.spec.ts`.
 *
 * The photograph is built in the page from the quality contract's seeded photo-like scene
 * (`photoLikeScene` in `src/util/__tests__/defringe-quality-fixtures.ts`: a sky, specular highlights with
 * purple and green rims, dark branches with a purple fringe), encoded as a PNG so every byte survives,
 * and opened through File ▸ Open. The document is read whole from the workspace canvas, which holds it at
 * its own size when the backing scale is 1 (this project's Chrome), so "exact" is every byte of the
 * 960x640 document, compared as a digest. The expected result is computed in the page by
 * `reduceColorFringingInt` (`src/filters/defringe-int.ts`, the byte oracle of algo 1) from the document's
 * own pixels: the preview and the commit run the GPU form only, so each comparison is also GPU = oracle on
 * this browser's driver, whose renderer is recorded as the `gl-renderer` annotation.
 *
 * Every page-side body was replayed on the operator's Apple M3 Pro in the Claude Browser pane against the
 * app's dev server (docs/GPU-VERIFICATION.md); that is not a Playwright run.
 */
const SIZE = { width: 960, height: 640 };
/** The seed of the scene; the bytes are integer-generated, the same on every engine. */
const SCENE_SEED = 2026;
const FIXTURES_URL = '/src/util/__tests__/defringe-quality-fixtures.ts';
const ORACLE_URL = '/src/filters/defringe-int.ts';
const TITLE = 'Reduce Color Fringing';

/** The part of a generated scene that becomes the photograph: a SIZE window at (x, y) of a width x height scene. */
type SceneWindow = { width: number; height: number; x: number; y: number };
const WHOLE_SCENE: SceneWindow = { ...SIZE, x: 0, y: 0 };
/** A window whose top left corner holds a wide green rim: the filter changes every pixel of x 1..4, y 2..4. */
const RIM_AT_ORIGIN: SceneWindow = { width: 1920, height: 1280, x: 240, y: 273 };

/** A 3 x 2 pixel selection, rows 111 / 110 (packed LSB first), set half a pixel off the raster's grid. */
const SOFT_MASK = { width: 3, height: 2, data: 'Hw==' };
const SOFT_MASK_OFFSET = { x: 1.5, y: 2.5 };
/** The coverage that selection gives, by hand: the area of each pixel it covers, of 255. Zero elsewhere. */
const SOFT_COVERAGE = {
  x: 1,
  y: 2,
  rows: [
    [64, 128, 128, 64],
    [128, 255, 191, 64],
    [64, 128, 64, 0],
  ],
};

type Params = { purpleAmount: number; greenAmount: number; fringeWidth: number; reach: number };
type Edit = { key: keyof Params; text: string; valuetext: string };

const DEFAULTS: Params = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };
const OPENING: Record<keyof Params, string> = { purpleAmount: '100', greenAmount: '100', fringeWidth: '1', reach: '4' };
const EDITS: Edit[] = [
  { key: 'purpleAmount', text: '80', valuetext: '80 %' },
  { key: 'greenAmount', text: '60', valuetext: '60 %' },
  { key: 'fringeWidth', text: '2', valuetext: '2 pixels' },
  { key: 'reach', text: '6', valuetext: '6 pixels' },
];
const EDITED: Params = { purpleAmount: 80, greenAmount: 60, fringeWidth: 2, reach: 6 };

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const dialog = (page: Page) => page.getByRole('dialog', { name: TITLE });
const field = (page: Page, key: keyof Params) => page.getByTestId(`filter-dialog-param-${key}-input`);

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

/**
 * Resolves after the page has rendered two more frames: a count read after this sees any state an earlier
 * action scheduled for its next frame. No wall-clock margin.
 */
async function afterNextFrame(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      })
  );
}

async function recordRenderer(page: Page) {
  const renderer = await page.evaluate(() => {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
    if (!gl) return 'no WebGL2';
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  });
  test.info().annotations.push({ type: 'gl-renderer', description: renderer });
}

/** The fringe photograph, as PNG bytes, built in the page from the quality contract's scene generator. */
async function makeFringePhotoPng(page: Page, scene: SceneWindow): Promise<Buffer> {
  const base64 = await page.evaluate(
    async ({ url, width, height, seed, source }) => {
      const { photoLikeScene } = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/util/__tests__/defringe-quality-fixtures.ts');
      const generated = photoLikeScene(source.width, source.height, seed);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas
        .getContext('2d')!
        .putImageData(
          new ImageData(new Uint8ClampedArray(generated.data), source.width, source.height),
          -source.x,
          -source.y
        );
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('no PNG'))), 'image/png');
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    },
    { url: FIXTURES_URL, width: SIZE.width, height: SIZE.height, seed: SCENE_SEED, source: scene }
  );
  return Buffer.from(base64, 'base64');
}

/** Opens the fringe photograph through File ▸ Open, as a user opens a file. */
async function openFringePhoto(page: Page, scene: SceneWindow = WHOLE_SCENE) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const buffer = await makeFringePhotoPng(page, scene);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles({ name: 'fringe-photo.png', mimeType: 'image/png', buffer });
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fringe photograph')).toEqual(SIZE);
  await expect(page.getByTestId('layer-row')).toHaveCount(1);
}

/** The document's composited pixels, whole, as a digest; the canvas must hold the document at its own size. */
async function readDocument(page: Page): Promise<string> {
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
  }, SIZE);
}

/** Keeps the document's current pixels in the page, under `name`, for the oracle. */
async function keepDocument(page: Page, name: string): Promise<void> {
  await getWorkspaceCanvas(page).evaluate((node, key) => {
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const store = ((window as unknown as { __defringeKept?: Record<string, unknown> }).__defringeKept ??= {});
    store[key] = { width: canvas.width, height: canvas.height, data };
  }, name);
}

/**
 * The integer oracle's result for the kept pixels `name` under `params`, as a digest, with the number of
 * pixels it changes: a test that compares digests asserts that count too, so a filter that changes almost
 * nothing cannot pass by matching the original.
 */
async function oracleDigest(page: Page, name: string, params: Params): Promise<{ digest: string; changed: number }> {
  return page.evaluate(
    async ({ url, key, values }) => {
      const { reduceColorFringingInt } = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/filters/defringe-int.ts');
      const kept = (
        window as unknown as {
          __defringeKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__defringeKept[key]!;
      const out = reduceColorFringingInt(kept, values);
      let hash = 0x811c9dc5;
      for (let i = 0; i < out.length; i++) hash = Math.imul(hash ^ out[i]!, 0x01000193) >>> 0;
      let changed = 0;
      for (let i = 0; i < out.length; i += 4) {
        if (
          out[i] !== kept.data[i] ||
          out[i + 1] !== kept.data[i + 1] ||
          out[i + 2] !== kept.data[i + 2] ||
          out[i + 3] !== kept.data[i + 3]
        ) {
          changed++;
        }
      }
      return { digest: hash.toString(16).padStart(8, '0'), changed };
    },
    { url: ORACLE_URL, key: name, values: params }
  );
}

/**
 * Compares the document now with the kept `original` and the oracle's whole-layer result, pixel by
 * pixel: inside `rect` shrunk by `margin` it must be the oracle's bytes, outside it grown by `margin` the
 * original's, and in the band between (where the drag may have landed a pixel off) each pixel must be
 * `replaceByCoverage(original, oracle, k)` for some coverage k in 0..255, the filter contract's one way of
 * applying a selection.
 */
async function compareSelection(
  page: Page,
  rect: { x: number; y: number; width: number; height: number },
  params: Params,
  margin: number
) {
  return page.evaluate(
    async ({ oracleUrl, contractUrl, area, values, edge }) => {
      const { reduceColorFringingInt } = (await import(
        /* @vite-ignore */ oracleUrl
      )) as typeof import('../src/filters/defringe-int.ts');
      const { replaceByCoverage } = (await import(
        /* @vite-ignore */ contractUrl
      )) as typeof import('../src/filters/filter-contract.ts');
      const kept = (
        window as unknown as {
          __defringeKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__defringeKept.original!;
      const filtered = reduceColorFringingInt(kept, values);
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
      if (!canvas) throw new Error('no workspace canvas');
      const now = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      const result = {
        inside: 0,
        insideMismatch: 0,
        insideChangedByOracle: 0,
        outside: 0,
        outsideMismatch: 0,
        oracleChangedOutside: 0,
        band: 0,
        bandUnexplained: 0,
      };
      const one = new Uint8Array(1);
      for (let y = 0; y < kept.height; y++) {
        for (let x = 0; x < kept.width; x++) {
          const i = (y * kept.width + x) * 4;
          const same = (from: ArrayLike<number>, at = i) =>
            now[i] === from[at] &&
            now[i + 1] === from[at + 1] &&
            now[i + 2] === from[at + 2] &&
            now[i + 3] === from[at + 3];
          const sameBytes = (a: ArrayLike<number>, b: ArrayLike<number>, at: number) =>
            a[at] === b[at] && a[at + 1] === b[at + 1] && a[at + 2] === b[at + 2] && a[at + 3] === b[at + 3];
          const inside =
            x >= area.x + edge &&
            x < area.x + area.width - edge &&
            y >= area.y + edge &&
            y < area.y + area.height - edge;
          const outside =
            x < area.x - edge ||
            x >= area.x + area.width + edge ||
            y < area.y - edge ||
            y >= area.y + area.height + edge;
          if (inside) {
            result.inside++;
            if (!same(filtered)) result.insideMismatch++;
            if (!same(kept.data)) result.insideChangedByOracle++;
          } else if (outside) {
            result.outside++;
            if (!same(kept.data)) result.outsideMismatch++;
            if (!sameBytes(filtered, kept.data, i)) result.oracleChangedOutside++;
          } else {
            result.band++;
            const original = kept.data.subarray(i, i + 4);
            const target = filtered.subarray(i, i + 4);
            let explained = false;
            for (let k = 0; k <= 255 && !explained; k++) {
              one[0] = k;
              explained = same(replaceByCoverage(original, target, one), 0);
            }
            if (!explained) result.bandUnexplained++;
          }
        }
      }
      return result;
    },
    { oracleUrl: ORACLE_URL, contractUrl: '/src/filters/filter-contract.ts', area: rect, values: params, edge: margin }
  );
}

/** The parts of the store this spec uses; the e2e project compiles no JSX, so it cannot import the real type. */
type PageStoreState = {
  layers: Record<string, Layer>;
  activeLayerId: string | null;
  selections: Selection[];
  activeSelectionId: string | null;
  documentFrame: { x: number; y: number; width: number; height: number };
  history: { args?: unknown }[];
  historyIndex: number;
  branchRevision?: number;
};
type PageStore = [{ getCurrentState(): PageStoreState }, (action: { type: string; payload: unknown }) => void];
/** `planHistoryAppend`, the planner every history writer calls; its real type does not compile here either. */
type HistoryPlanner = {
  planHistoryAppend(input: object): { entry: unknown; durableEntry: unknown; diagnostics: unknown };
};

/** Finds the running app's store (the StoreProvider's context value) from the React root, as `__defringeStore`. */
async function exposeStore(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Fiber = { child: Fiber | null; sibling: Fiber | null; memoizedProps: { value?: unknown } | null };
    const root = document.getElementById('root') as unknown as Record<string, Fiber>;
    const key = Object.keys(root).find((name) => name.startsWith('__reactContainer'));
    if (!key) throw new Error('no React root');
    const pending: (Fiber | null)[] = [root[key]!];
    while (pending.length > 0) {
      const fiber = pending.pop();
      if (!fiber) continue;
      const value = fiber.memoizedProps?.value;
      if (
        Array.isArray(value) &&
        typeof (value[0] as { getCurrentState?: unknown } | null)?.getCurrentState === 'function' &&
        typeof value[1] === 'function'
      ) {
        (window as unknown as { __defringeStore: unknown }).__defringeStore = value;
        return;
      }
      pending.push(fiber.sibling, fiber.child);
    }
    throw new Error('the store provider is not in the React tree');
  });
}

/**
 * Commits SOFT_MASK as the active selection, at the active layer's raster origin plus SOFT_MASK_OFFSET, and
 * returns that origin. A gesture snaps to whole pixels, so this makes the edit the Magic Wand makes for a pixel
 * selection (`useSelectionHistory`'s commit): the same constructor, history plan and store action.
 */
async function commitSoftSelection(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  await exposeStore(page);
  return page.evaluate(
    async ({ urls, mask, offset }) => {
      const { stageProcessorInput } = (await import(
        /* @vite-ignore */ urls.evaluator
      )) as typeof import('../src/contexts/presentation-evaluator.ts');
      const { createCommittedRasterSelection } = (await import(
        /* @vite-ignore */ urls.selection
      )) as typeof import('../src/util/selection.ts');
      const { selectionSnapshot } = (await import(
        /* @vite-ignore */ urls.baseline
      )) as typeof import('../src/contexts/selection-baseline.ts');
      const { planHistoryAppend } = (await import(/* @vite-ignore */ urls.append)) as HistoryPlanner;
      const [store, dispatch] = (window as unknown as { __defringeStore: PageStore }).__defringeStore;
      const state = store.getCurrentState();
      const layer = state.layers[state.activeLayerId!]!;
      const { bounds } = stageProcessorInput(layer, (layer.tmpCanvas ?? layer.bitmap)!);
      const selection = createCommittedRasterSelection({
        id: 'soft-selection',
        rasterMask: mask,
        pos: { x: bounds.x + offset.x, y: bounds.y + offset.y, width: mask.width, height: mask.height },
        sourceTool: 'magic-wand',
      });
      if (!selection) throw new Error('the mask is not a canonical raster selection');
      const before = selectionSnapshot(state.selections, state.activeSelectionId);
      const after = { selections: [selection], activeSelectionId: selection.id };
      const plan = planHistoryAppend({
        item: {
          actionName: 'selection',
          layerId: 'selection',
          args: { previousSelectionState: before, nextSelectionState: after },
        },
        id: crypto.randomUUID(),
        timeline: { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision ?? 0 },
        currentFrame: state.documentFrame,
        currentSelections: before,
      });
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { ...after, selectionDraft: { status: 'idle' }, selectionCleared: null },
          historyItem: plan.entry,
          durableEntry: plan.durableEntry,
          durableDiagnostics: plan.diagnostics,
        },
      });
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    },
    {
      urls: {
        evaluator: '/src/contexts/presentation-evaluator.ts',
        selection: '/src/util/selection.ts',
        baseline: '/src/contexts/selection-baseline.ts',
        append: '/src/contexts/history-append.ts',
      },
      mask: SOFT_MASK,
      offset: SOFT_MASK_OFFSET,
    }
  );
}

/** The selection stored in the args of the history entry the document is at. */
async function storedFilterSelection(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const [store] = (window as unknown as { __defringeStore: PageStore }).__defringeStore;
    const { history, historyIndex } = store.getCurrentState();
    return (history[historyIndex]?.args as { selection?: unknown } | undefined)?.selection ?? null;
  });
}

type SoftBlend = { digest: string; pixels: number[][] };

/**
 * What the kept `original` must become under SOFT_COVERAGE: the integer oracle blended in by coverage k, with
 * the arithmetic written out here for this opaque photograph, round((c0 (255 - k) + c1 k) / 255), so a fault in
 * the app's own blend cannot move the expectation too. `threshold` gives the control: k is 255 from the
 * threshold up and 0 below it. `pixels` is the RGBA of the coverage table's pixels, row by row.
 */
async function softBlend(page: Page, params: Params, threshold: number | null = null): Promise<SoftBlend> {
  return page.evaluate(
    async ({ url, values, coverage, hardFrom }) => {
      const { reduceColorFringingInt } = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/filters/defringe-int.ts');
      const kept = (
        window as unknown as {
          __defringeKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__defringeKept.original!;
      const filtered = reduceColorFringingInt(kept, values);
      const out = kept.data.slice();
      const pixels: number[][] = [];
      coverage.rows.forEach((row, dy) =>
        row.forEach((exact, dx) => {
          const k = hardFrom === null ? exact : exact >= hardFrom ? 255 : 0;
          const i = ((coverage.y + dy) * kept.width + coverage.x + dx) * 4;
          if (kept.data[i + 3] !== 255 || filtered[i + 3] !== 255) throw new Error('the photograph is not opaque');
          for (let c = i; c < i + 3; c++) {
            out[c] = Math.floor((kept.data[c]! * (255 - k) + filtered[c]! * k + 127) / 255);
          }
          pixels.push([...out.subarray(i, i + 4)]);
        })
      );
      let hash = 0x811c9dc5;
      for (let i = 0; i < out.length; i++) hash = Math.imul(hash ^ out[i]!, 0x01000193) >>> 0;
      return { digest: hash.toString(16).padStart(8, '0'), pixels };
    },
    { url: ORACLE_URL, values: params, coverage: SOFT_COVERAGE, hardFrom: threshold }
  );
}

/** The document's pixels under the coverage table, RGBA, row by row. */
async function readSoftPixels(page: Page): Promise<number[][]> {
  return getWorkspaceCanvas(page).evaluate((node, { x, y, rows }) => {
    const { data } = (node as HTMLCanvasElement).getContext('2d')!.getImageData(x, y, rows[0]!.length, rows.length);
    return Array.from({ length: data.length / 4 }, (_, i) => [...data.subarray(i * 4, i * 4 + 4)]);
  }, SOFT_COVERAGE);
}

/** The pixels under the coverage table one by one, then every byte of the document. */
async function expectSoftBlend(page: Page, expected: SoftBlend, message: string) {
  await expect.poll(() => readSoftPixels(page), { message, timeout: 20_000 }).toEqual(expected.pixels);
  await expectDocument(page, expected.digest, `${message}, and nothing else changed`);
}

async function lastFilterBackend(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const url = '/src/tools/filter.ts';
    const module = (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null };
    return module.getLastFilterBackend();
  });
}

/** Opens the dialog through the Filter menu, as a user does, and checks the menu's names. */
async function openDialog(page: Page) {
  // A menu left open by the caller is used as it is: clicking its button again would close it.
  if (!(await page.getByTestId('header-filter-menu').isVisible())) {
    await page.getByTestId('header-filter-menu-button').click();
  }
  await page.getByTestId('filter-menu-other-button').click();
  const item = page.getByTestId('filter-menu-reduce-color-fringing-button');
  await expect(item).toHaveText(`${TITLE}…`);
  await item.click();
  await expect(dialog(page)).toBeVisible();
  await expect(field(page, 'purpleAmount')).toBeFocused();
}

/** Types `text` into a field and waits until its slider reads `valuetext`: the value has been taken. */
async function setField(page: Page, key: keyof Params, text: string, valuetext: string) {
  await field(page, key).fill(text);
  await expect(page.getByTestId(`filter-dialog-param-${key}-slider`)).toHaveAttribute('aria-valuetext', valuetext);
}

async function applyEdits(page: Page) {
  for (const edit of EDITS) await setField(page, edit.key, edit.text, edit.valuetext);
}

async function expectFields(page: Page, values: Record<keyof Params, string>) {
  for (const [key, value] of Object.entries(values) as [keyof Params, string][]) {
    await expect(field(page, key), `the ${key} field reads ${value}`).toHaveValue(value);
  }
}

async function expectDocument(page: Page, digest: string, message: string) {
  await expect.poll(() => readDocument(page), { message, timeout: 20_000 }).toBe(digest);
}

test.describe('Filter ▸ Other ▸ Reduce Color Fringing… on a fringed photograph', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('preview, Cancel, OK as one state, undo and redo equal the integer oracle exactly; clamps; identity records nothing', async ({
    page,
  }) => {
    await openFringePhoto(page);
    await recordRenderer(page);
    const original = await readDocument(page);
    await keepDocument(page, 'original');
    const before = await settledHistoryCount(page);

    // Open: the schema's defaults preview at once, on the GPU, equal to the oracle.
    await openDialog(page);
    await expectFields(page, OPENING);
    await expect(page.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
    const { digest: opening, changed: openingChanged } = await oracleDigest(page, 'original', DEFAULTS);
    expect(openingChanged, 'the defaults change this photograph').toBeGreaterThan(1000);
    expect(opening).not.toBe(original);
    await expectDocument(page, opening, 'the preview is the oracle at the defaults');
    expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');

    // The latest values win.
    await applyEdits(page);
    const { digest: result, changed: resultChanged } = await oracleDigest(page, 'original', EDITED);
    expect(resultChanged, 'the edited values change this photograph').toBeGreaterThan(1000);
    expect(result).not.toBe(original);
    expect(result).not.toBe(opening);
    await expectDocument(page, result, 'the preview follows the latest values');

    // Preview off shows the document itself; on, the result again.
    await page.getByRole('checkbox', { name: 'Preview' }).uncheck();
    await expectDocument(page, original, 'Preview off shows the original');
    await page.getByRole('checkbox', { name: 'Preview' }).check();
    await expectDocument(page, result, 'Preview on shows the result again');

    // Escape is Cancel: the original pixels exactly, and no state.
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, original, 'Cancel restores the original exactly');
    await expect(historyRows(page), 'Cancel records no state').toHaveCount(before);
    await afterNextFrame(page);
    expect(await settledHistoryCount(page), 'Cancel records no state, once History has settled').toBe(before);

    // A Cancel is not remembered; Enter is OK, and records exactly one state, named for the filter.
    await openDialog(page);
    await expectFields(page, OPENING);
    await applyEdits(page);
    await expectDocument(page, result, 'the preview is back');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, result, 'OK commits what the preview showed, the oracle’s bytes');
    await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
    await expect(newestOf(historyRows(page))).toContainText(TITLE);
    expect(await lastFilterBackend(page), 'the commit ran on the GPU').toBe('webgl2');

    await getUndoButton(page).click();
    await expectDocument(page, original, 'undo is exact');
    await getRedoButton(page).click();
    await expectDocument(page, result, 'redo replays the stored parameters exactly');
    await expect(historyRows(page), 'undo and redo add no state').toHaveCount(before + 1);
    await keepDocument(page, 'committed');

    // OK is remembered for the session. A value past a control's range is held to it: reach 12 is 8,
    // fringe width 9 is 3, an amount of 250 is 100, and the preview is the oracle at the held values.
    await openDialog(page);
    await expectFields(page, { purpleAmount: '80', greenAmount: '60', fringeWidth: '2', reach: '6' });
    await setField(page, 'reach', '12', '8 pixels');
    await setField(page, 'fringeWidth', '9', '3 pixels');
    await setField(page, 'purpleAmount', '250', '100 %');
    const { digest: held, changed: heldChanged } = await oracleDigest(page, 'committed', {
      purpleAmount: 100,
      greenAmount: 60,
      fringeWidth: 3,
      reach: 8,
    });
    expect(heldChanged, 'the held values change the committed layer').toBeGreaterThan(1000);
    expect(held).not.toBe(result);
    await expectDocument(page, held, 'the preview runs at the held values');

    // Both amounts 0 is the identity: the layer as it is, and OK records nothing.
    await setField(page, 'purpleAmount', '0', '0 %');
    await setField(page, 'greenAmount', '0', '0 %');
    await expectDocument(page, result, 'both amounts 0 show the layer as it is');
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, result, 'an identity OK changes nothing');
    await expect(historyRows(page), 'an identity OK records nothing').toHaveCount(before + 1);
    await afterNextFrame(page);
    expect(await settledHistoryCount(page), 'an identity OK records nothing, once History has settled').toBe(
      before + 1
    );
  });

  test('with a rectangular selection, only the selected pixels change, by the filter contract’s coverage', async ({
    page,
  }) => {
    await openFringePhoto(page);
    await keepDocument(page, 'original');
    const original = await readDocument(page);

    const rect = { x: 240, y: 160, width: 480, height: 320 };
    await page.keyboard.press('m');
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    const start = documentToCanvasOffset(box, rect.x, rect.y, SIZE);
    const end = documentToCanvasOffset(box, rect.x + rect.width, rect.y + rect.height, SIZE);
    await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 12 });
    await waitForCommittedAnts(page, 'the marquee selects the middle of the photograph');
    const before = await settledHistoryCount(page);

    await openDialog(page);
    await applyEdits(page);
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expect(historyRows(page)).toHaveCount(before + 1);

    // A screen pixel is more than a document pixel at this fit, so the drag lands within a few pixels of
    // the rectangle asked for: the 4 px band either side of its edges is checked against the coverage rule.
    await expect
      .poll(async () => (await compareSelection(page, rect, EDITED, 4)).insideMismatch, {
        message: 'inside the selection: the whole-layer oracle result, exactly',
      })
      .toBe(0);
    const comparison = await compareSelection(page, rect, EDITED, 4);
    expect(comparison.outsideMismatch, 'outside the selection: the original, exactly').toBe(0);
    expect(
      comparison.oracleChangedOutside,
      'outside the selection the filter would have changed pixels, so the check above is not vacuous'
    ).toBeGreaterThan(100);
    expect(comparison.bandUnexplained, 'at the edge: replaceByCoverage(original, oracle, k) for some k').toBe(0);
    expect(comparison.inside).toBeGreaterThan(100_000);
    expect(comparison.outside).toBeGreaterThan(300_000);
    expect(comparison.insideChangedByOracle, 'the selection holds fringes the filter changed').toBeGreaterThan(100);

    await getUndoButton(page).click();
    await expectDocument(page, original, 'undo is exact');
  });

  // The pointer test above accepts any coverage at the edge, 0 and 255 included, so it would pass with the
  // selection flattened to on/off. This one fixes the coverage of every pixel: a selection half a pixel off the
  // raster's grid, over a fringe the filter changes throughout.
  test('under a soft selection edge, preview, OK and redo replace each pixel by exactly the fraction selected', async ({
    page,
  }) => {
    await openFringePhoto(page, RIM_AT_ORIGIN);
    await recordRenderer(page);
    await keepDocument(page, 'original');
    const original: SoftBlend = { digest: await readDocument(page), pixels: await readSoftPixels(page) };

    // A selection tool, as when a selection is drawn: a paint tool shows no selection border.
    await page.keyboard.press('m');
    const opened = await settledHistoryCount(page);
    const origin = await commitSoftSelection(page);
    expect(origin, 'the layer’s raster is the document, so raster and document pixels coincide').toEqual({
      x: 0,
      y: 0,
      ...SIZE,
    });
    const before = await settledHistoryCount(page);
    expect(before, 'the selection is one state of its own').toBe(opened + 1);

    // The control: at every partly covered pixel the exact blend is neither the original nor the filtered
    // pixel, the only two values an on/off mask can give, wherever it puts its threshold.
    const expected = await softBlend(page, DEFAULTS);
    const filtered = await softBlend(page, DEFAULTS, 0);
    SOFT_COVERAGE.rows.flat().forEach((k, i) => {
      expect(filtered.pixels[i], `the filter changes pixel ${i}`).not.toEqual(original.pixels[i]);
      if (k === 0 || k === 255) return;
      expect(expected.pixels[i], `pixel ${i} at coverage ${k} is not the original`).not.toEqual(original.pixels[i]);
      expect(expected.pixels[i], `pixel ${i} at coverage ${k} is not the filtered`).not.toEqual(filtered.pixels[i]);
    });
    const hard = await softBlend(page, DEFAULTS, 128);
    expect(hard.pixels, 'a hard mask gives other pixels').not.toEqual(expected.pixels);
    expect(hard.digest).not.toBe(expected.digest);

    await openDialog(page);
    await expectFields(page, OPENING);
    await expectSoftBlend(page, expected, 'the preview blends by coverage');
    expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');

    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
    await expectSoftBlend(page, expected, 'OK commits the same blend');
    const stored = {
      points: [],
      rasterMask: { ...SOFT_MASK, ...SOFT_MASK_OFFSET },
      featherRadius: 0,
      antiAlias: true,
    };
    expect(await storedFilterSelection(page), 'the state stores the selection in raster coordinates').toEqual(stored);

    await getUndoButton(page).click();
    await expectSoftBlend(page, original, 'undo is exact');
    await getRedoButton(page).click();
    await expectSoftBlend(page, expected, 'redo blends by the stored selection');
    expect(await storedFilterSelection(page), 'redo is at the state with the stored selection').toEqual(stored);
    await expect(historyRows(page), 'undo and redo add no state').toHaveCount(before + 1);
  });

  // PEWORK-1035 / PEWORK-1036: GPU-only (ADR 0011 D1). A context lost while the dialog is open (no restore):
  // the preview is refused with the lost sentence, the canvas shows the layer as it is, nothing is recorded;
  // after the lifecycle's backoff the dialog asks the GPU again, gets a fresh context and previews by itself.
  // The refused state is read in ONE synchronous page-side turn together with the lifecycle's `lost`, so the
  // read is provably before that re-probe, however slow the machine: no wall-clock margin is assumed.
  test('a GPU lost while the dialog is open refuses the preview, records nothing, then recovers by itself', async ({
    page,
  }) => {
    await openFringePhoto(page);
    const original = await readDocument(page);
    await keepDocument(page, 'original');
    const before = await settledHistoryCount(page);
    await openDialog(page);
    const { digest: opening, changed: openingChanged } = await oracleDigest(page, 'original', DEFAULTS);
    expect(openingChanged, 'the defaults change this photograph').toBeGreaterThan(1000);
    await expectDocument(page, opening, 'the preview shows before the loss');

    const refused = await page.evaluate(async (originalDigest) => {
      const url = '/src/filters/webgl2-filter-runner.ts';
      const runnerModule = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/filters/webgl2-filter-runner.ts');
      const runner = runnerModule.getWebGL2FilterRunner() as unknown as { gl: WebGL2RenderingContext } | null;
      const extension = runner?.gl.getExtension('WEBGL_lose_context') ?? null;
      if (!extension) return { lostByTest: false as const };
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
      const digest = () => {
        const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        let hash = 0x811c9dc5;
        for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i]!, 0x01000193) >>> 0;
        return hash.toString(16).padStart(8, '0');
      };
      const status = () => document.querySelector<HTMLElement>('[data-testid="filter-dialog-status"]');
      // The loss alone must bring the refusal: the dialog follows the GPU state (nothing else is touched).
      extension.loseContext();
      // Waits, frame by frame, until the refusal shows and the preview is gone (or 10 s pass, which the
      // assertions below then report); the values returned are read in the turn that saw it.
      await new Promise<void>((resolve) => {
        const deadline = performance.now() + 10_000;
        const check = () => {
          if ((status() !== null && digest() === originalDigest) || performance.now() > deadline) resolve();
          else requestAnimationFrame(check);
        };
        check();
      });
      return {
        lostByTest: true as const,
        state: runnerModule.getGpuState().state,
        text: status()?.textContent ?? null,
        open: document.querySelector('[data-testid="filter-dialog"]') !== null,
        digest: digest(),
      };
    }, original);
    expect(refused.lostByTest, 'the test lost the context the dialog previewed with').toBe(true);
    if (!refused.lostByTest) return;
    expect(refused.state, 'read while the GPU is still lost: before the re-probe').toBe('lost');
    expect(refused.text).toBe(
      `${TITLE} needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.`
    );
    expect(refused.open, 'the dialog stays open with its values').toBe(true);
    expect(refused.digest, 'no preview while the GPU is lost: the layer as it is').toBe(original);
    await expect(historyRows(page)).toHaveCount(before);

    // No restore comes: after the backoff the dialog asks again, gets a fresh context and previews.
    await expect
      .poll(() => readDocument(page), {
        message: 'the preview comes back by itself after the backoff',
        timeout: 15_000,
      })
      .toBe(opening);
    await expect(page.getByTestId('filter-dialog-status')).toHaveCount(0);
    await expect(historyRows(page), 'neither the refused nor the recovered preview recorded a state').toHaveCount(
      before
    );

    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, opening, 'OK commits the oracle’s bytes');
    await expect(historyRows(page), 'OK then records exactly one state').toHaveCount(before + 1);
    expect(await lastFilterBackend(page)).toBe('webgl2');
  });

  // PEWORK-1035 / DF-5: no CPU path. Opening the Filter menu on a document with an image probes the GPU
  // once; with no WebGL2 the lifecycle blocks, so the item is disabled with its reason before a dialog can
  // open, and the filter processor never runs. Observed with the same `getContext` stub in the Browser pane.
  test('without WebGL2 the menu disables Reduce Color Fringing with its reason, and nothing runs or is recorded', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const original = OffscreenCanvas.prototype.getContext as (
        this: OffscreenCanvas,
        type: string,
        ...rest: unknown[]
      ) => unknown;
      OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, type: string, ...rest: unknown[]) {
        return type === 'webgl2' ? null : original.call(this, type, ...rest);
      } as typeof OffscreenCanvas.prototype.getContext;
    });
    await openFringePhoto(page);
    const original = await readDocument(page);
    const before = await settledHistoryCount(page);

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-other-button').click();
    const reason = `${TITLE} needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.`;
    const item = page.getByTestId('filter-menu-reduce-color-fringing-button');
    await expect(item).toHaveText(`${TITLE}…`);
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute('title', reason);
    await expect(item).toHaveAttribute('aria-describedby', 'filter-menu-reduce-color-fringing-reason');
    await expect(page.getByTestId('filter-menu-reduce-color-fringing-reason')).toHaveText(reason);

    // The disabled item opens nothing. Escape closes the menu: once it is gone a render after the click has
    // happened, so the dialog's absence below is read after any effect the click could have had.
    await item.click({ force: true });
    await page.keyboard.press('Escape');
    await expect(item).toBeHidden();
    await expect(dialog(page)).toBeHidden();
    await expect(page.getByTestId('filter-dialog')).toHaveCount(0);
    expect(await lastFilterBackend(page), 'the filter processor never ran, on the GPU or the CPU').toBeNull();
    await expectDocument(page, original, 'the document is untouched');
    await expect(historyRows(page)).toHaveCount(before);
    await afterNextFrame(page);
    expect(await settledHistoryCount(page), 'nothing is recorded, once History has settled').toBe(before);
  });
});
