import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * PEWORK-297: an Undo or Redo that is refused, or overtaken by another one, leaves the last accepted state, on the real
 * canvas and in the History panel.
 *
 * PEWORK-2281: History is to be first-wins: a press made while one is still pending must not change anything. Two tests
 * below say so and FAIL while the runtime lets the newer press win. Three others still describe latest-wins, as marked;
 * they record today's behaviour and a first-wins runtime replaces them. The whole file is not a first-wins proof.
 *
 * Two things are forced from the page, both deterministic:
 * - a refused restore: the next staging canvas that the navigation's own draw asks for throws, once;
 * - a restore held in flight: `createImageBitmap` requests are parked until the test releases them.
 *
 * WHAT IS AND IS NOT REAL. The first block uses the shipped UI only. A document made there opens with a "new layer"
 * history state, which the durable presentation gate refuses, so its navigation never waits for the compositor: the
 * overlap is two shortcut presses dispatched in one task, the second arriving before the first has resumed. No hardware
 * input can do that. The second block replaces the opening history state with an "open document" state over the same
 * kind of blank layers, through the store, which no shipped route does. Everything after that is real input, the real
 * compositor and real `ImageBitmap`s, and the restore is then truly in flight across separate key presses.
 */

const INJECTED_FAULT = 'Injected fault: history replay draw';

type Parked = { kind: 'compose' | 'promotion'; go: () => Promise<void> };
type Hooks = { holding: boolean; parked: Parked[]; failDraws: number; failed: number };
type HookedWindow = Window & { __historyProof: Hooks };

type StoreLayer = { bitmap: { width: number } | null; tmpCanvas: { width: number } | null };
type StoreState = {
  historyIndex: number;
  history: unknown[];
  layers: Record<string, StoreLayer>;
  activeLayerId: string | null;
  documentId: string;
  documentRevision: number;
  totalSize: { width: number; height: number };
  documentFrame: unknown;
  hasUnsavedChanges: boolean;
  durablePresentation: { status: string };
};
type Store = {
  getCurrentState(): StoreState;
  hasPendingHistoryReplayPresentation(documentId: string, documentRevision: number): boolean;
};
type StoreWindow = Window & { __historyStore: [Store, (action: unknown) => void] };

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

async function installHooks(page: Page): Promise<void> {
  await page.addInitScript((fault) => {
    const hooks: Hooks = { holding: false, parked: [], failDraws: 0, failed: 0 };
    (window as unknown as HookedWindow).__historyProof = hooks;

    const createBitmap = window.createImageBitmap.bind(window) as (...args: unknown[]) => Promise<ImageBitmap>;
    window.createImageBitmap = ((...args: unknown[]) => {
      if (!hooks.holding) return createBitmap(...args);
      const kind = new Error().stack?.includes('materializePresentationBitmap') ? 'promotion' : 'compose';
      return new Promise<ImageBitmap>((resolve, reject) => {
        hooks.parked.push({ kind, go: () => createBitmap(...args).then(resolve, reject) });
      });
    }) as typeof window.createImageBitmap;

    const createElement = document.createElement.bind(document) as (...args: unknown[]) => HTMLElement;
    document.createElement = ((...args: unknown[]) => {
      // Only the navigation's own draw: React's repaint of the same layers must keep working.
      if (hooks.failDraws > 0 && args[0] === 'canvas' && new Error().stack?.includes('replayToRow')) {
        hooks.failDraws -= 1;
        hooks.failed += 1;
        throw new Error(fault);
      }
      return createElement(...args);
    }) as typeof document.createElement;
  }, INJECTED_FAULT);
}

/** The running app's store, the StoreProvider's context value, kept as `__historyStore`. */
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
        typeof (value[0] as { getCurrentState?: unknown } | null)?.getCurrentState === 'function'
      ) {
        // The state readers on this value go through the provider's refs, so the first one found stays current.
        (window as unknown as { __historyStore: unknown }).__historyStore = value;
        return;
      }
      pending.push(fiber.sibling, fiber.child);
    }
    throw new Error('the store provider is not in the React tree');
  });
}

