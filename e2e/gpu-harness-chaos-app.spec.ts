/**
 * PEWORK-213 (pass 3): pointer chaos on the REAL application's brush path.
 *
 * The harness could only inject `device.destroy()`; the other injections on the card need a GPU stroke path,
 * a WASM solver or an OPFS slab, none of which exist in the repository. What does exist is the Draw tool, a
 * CPU 2D-canvas stroke committed on `pointerup`, and the way it ends a gesture is exactly what a pointer
 * chaos test can break. Each test starts a real stroke with real mouse events (`page.mouse`), then interrupts
 * it, and asserts what the application documents in code, with the reference:
 *
 *  - `pointercancel` after four dabs (`DrawToolArea.tsx` `handlePointerCancel`): releases the pointer
 *    and the document gesture, cancels the frame, clears the points and the preview overlay, and DOES NOT commit.
 *  - `pointercancel` before the first dab, and a `pointercancel` with no stroke at all: no state, no ink.
 *  - `pointerup` outside the window: pointer capture (`usePointerPosition.ts` `isPointerDownValid`) delivers it to the
 *    draw area, so the stroke commits as one state.
 *  - window blur mid-stroke: the draw path has no `blur` or `visibilitychange` listener, so a blur changes nothing and
 *    the stroke commits on `pointerup`. A blur is dispatched as the events a defocused window fires: headless Chrome
 *    cannot be made to lose focus (`bringToFront` on another page fired no event), so this is SYNTHETIC.
 *  - a second pointer (touch, over the Chrome DevTools Protocol) during a mouse stroke: `isPointerDownValid` lets the
 *    first pointer win, `isPointerUpValid` ignores the other pointer, so the mouse stroke is unaffected.
 *  - a `pointercancel` of another pointer id mid-stroke is ignored (`handlePointerCancel` compares ids).
 *
 * Three tests cover a stroke whose `pointerup` never reaches the draw area: the `pointerup` swallowed before the application
 * sees it (Chrome still drops the capture and reports `lostpointercapture` with no button down), the capture dropped while
 * the button is held and the button released over the sidebar (only `window` hears the release), and neither of those
 * reaching the application at all (only the next press of the same pointer proves the old one ended). They used to record the
 * application's behaviour as annotations, because there was no `lostpointercapture` handling: the preview stayed on the
 * overlay, Undo did nothing, and the next stroke committed ONE state holding both paths (PEWORK-213, "App finding A"). They
 * now assert the fix: the abandoned stroke commits exactly once, no ghost preview is left, Undo works, and the next stroke is
 * its own history state. Each test checks its premise from inside the page, so a recovery from an event that never went
 * missing cannot pass.
 *
 * The test that drops the capture leaves something else behind: the abandoned stroke is dragged over the sidebar with no pointer
 * capture, so the browser extends a TEXT SELECTION from the draw area into the sidebar. A press inside that selection is a text-drag
 * candidate: where Chrome starts the drag at once (Windows and Linux; the first CI run failed there only) the first move fires
 * `dragstart` and the browser cancels the mouse pointer, so the next stroke never starts. macOS waits 150 ms before it starts a text
 * drag, so a press that moves at once never showed it. The next stroke therefore holds its press past that delay on every platform
 * (`PRESS_HOLD_MS`), and the application must cancel the `dragstart` (`DrawToolArea.tsx`); a test of its own pins the same for a
 * selection that spans the canvas.
 *
 * Every test also checks: no console error (the shared fixture), no uncaught page error, the canvas elements and the
 * overlay left as they were found, the history length the test predicts, and that Undo and Redo still work.
 */
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

/** The four points the gesture moves through after the press: the dabs the card talks about. */
const DABS = 4;
const SETTLE_POLL_MS = 60;
const SETTLE_QUIET_READS = 4;
const SETTLE_TIMEOUT_MS = 5_000;
/**
 * Chrome starts a native text drag from a press inside a text selection once the press has been held this long on macOS (measured on
 * macOS Chrome 158: a 100 ms hold before the first move draws, a 160 ms hold starts the drag); on Windows and Linux it starts at once
 * (inferred from the hosted runners, where the stroke was lost with no hold at all). `PRESS_HOLD_MS` is a hold past it, so a test that
 * presses inside a selection behaves the same on every platform.
 */
const TEXT_DRAG_DELAY_MS = 150;
const PRESS_HOLD_MS = TEXT_DRAG_DELAY_MS + 50;

type AppState = {
  /** `<canvas>` elements in the document: the layer thumbnails, the overlays, the workspace. */
  canvases: number;
  /** Pixels with any alpha on the preview overlay: non-zero only while a stroke is being previewed. */
  overlayInkPixels: number;
  /** Rows of the history panel, undone ones included. */
  rows: number;
  /** Index of the "Current state" row, counted from the newest row (the panel lists it last); -1 when none is marked. */
  currentFromNewest: number;
};

async function readState(page: Page): Promise<AppState> {
  return page.evaluate(() => {
    const overlay = document.querySelector('[data-testid="tool-overlay-canvas"]') as HTMLCanvasElement;
    const alpha = overlay.getContext('2d')!.getImageData(0, 0, overlay.width, overlay.height).data;
    let overlayInkPixels = 0;
    for (let i = 3; i < alpha.length; i += 4) if (alpha[i]! > 0) overlayInkPixels++;
    const rows = Array.from(document.querySelectorAll('li[title="Click to go back to this state"]'));
    const marked = rows.findIndex((row) => row.querySelector('[title="Current state"]') !== null);
    return {
      canvases: document.querySelectorAll('canvas').length,
      overlayInkPixels,
      rows: rows.length,
      currentFromNewest: marked === -1 ? -1 : rows.length - 1 - marked,
    };
  });
}

/** The state once it has been identical for several reads in a row: a negative claim needs the page to have stopped. */
async function settledState(page: Page): Promise<AppState> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let previous = await readState(page);
  let quiet = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(SETTLE_POLL_MS);
    const next = await readState(page);
    quiet = JSON.stringify(next) === JSON.stringify(previous) ? quiet + 1 : 0;
    previous = next;
    if (quiet >= SETTLE_QUIET_READS) return next;
  }
  return previous;
}

type PointerTraffic = {
  swallowed: string[];
  area: string[];
  releasesOutsideArea: number;
  /** One entry per `dragstart` that reached `window`, after the application had its say: whether it was cancelled. */
  dragStarts: boolean[];
};

type Harness = {
  /** Client coordinates of a document point. */
  at: (x: number, y: number) => { x: number; y: number };
  /** The RGBA of one document pixel on the composited canvas. */
  pixel: (x: number, y: number) => Promise<string>;
  pageErrors: string[];
  baseline: AppState;
};

const PAPER = '255,255,255,255';
const INK = '255,0,0,255';

/** Opens the app on its default document with the Draw tool: solid red, 4 px wide, so a stroke's middle is exactly INK. */
async function openDrawing(page: Page): Promise<Harness> {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'draw');
  await page.locator('#alpha-slider').fill('1');
  await page.locator('#size-slider').fill('4');
  await setForegroundColor(page, '#ff0000', true);
  const size = await readWorkspaceDocumentSize(page, 'pointer chaos');
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('pointer chaos: no canvas bounding box');
  const baseline = await settledState(page);
  expect(baseline.overlayInkPixels, 'the preview overlay starts empty').toBe(0);
  return {
    at: (x, y) => {
      const point = documentToCanvasOffset(box, x, y, size);
      return { x: box.x + point.x, y: box.y + point.y };
    },
    pixel: (x, y) =>
      getWorkspaceCanvas(page).evaluate(
        (canvas, point) =>
          Array.from((canvas as HTMLCanvasElement).getContext('2d')!.getImageData(point.x, point.y, 1, 1).data).join(
            ','
          ),
        { x, y }
      ),
    pageErrors,
    baseline,
  };
}