const readState = (page: Page) =>
  page.evaluate(() => {
    const [store] = (window as unknown as StoreWindow).__historyStore;
    const state = store.getCurrentState();
    return {
      cursor: state.historyIndex,
      rows: state.history.length,
      dirty: state.hasUnsavedChanges,
      pending: store.hasPendingHistoryReplayPresentation(state.documentId, state.documentRevision),
      // A closed ImageBitmap reports a width of 0.
      closedRasters: Object.values(state.layers)
        .flatMap((layer) => [layer.bitmap, layer.tmpCanvas])
        .filter((raster) => raster !== null && raster.width === 0).length,
    };
  });

/** The one colour of every pixel of the workspace canvas, or how many differ from the first. */
const canvasColour = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let differing = 0;
    for (let offset = 4; offset < data.length; offset += 4) {
      if (
        data[offset] !== data[0] ||
        data[offset + 1] !== data[1] ||
        data[offset + 2] !== data[2] ||
        data[offset + 3] !== data[3]
      )
        differing += 1;
    }
    if (differing) return `mixed: ${differing} pixels differ`;
    return `${canvas.width}x${canvas.height} rgba(${data[0]}, ${data[1]}, ${data[2]}, ${data[3]})`;
  });

const RED = '800x600 rgba(255, 0, 0, 255)';
const GREEN = '800x600 rgba(0, 255, 0, 255)';
const BLUE = '800x600 rgba(0, 0, 255, 255)';
const WHITE = '800x600 rgba(255, 255, 255, 255)';

/** Cursor, History panel, Undo/Redo buttons and every canvas pixel agree, and nothing is left pending. */
async function expectAccepted(page: Page, cursor: number, rows: number, colour: string, step: string) {
  await expect
    .poll(async () => ({ ...(await readState(page)), colour: await canvasColour(page) }), { message: step })
    .toEqual({ cursor, rows, dirty: true, pending: false, closedRasters: 0, colour });
  await expect(historyRows(page), step).toHaveCount(rows);
  // The panel lists the oldest state first, so the cursor is the place of the row that carries the marker.
  await expect(historyRows(page).nth(cursor).getByTitle('Current state'), step).toBeVisible();
  await expect(getUndoButton(page), step).toBeEnabled({ enabled: cursor > 0 });
  await expect(getRedoButton(page), step).toBeEnabled({ enabled: cursor < rows - 1 });
}

/** Two animation frames: what a key press queued for a microtask or the next frame has run. Later work is not seen. */
const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      })
  );

const settled = (page: Page) =>
  expect
    .poll(() =>
      page.evaluate(() => {
        const [store] = (window as unknown as StoreWindow).__historyStore;
        return Object.values(store.getCurrentState().layers).filter((layer) => layer.tmpCanvas !== null).length;
      })
    )
    .toBe(0);

async function openApp(page: Page): Promise<void> {
  await installHooks(page);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect.poll(() => canvasColour(page)).toBe(WHITE);
  await exposeStore(page);
}

/** A Paint Bucket click in the middle of the document: one history state, on the active layer. */
async function fill(page: Page, hex: string, colour: string): Promise<void> {
  await setForegroundColor(page, hex, true);
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => canvasColour(page)).toBe(colour);
  await settled(page);
}

async function selectBucket(page: Page): Promise<void> {
  await clickToolButton(page, 'paint-bucket');
  await expectToolSelected(page, 'paint-bucket');
}

const failNextDraw = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as HookedWindow).__historyProof.failDraws = 1;
  });

const failedDraws = (page: Page) => page.evaluate(() => (window as unknown as HookedWindow).__historyProof.failed);

const hold = (page: Page, holding: boolean) =>
  page.evaluate((value) => {
    (window as unknown as HookedWindow).__historyProof.holding = value;
  }, holding);

const parked = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__historyProof.parked.map(({ kind }) => kind));