/** The element the application listens on for the Draw tool: `DrawToolArea.tsx` renders `<div className="... cursor-draw">`. */
const drawArea = (page: Page) => page.locator('.cursor-draw');

/** Fires a real `PointerEvent` at the draw area, bubbling the way a browser's own would. */
async function firePointerEvent(
  page: Page,
  type: 'pointercancel' | 'pointerup',
  init: { pointerId: number; pointerType: 'mouse' | 'touch' }
): Promise<void> {
  await drawArea(page).evaluate(
    (element, args) => {
      element.dispatchEvent(
        new PointerEvent(args.type, {
          pointerId: args.pointerId,
          pointerType: args.pointerType,
          isPrimary: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        })
      );
    },
    { type, ...init }
  );
}

/**
 * What the draw area is told, from inside the page, and the events this test removes from the application.
 *
 * `swallow` lists event types stopped once, in capture phase on `window`, before any listener of the application can see
 * them. `area` records what still reaches the draw area itself (`type:buttons=n`), `releasesOutsideArea` counts the
 * `pointerup`s that reached `window` from an element other than the draw area, `dragStarts` records each native `dragstart`
 * and whether the application cancelled it. Registered BEFORE the swallowing listeners on purpose: the first one records,
 * the second one removes.
 */
async function recordPointerTraffic(page: Page, swallow: readonly string[]) {
  await page.evaluate((swallowTypes) => {
    type Traffic = {
      swallowed: string[];
      area: string[];
      releasesOutsideArea: number;
      dragStarts: boolean[];
    };
    const traffic: Traffic = { swallowed: [], area: [], releasesOutsideArea: 0, dragStarts: [] };
    (window as unknown as { __pointerTraffic: Traffic }).__pointerTraffic = traffic;
    const area = document.querySelector('.cursor-draw')!;
    for (const type of ['pointerup', 'lostpointercapture']) {
      area.addEventListener(type, (event) => traffic.area.push(`${type}:buttons=${(event as PointerEvent).buttons}`));
    }
    window.addEventListener('pointerup', (event) => {
      if (!(event.target as Element).closest('.cursor-draw')) traffic.releasesOutsideArea++;
    });
    // Bubble phase on `window`: React's root listener has already run, so `defaultPrevented` is the application's answer.
    window.addEventListener('dragstart', (event) => traffic.dragStarts.push(event.defaultPrevented));
    for (const type of swallowTypes) {
      const swallowOnce = (event: Event) => {
        traffic.swallowed.push(type);
        event.stopImmediatePropagation();
        window.removeEventListener(type, swallowOnce, true);
      };
      window.addEventListener(type, swallowOnce, true);
    }
  }, swallow);
  return {
    read: (): Promise<PointerTraffic> =>
      page.evaluate(() => (window as unknown as { __pointerTraffic: PointerTraffic }).__pointerTraffic),
  };
}

/**
 * The premise of the hold, and the fix: the browser did try a text drag (at least one `dragstart` reached the window, so the
 * hold is not dead code) and the application cancelled every one. It does not insist on exactly one: how many `dragstart`s
 * a platform sends for a refused drag is the browser's business, and only macOS has been measured.
 */
function expectDragStartsCancelled(dragStarts: readonly boolean[], what: string) {
  expect(dragStarts.length, `${what}: a dragstart was seen`).toBeGreaterThan(0);
  expect(
    dragStarts.filter((cancelled) => !cancelled),
    `${what}: none was left uncancelled`
  ).toEqual([]);
}

/**
 * Presses at `from` and moves through `DABS` points along a horizontal line to `to`; the button stays down. `holdMs` waits
 * between the press and the first move (see `PRESS_HOLD_MS`).
 */
async function pressAndDrag(page: Page, h: Harness, from: [number, number], to: [number, number], holdMs = 0) {
  const start = h.at(...from);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  if (holdMs > 0) await page.waitForTimeout(holdMs);
  for (let i = 1; i <= DABS; i++) {
    const x = from[0] + ((to[0] - from[0]) * i) / DABS;
    const y = from[1] + ((to[1] - from[1]) * i) / DABS;
    const point = h.at(x, y);
    await page.mouse.move(point.x, point.y);
  }
}

/** A complete, undisturbed stroke; returns when the application has committed it. */
async function normalStroke(page: Page, h: Harness, y: number, before: AppState): Promise<AppState> {
  await pressAndDrag(page, h, [100, y], [260, y]);
  await page.mouse.up();
  await expect
    .poll(async () => (await readState(page)).rows, { message: 'a normal stroke commits one history state' })
    .toBe(before.rows + 1);
  return settledState(page);
}

/** After a stroke at `y`: it is ink in the middle, Undo removes exactly it, Redo brings it back. */
async function expectUndoRedoWork(page: Page, h: Harness, y: number, after: AppState) {
  expect(await h.pixel(180, y), 'the stroke is ink').toBe(INK);
  await page.getByTestId('undo-button').click();
  await expect.poll(() => h.pixel(180, y), { message: 'undo removes the stroke' }).toBe(PAPER);
  expect((await settledState(page)).currentFromNewest, 'undo moves the marker one row').toBe(
    after.currentFromNewest + 1
  );
  await page.getByTestId('redo-button').click();
  await expect.poll(() => h.pixel(180, y), { message: 'redo brings it back' }).toBe(INK);
  expect(await settledState(page), 'redo returns to the state before the undo').toEqual(after);
}

/** The shared tail of every test: nothing the page printed or threw, and the wedge probe passed. */
function expectNoPageErrors(h: Harness) {
  expect(h.pageErrors, 'uncaught page errors').toEqual([]);
}