/** Releases parked `createImageBitmap` requests of one kind, the oldest or the newest of them, or all. */
const release = (page: Page, kind: Parked['kind'], which: 'oldest' | 'newest' | 'all') =>
  page.evaluate(
    async ({ wanted, pick }) => {
      const hooks = (window as unknown as HookedWindow).__historyProof;
      const matching = hooks.parked.filter((request) => request.kind === wanted);
      const chosen = pick === 'all' ? matching : matching.slice(...(pick === 'oldest' ? [0, 1] : [-1]));
      if (!chosen.length) throw new Error(`nothing parked of kind ${wanted}`);
      hooks.parked = hooks.parked.filter((request) => !chosen.includes(request));
      for (const request of chosen) await request.go();
      // One task, so whatever the release resumed has run.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    },
    { wanted: kind, pick: which }
  );

/** Two Undo shortcuts in one task: the second arrives while the first restore is still in flight. */
const undoTwiceInOneTask = (page: Page) =>
  page.evaluate(() => {
    const [store] = (window as unknown as StoreWindow).__historyStore;
    const press = () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true })
      );
      const state = store.getCurrentState();
      return {
        cursor: state.historyIndex,
        pending: store.hasPendingHistoryReplayPresentation(state.documentId, state.documentRevision),
      };
    };
    return [press(), press()];
  });

/** Keeps the console errors the page logs, so each test can require exactly the ones it provoked. */
function consoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text().split('\n')[0]!);
  });
  return errors;
}

const REFUSED_LOG = `History replay is unavailable Error: ${INJECTED_FAULT}`;

test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

test.describe('history navigation overlap and rollback, shipped UI', () => {
  /** States: 0 the new document, 1 a new layer, 2 red, 3 green, 4 blue (accepted, on screen). */
  async function threeFills(page: Page): Promise<void> {
    await openApp(page);
    await page.getByTestId('layers-new-layer-button').click();
    await selectBucket(page);
    await fill(page, '#ff0000', RED);
    await fill(page, '#00ff00', GREEN);
    await fill(page, '#0000ff', BLUE);
    await expectAccepted(page, 4, 5, BLUE, 'three fills');
  }

  test('a refused Undo keeps the accepted pixels and row, and the next Undo works', async ({ page }) => {
    const errors = consoleErrors(page);
    await threeFills(page);

    await failNextDraw(page);
    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 4, 5, BLUE, 'the refused Undo rolled back');
    expect(await failedDraws(page)).toBe(1);

    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 3, 5, GREEN, 'the next Undo');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectAccepted(page, 4, 5, BLUE, 'and Redo');
    expect(errors).toEqual([REFUSED_LOG]);
  });

  // Transitional (latest-wins): this test and the next are today's behaviour, not the intended one.
  test('a second Undo that overtakes the first lands two states back', async ({ page }) => {
    const errors = consoleErrors(page);
    await threeFills(page);

    expect(await undoTwiceInOneTask(page)).toEqual([
      { cursor: 3, pending: true },
      { cursor: 2, pending: true },
    ]);
    await expectAccepted(page, 2, 5, RED, 'two Undos in one task');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectAccepted(page, 3, 5, GREEN, 'Redo afterwards');
    expect(errors).toEqual([]);
  });

  test('when the overtaking Undo is refused, the state that was on screen comes back, not the skipped one', async ({
    page,
  }) => {
    const errors = consoleErrors(page);
    await threeFills(page);

    await failNextDraw(page);
    expect(await undoTwiceInOneTask(page)).toEqual([
      { cursor: 3, pending: true },
      { cursor: 2, pending: true },
    ]);
    // State 3 (green) was never accepted: rolling back to it is the defect.
    await expectAccepted(page, 4, 5, BLUE, 'both Undos rolled back to the accepted state');
    expect(await failedDraws(page)).toBe(1);

    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 3, 5, GREEN, 'the next Undo');
    expect(errors).toEqual([REFUSED_LOG]);
  });
});