test.describe('pointer chaos on the real brush path (PEWORK-213)', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test('pointercancel after four dabs: no pixel and no history state, the preview is gone, the next stroke commits exactly one state', async ({
    page,
  }) => {
    const h = await openDrawing(page);
    await pressAndDrag(page, h, [100, 100], [260, 100]);
    await expect
      .poll(async () => (await readState(page)).overlayInkPixels, {
        message: 'the preview shows the stroke in progress',
      })
      .toBeGreaterThan(0);
    const midStroke = await readState(page);
    expect(midStroke.rows, 'nothing is committed while the button is down').toBe(h.baseline.rows);

    await firePointerEvent(page, 'pointercancel', { pointerId: 1, pointerType: 'mouse' });
    const cancelled = await settledState(page);
    expect(cancelled.overlayInkPixels, 'the cancel cleared the preview').toBe(0);
    expect(cancelled, 'nothing changed but the preview').toEqual(h.baseline);
    expect(await h.pixel(180, 100), 'no pixel was committed').toBe(PAPER);

    // The physical button is still down. Its release must not commit what was cancelled.
    await page.mouse.up();
    expect(await settledState(page), 'the release after the cancel changes nothing').toEqual(h.baseline);
    expect(await h.pixel(180, 100)).toBe(PAPER);

    const after = await normalStroke(page, h, 200, h.baseline);
    expect(after.canvases, 'one new layer thumbnail and no leaked preview canvas').toBe(h.baseline.canvases + 1);
    expect(after.overlayInkPixels).toBe(0);
    expect(await h.pixel(180, 100), 'the cancelled stroke is still not there').toBe(PAPER);
    await expectUndoRedoWork(page, h, 200, after);
    expectNoPageErrors(h);
  });

  test('pointercancel before the first dab, and one with no stroke at all, change nothing', async ({ page }) => {
    const h = await openDrawing(page);

    await firePointerEvent(page, 'pointercancel', { pointerId: 1, pointerType: 'mouse' });
    expect(await settledState(page), 'a pointercancel with no gesture open is ignored').toEqual(h.baseline);

    const press = h.at(150, 300);
    await page.mouse.move(press.x, press.y);
    await page.mouse.down();
    await firePointerEvent(page, 'pointercancel', { pointerId: 1, pointerType: 'mouse' });
    expect(await settledState(page), 'cancelled before any movement: nothing left').toEqual(h.baseline);
    await page.mouse.up();
    expect(await settledState(page), 'the release after it commits nothing').toEqual(h.baseline);
    expect(await h.pixel(150, 300), 'the press left no mark').toBe(PAPER);

    const after = await normalStroke(page, h, 200, h.baseline);
    expect(after.canvases).toBe(h.baseline.canvases + 1);
    await expectUndoRedoWork(page, h, 200, after);
    expectNoPageErrors(h);
  });

  test('pointerup outside the window still ends the stroke: one committed state, the part on the canvas is ink', async ({
    page,
  }) => {
    const h = await openDrawing(page);
    await pressAndDrag(page, h, [100, 300], [260, 300]);
    await page.mouse.move(-50, -50, { steps: 2 });
    await page.mouse.up();
    await expect.poll(async () => (await readState(page)).rows).toBe(h.baseline.rows + 1);
    const after = await settledState(page);
    expect(after.overlayInkPixels, 'the preview was cleared by the commit').toBe(0);
    expect(after.canvases, 'one new layer thumbnail').toBe(h.baseline.canvases + 1);
    expect(await h.pixel(130, 300), 'the part drawn inside the canvas is ink').toBe(INK);

    const next = await normalStroke(page, h, 400, after);
    await expectUndoRedoWork(page, h, 400, next);
    expectNoPageErrors(h);
  });

  test('window blur mid-stroke (synthetic events) changes nothing: the stroke commits on pointerup as one state', async ({
    page,
  }) => {
    const h = await openDrawing(page);
    await pressAndDrag(page, h, [100, 100], [200, 100]);
    const before = await readState(page);
    expect(before.overlayInkPixels).toBeGreaterThan(0);
    await page.evaluate(() => {
      window.dispatchEvent(new FocusEvent('blur'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const blurred = await settledState(page);
    expect(blurred.overlayInkPixels, 'the blur neither cancelled nor committed the stroke').toBe(
      before.overlayInkPixels
    );
    expect(blurred.rows).toBe(h.baseline.rows);
    const rest = h.at(260, 100);
    await page.mouse.move(rest.x, rest.y);
    await page.mouse.up();
    await expect.poll(async () => (await readState(page)).rows).toBe(h.baseline.rows + 1);
    const after = await settledState(page);
    expect(after.canvases).toBe(h.baseline.canvases + 1);
    expect(await h.pixel(110, 100), 'ink from before the blur').toBe(INK);
    expect(await h.pixel(250, 100), 'ink from after the blur').toBe(INK);
    await expectUndoRedoWork(page, h, 100, after);
    expectNoPageErrors(h);
  });

  test('a second pointer (touch, ended or cancelled) during a mouse stroke does not disturb it: one state, no pan or zoom', async ({
    page,
    context,
  }) => {
    const h = await openDrawing(page);
    const view = () =>
      page.getByTestId('workspace-container').evaluate((node) => ({
        zoom: node.getAttribute('data-view-zoom'),
        panX: node.getAttribute('data-view-pan-x'),
        panY: node.getAttribute('data-view-pan-y'),
      }));
    const viewBefore = await view();
    // Count what the draw area is sent by the second pointer, so that "it did not disturb the stroke" cannot pass because the
    // touch never arrived anywhere near it. Each entry names which touch press it belongs to, by order of first appearance, so
    // that an event of some other pointer cannot stand in for the second press's own.
    await drawArea(page).evaluate((element) => {
      const seen: string[] = [];
      const touchIds: number[] = [];
      (window as unknown as { __touchSeen: string[] }).__touchSeen = seen;
      for (const type of ['pointerdown', 'pointerup', 'pointercancel']) {
        element.addEventListener(type, (event) => {
          const { pointerType, pointerId } = event as PointerEvent;
          if (pointerType !== 'touch') return;
          if (!touchIds.includes(pointerId)) touchIds.push(pointerId);
          seen.push(`${type}:${touchIds.indexOf(pointerId) + 1}`);
        });
      }
    });
    await pressAndDrag(page, h, [100, 400], [200, 400]);
    const cdp = await context.newCDPSession(page);
    const touchAt = h.at(600, 300);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', dx = 0) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: touchAt.x + dx, y: touchAt.y, id: 7 }],
      });
    await touch('touchStart');
    await touch('touchMove', 20);
    await touch('touchEnd');
    await touch('touchStart', 40);
    await touch('touchCancel');
    // The protocol's reply to `touchCancel` does not promise that the DOM `pointercancel` has been dispatched yet (under CPU
    // throttling it arrives well after the reply), so wait for the whole sequence instead of reading it once.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __touchSeen: string[] }).__touchSeen), {
        message: 'the second pointer reached the draw area: two presses, one release, one cancel',
      })
      .toEqual(['pointerdown:1', 'pointerup:1', 'pointerdown:2', 'pointercancel:2']);
    const during = await settledState(page);
    expect(during.overlayInkPixels, 'the mouse stroke is still being previewed').toBeGreaterThan(0);
    expect(during.rows, 'the touch added no state').toBe(h.baseline.rows);

    const rest = h.at(260, 400);
    await page.mouse.move(rest.x, rest.y);
    await page.mouse.up();
    await expect.poll(async () => (await readState(page)).rows).toBe(h.baseline.rows + 1);
    const after = await settledState(page);
    expect(after.canvases).toBe(h.baseline.canvases + 1);
    expect(await h.pixel(130, 400), 'the mouse stroke is complete').toBe(INK);
    expect(await h.pixel(250, 400)).toBe(INK);
    expect(await h.pixel(600, 300), 'the touch drew nothing').toBe(PAPER);
    expect(await view(), 'the touch did not pan or zoom the view').toEqual(viewBefore);
    await expectUndoRedoWork(page, h, 400, after);
    expectNoPageErrors(h);
  });

  test('a pointercancel of another pointer id mid-stroke is ignored: the stroke is not cancelled', async ({ page }) => {
    const h = await openDrawing(page);
    await pressAndDrag(page, h, [100, 500], [200, 500]);
    await firePointerEvent(page, 'pointercancel', { pointerId: 99, pointerType: 'touch' });
    const during = await settledState(page);
    expect(during.overlayInkPixels, 'the foreign cancel did not clear the preview').toBeGreaterThan(0);
    const rest = h.at(260, 500);
    await page.mouse.move(rest.x, rest.y);
    await page.mouse.up();
    await expect.poll(async () => (await readState(page)).rows).toBe(h.baseline.rows + 1);
    const after = await settledState(page);
    await expectUndoRedoWork(page, h, 500, after);
    expectNoPageErrors(h);
  });

  test('a text selection spanning the canvas does not turn a press-and-drag into a text drag: the stroke still commits', async ({
    page,
  }) => {
    const h = await openDrawing(page);
    const traffic = await recordPointerTraffic(page, []);
    // Any text selection that spans the draw area makes a press on it a text-drag candidate; here: all of it.
    const selected = await page.evaluate(() => {
      window.getSelection()!.selectAllChildren(document.body);
      return window.getSelection()!.type;
    });
    expect(selected, 'the premise: a text selection spans the page').toBe('Range');

    await pressAndDrag(page, h, [100, 300], [260, 300], PRESS_HOLD_MS);
    await page.mouse.up();
    await expect
      .poll(async () => (await readState(page)).rows, { message: 'the stroke commits one history state' })
      .toBe(h.baseline.rows + 1);
    const seen = await traffic.read();
    expectDragStartsCancelled(seen.dragStarts, 'the browser tried a text drag from the selection');
    const after = await settledState(page);
    expect(after.overlayInkPixels, 'the preview was cleared by the commit').toBe(0);
    expect(after.canvases, 'one new layer thumbnail').toBe(h.baseline.canvases + 1);
    expect(await h.pixel(130, 300), 'the stroke is ink').toBe(INK);
    expect(await h.pixel(250, 300)).toBe(INK);
    await expectUndoRedoWork(page, h, 300, after);
    expectNoPageErrors(h);
  });

  /**
   * A stroke whose `pointerup` never reaches the draw area. Three ways to get there, each with its premise checked
   * from inside the page (a test that "recovers" from an event that never went missing proves nothing):
   *
   *  - the `pointerup` is swallowed in capture phase before the application sees it. Chrome still drops the capture
   *    afterwards and reports `lostpointercapture` with `buttons === 0`, which is the application's cue that the press
   *    is over.
   *  - the capture is dropped while the button is down (`buttons === 1` on the `lostpointercapture`, which is NOT an
   *    end: the button is held) and the button is released over the sidebar, so only `window` hears the `pointerup`.
   *  - neither the `pointerup` nor the `lostpointercapture` arrives: the only sign of life is the same pointer
   *    pressing again, which can only follow a release, so the next press finalises the abandoned stroke.
   *
   * What the application must do in all three: commit the abandoned stroke exactly once (what was drawn is a finished
   * stroke), clear the preview, and give the next stroke its own history state instead of absorbing the old path.
   */
  const NEVER_ENDS = [
    { how: 'the pointerup is swallowed', swallow: ['pointerup'], dropCapture: false, finishedBeforeNextPress: true },
    {
      how: 'capture is lost and the button is released over the sidebar',
      swallow: [],
      dropCapture: true,
      finishedBeforeNextPress: true,
    },
    {
      // The application is told nothing, so nothing can have finished the stroke before the next press does.
      how: 'neither the pointerup nor the capture loss reaches the app',
      swallow: ['pointerup', 'lostpointercapture'],
      dropCapture: false,
      finishedBeforeNextPress: false,
    },
  ] as const;

  for (const { how, swallow, dropCapture, finishedBeforeNextPress } of NEVER_ENDS) {
    test(`a stroke that never ends (${how}) commits once, leaves no ghost, and the next stroke is its own state`, async ({
      page,
    }, testInfo: TestInfo) => {
      const h = await openDrawing(page);
      // One ordinary stroke first, so there is history around the abandoned one.
      const first = await normalStroke(page, h, 500, h.baseline);
      const traffic = await recordPointerTraffic(page, swallow);

      await pressAndDrag(page, h, [100, 200], [260, 200]);
      if (dropCapture) {
        await drawArea(page).evaluate((element) => element.releasePointerCapture(1));
        await page.mouse.move(1200, 300, { steps: 3 });
      }
      await page.mouse.up();

      const seen = await traffic.read();
      expect(seen.swallowed, 'the events this variant removes from the application were removed').toEqual([...swallow]);
      expect(
        seen.area.filter((entry) => entry.startsWith('pointerup')),
        'the draw area never heard the release'
      ).toEqual([]);
      if (how === 'the pointerup is swallowed') {
        expect(seen.area, 'the browser still reported the capture loss, with no button down').toEqual([
          'lostpointercapture:buttons=0',
        ]);
      } else if (dropCapture) {
        expect(seen.area, 'the capture was dropped with the button held').toEqual(['lostpointercapture:buttons=1']);
        expect(seen.releasesOutsideArea, 'the release landed on another element').toBe(1);
      } else {
        expect(seen.area, 'the draw area was told nothing at all').toEqual([]);
      }

      if (finishedBeforeNextPress) {
        // Finished by the capture loss or the release: committed once, preview gone, and Undo works.
        await expect
          .poll(async () => (await readState(page)).rows, { message: 'the abandoned stroke commits exactly one state' })
          .toBe(first.rows + 1);
        const afterAbandoned = await settledState(page);
        expect(afterAbandoned.rows, 'and nothing more than one state').toBe(first.rows + 1);
        expect(afterAbandoned.overlayInkPixels, 'no ghost preview is left').toBe(0);
        expect(afterAbandoned.canvases, 'one layer for the abandoned stroke').toBe(first.canvases + 1);
        expect(await h.pixel(180, 200), 'the part that was drawn is committed ink').toBe(INK);
        await expectUndoRedoWork(page, h, 200, afterAbandoned);
      } else {
        const interim = await settledState(page);
        testInfo.annotations.push({
          type: 'interim',
          description: `${how}: preview ink pixels ${interim.overlayInkPixels}, history rows ${interim.rows} (${first.rows} before the stroke); not asserted`,
        });
      }

      // The next press-drag-release, somewhere else, held past the text-drag delay (see `PRESS_HOLD_MS`).
      await pressAndDrag(page, h, [100, 300], [260, 300], PRESS_HOLD_MS);
      await page.mouse.up();
      await expect
        .poll(async () => (await readState(page)).rows, {
          message: 'the abandoned stroke and the next stroke are two states, not one',
        })
        .toBe(first.rows + 2);
      if (dropCapture) {
        // The premise of the hold: the drag without capture left a text selection under the press, so the browser tried to start a
        // text drag from it, and the application cancelled that. Without this the hold could be dead code.
        expectDragStartsCancelled(
          (await traffic.read()).dragStarts,
          'the browser tried a text drag from the leftover selection'
        );
      }
      const recovered = await settledState(page);
      expect(recovered.rows, 'exactly two new states').toBe(first.rows + 2);
      expect(recovered.overlayInkPixels, 'no ghost preview is left').toBe(0);
      expect(recovered.canvases, 'one layer per stroke').toBe(first.canvases + 2);
      expect(await h.pixel(180, 300), 'the next stroke is ink').toBe(INK);
      expect(await h.pixel(180, 200), 'the abandoned stroke is ink').toBe(INK);
      expect(await h.pixel(180, 500), 'the earlier stroke is untouched').toBe(INK);

      // Undo takes back the next stroke alone: the abandoned path is its own state, not part of this one.
      await page.getByTestId('undo-button').click();
      await expect.poll(() => h.pixel(180, 300), { message: 'undo removes the next stroke' }).toBe(PAPER);
      expect(await h.pixel(180, 200), 'the abandoned stroke is still there').toBe(INK);
      await page.getByTestId('undo-button').click();
      await expect.poll(() => h.pixel(180, 200), { message: 'a second undo removes the abandoned stroke' }).toBe(PAPER);
      expect(await h.pixel(180, 500), 'the earlier stroke is still there').toBe(INK);
      await page.getByTestId('redo-button').click();
      await page.getByTestId('redo-button').click();
      await expect.poll(() => h.pixel(180, 300), { message: 'redo brings both back' }).toBe(INK);
      expect(await h.pixel(180, 200)).toBe(INK);
      expect(await settledState(page), 'redo returns to the state before the undos').toEqual(recovered);

      // One more stroke, to show the application is back to normal and the earlier ones cost it nothing lasting.
      const third = await normalStroke(page, h, 400, recovered);
      expect(await h.pixel(180, 400)).toBe(INK);
      await expectUndoRedoWork(page, h, 400, third);
      expectNoPageErrors(h);
    });
  }
});