test.describe('history navigation held in the compositor, seeded opening state', () => {
  /**
   * A white background and one blank layer of `colour`, opened as an "open document" state: the only step that does not
   * go through the UI.
   */
  async function seedDocument(page: Page, colour: string): Promise<void> {
    await openApp(page);
    await page.evaluate(
      async ({ layerColour, layerUtilsUrl }) => {
        const { createLayerSource } = (await import(
          /* @vite-ignore */ layerUtilsUrl
        )) as typeof import('../src/contexts/layer-utils.ts');
        const [store, dispatch] = (window as unknown as StoreWindow).__historyStore;
        const { totalSize: size, documentFrame: frame } = store.getCurrentState();
        type Layers = Parameters<typeof createLayerSource>[0]['layers'];
        const layers: Layers = {};
        const common = { kind: 'blank' as const, opacity: 1 };
        layers.L = createLayerSource({
          layerId: 'L',
          layers,
          source: { ...common, color: '#ffffff', size, isBedrock: true },
        });
        layers.M = createLayerSource({
          layerId: 'M',
          layers,
          source: { ...common, color: layerColour, pos: { x: 0, y: 0, ...size } },
        });
        // As in a fresh window: the new document's durable revisions start at one.
        dispatch({ type: 'SET_DURABLE_STATUS', payload: { status: 'unavailable', diagnostics: [] } });
        dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'history-proof',
            history: [
              { id: 'open', actionName: 'open document', layerId: 'L', documentSource: { layers, size, frame } },
            ],
            historyIndex: 0,
            updates: {
              layers,
              totalSize: size,
              documentFrame: frame,
              activeLayerId: 'M',
              hasImage: true,
              hasUnsavedChanges: true,
            },
          },
        });
      },
      { layerColour: colour, layerUtilsUrl: '/src/contexts/layer-utils.ts' }
    );
    await expect(historyRows(page)).toHaveCount(1);
  }

  /** States: 0 opened (white), 1 red, 2 green, 3 blue (accepted, on screen). */
  async function threeSeededFills(page: Page): Promise<void> {
    await seedDocument(page, '#ffffff');
    await selectBucket(page);
    await fill(page, '#ff0000', RED);
    await fill(page, '#00ff00', GREEN);
    await fill(page, '#0000ff', BLUE);
    await expectAccepted(page, 3, 4, BLUE, 'three fills');
  }

  /**
   * One Undo held in the compositor, then a tool switch whose flush promotes the replayed layers' bitmaps while the
   * Undo is still unaccepted. The accepted pixels must still be on screen.
   */
  async function holdUndoAndSwitchTool(page: Page): Promise<void> {
    await hold(page, true);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => parked(page)).toEqual(['compose']);
    expect(await readState(page)).toMatchObject({ cursor: 2, pending: true });
    await page.keyboard.press('h');
    await expect.poll(() => parked(page)).toEqual(['compose', 'promotion', 'promotion']);
    await release(page, 'promotion', 'all');
    await settled(page);
    expect(await readState(page)).toMatchObject({ cursor: 2, pending: true, closedRasters: 0 });
    expect(await canvasColour(page)).toBe(BLUE);
  }

  /** Repaints from the layers the rollback restored: a closed bitmap in them cannot be drawn. */
  async function expectLayersDrawable(
    page: Page,
    cursor: number,
    rowsAfterHide: number,
    colour: string
  ): Promise<void> {
    const topLayer = page.getByTitle('Drag to reorder').first();
    await topLayer.getByRole('button', { name: 'Hide layer' }).click();
    await expectAccepted(page, cursor + 1, rowsAfterHide, WHITE, 'the top layer hidden');
    await topLayer.getByRole('button', { name: 'Show layer' }).click();
    await expectAccepted(page, cursor + 2, rowsAfterHide + 1, colour, 'the restored layer shown again');
  }

  test('a refused held Undo restores pixels that can still be drawn after a tool switch', async ({ page }) => {
    const errors = consoleErrors(page);
    await threeSeededFills(page);
    await holdUndoAndSwitchTool(page);

    await failNextDraw(page);
    await hold(page, false);
    await release(page, 'compose', 'all');
    await expectAccepted(page, 3, 4, BLUE, 'the held Undo rolled back');
    expect(await failedDraws(page)).toBe(1);

    // Hiding and showing again at the tip appends states 4 and 5.
    await expectLayersDrawable(page, 3, 5, BLUE);
    expect(errors).toEqual([REFUSED_LOG]);
  });

  /** What a competing press must leave alone: the History state, the parked work and the pixels on screen. */
  const snapshot = async (page: Page) => ({
    ...(await readState(page)),
    parked: await parked(page),
    colour: await canvasColour(page),
  });

  test('a second Undo pressed while one is held changes nothing, and the held one rolls back when its draw fails', async ({
    page,
  }) => {
    const errors = consoleErrors(page);
    await threeSeededFills(page);
    await holdUndoAndSwitchTool(page);
    // Today the held Undo already shows cursor 2 before it is accepted. PEWORK-2020 keeps 3 until publication.
    const held = await snapshot(page);

    await page.keyboard.press('ControlOrMeta+z');
    await twoFrames(page);
    expect(await snapshot(page)).toEqual(held);

    // Still one composition. The second press was refused: nothing starts when the first one settles. A runtime that
    // holds the press and starts it after the drain (PEWORK-2020) needs the rest of this test changed.
    expect(await parked(page)).toEqual(['compose']);
    await failNextDraw(page);
    await hold(page, false);
    await release(page, 'compose', 'all');
    await expectAccepted(page, 3, 4, BLUE, 'the held Undo rolled back');
    expect(await failedDraws(page)).toBe(1);
    expect(await parked(page)).toEqual([]);

    // Once it has settled, the next Undo and Redo are admitted.
    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 2, 4, GREEN, 'a fresh Undo');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectAccepted(page, 3, 4, BLUE, 'a fresh Redo');
    await expectLayersDrawable(page, 3, 5, BLUE);
    expect(errors).toEqual([REFUSED_LOG]);
  });

  // Transitional (latest-wins): today's behaviour, not the intended one.
  test('a newer Undo accepted while an older one is held is not repainted by the late one', async ({ page }) => {
    const errors = consoleErrors(page);
    await threeSeededFills(page);
    await holdUndoAndSwitchTool(page);

    await hold(page, false);
    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 1, 4, RED, 'the newer Undo');
    await release(page, 'compose', 'all');
    await expectAccepted(page, 1, 4, RED, 'after the older Undo completed late');
    expect(errors).toEqual([]);
  });

  test('a Redo pressed while an earlier composition is pending changes nothing, and a later refused Redo rolls back', async ({
    page,
  }) => {
    const errors = consoleErrors(page);
    // States: 0 opened with a red top layer, 1 that layer hidden (white).
    await seedDocument(page, '#ff0000');
    await expectAccepted(page, 0, 1, RED, 'opened');
    await page.keyboard.press('h');
    await settled(page);

    // The hide's own presentation is composed in the background; hold it.
    await hold(page, true);
    await page.getByTitle('Drag to reorder').first().getByRole('button', { name: 'Hide layer' }).click();
    await expect.poll(() => parked(page)).toEqual(['compose']);
    await hold(page, false);
    await expect.poll(() => canvasColour(page)).toBe(WHITE);

    // A refused Undo first: without it the held presentation is stale by its durable revision and retires nothing.
    await failNextDraw(page);
    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 1, 2, WHITE, 'the refused Undo');
    await page.keyboard.press('ControlOrMeta+z');
    await expectAccepted(page, 0, 2, RED, 'the accepted Undo');
    await page.keyboard.press('z');
    await settled(page);

    // The hide's composition is still out, so this press must start no second one and change nothing.
    const before = await snapshot(page);
    expect(before.parked).toEqual(['compose']);
    await hold(page, true);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await twoFrames(page);
    expect(await snapshot(page)).toEqual(before);

    await hold(page, false);
    await release(page, 'compose', 'all');
    await expect.poll(() => parked(page)).toEqual([]);
    await twoFrames(page);
    // This pins a refusal. A runtime that holds the press and starts it once after the drain (PEWORK-2020) would be at
    // cursor 1 here, and needs the rest of this test changed. The older check that a presentation landing during a held
    // Redo keeps the rollback pixels drawable is gone: under first-wins no Redo is held then.
    await expectAccepted(page, 0, 2, RED, 'after the earlier composition drained');
    await failNextDraw(page);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(() => failedDraws(page)).toBe(2);
    await expectAccepted(page, 0, 2, RED, 'the refused Redo rolled back');

    // Editing at state 0 drops the redo state, so the hide takes its place.
    await expectLayersDrawable(page, 0, 2, RED);
    expect(errors).toEqual([REFUSED_LOG, REFUSED_LOG]);
  });
});
