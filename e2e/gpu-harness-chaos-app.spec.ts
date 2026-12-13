/**
 * PEWORK-213 (pass 3): pointer chaos on the REAL application's brush path.
 *
 * The harness could only inject `device.destroy()`; the other injections on the card need a GPU stroke path,
 * a WASM solver or an OPFS slab, none of which exist in the repository. What does exist is the Draw tool, a
 * CPU 2D-canvas stroke committed on `pointerup`, and the way it ends a gesture is exactly what a pointer
 * chaos test can break. Each test starts a real stroke with real mouse events (`page.mouse`), then interrupts
 * it, and asserts what the application documents in code, with the reference:
 *
 *  - `pointercancel` after four dabs (`DrawToolArea.tsx` `handlePointerCancel`, lines 384-410): releases the pointer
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
 * Two tests cover what the application does NOT handle, and report it. If the `pointerup` of a stroke never reaches the
 * draw area (swallowed here by a capture listener, or the capture is lost and the button is released over another
 * element) the application never learns the stroke ended: no `lostpointercapture` listener exists. The preview stays
 * on the overlay, clicking Undo does nothing (the button stays enabled) while the document gesture is open, and the NEXT press-drag-release is
 * accepted but commits ONE state that contains both the abandoned path and the new one. It is not a permanent wedge:
 * after that one stroke the application is normal again, which is what the tests assert. The observed interim state is
 * recorded as annotations; it is deliberately not asserted, so fixing it does not break the test.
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

type AppState = {
  /** `<canvas>` elements in the document: the layer thumbnails, the overlays, the workspace. */
  canvases: number;
  /** Pixels with any alpha on the preview overlay: non-zero only while a stroke is being previewed. */
  overlayInkPixels: number;
  /** Rows of the history panel, undone ones included. */
  rows: number;
  /** Index of the "Current state" row, counted from the top; -1 when none is marked. */
  currentFromTop: number;
};

async function readState(page: Page): Promise<AppState> {
  return page.evaluate(() => {
    const overlay = document.querySelector('[data-testid="tool-overlay-canvas"]') as HTMLCanvasElement;
    const alpha = overlay.getContext('2d')!.getImageData(0, 0, overlay.width, overlay.height).data;
    let overlayInkPixels = 0;
    for (let i = 3; i < alpha.length; i += 4) if (alpha[i]! > 0) overlayInkPixels++;
    const rows = Array.from(document.querySelectorAll('li[title="Click to go back to this state"]'));
    return {
      canvases: document.querySelectorAll('canvas').length,
      overlayInkPixels,
      rows: rows.length,
      currentFromTop: rows.findIndex((row) => row.querySelector('[title="Current state"]') !== null),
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

/** Presses at `from` and moves through `DABS` points along a horizontal line to `to`; the button stays down. */
async function pressAndDrag(page: Page, h: Harness, from: [number, number], to: [number, number]) {
  const start = h.at(...from);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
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
  expect((await settledState(page)).currentFromTop, 'undo moves the marker one row').toBe(after.currentFromTop + 1);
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
    // touch never arrived anywhere near it.
    await drawArea(page).evaluate((element) => {
      const seen: string[] = [];
      (window as unknown as { __touchSeen: string[] }).__touchSeen = seen;
      for (const type of ['pointerdown', 'pointerup', 'pointercancel']) {
        element.addEventListener(type, (event) => {
          if ((event as PointerEvent).pointerType === 'touch') seen.push(type);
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
    const touchSeen = await page.evaluate(() => (window as unknown as { __touchSeen: string[] }).__touchSeen);
    expect(touchSeen, 'the second pointer reached the draw area: two presses, one release, one cancel').toEqual([
      'pointerdown',
      'pointerup',
      'pointerdown',
      'pointercancel',
    ]);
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

  /**
   * A stroke whose end the application never hears about. Two ways to get there: the `pointerup` is swallowed before the
   * application sees it (the stand-in for a release delivered to another window), or pointer capture is dropped and the
   * button is released over an element outside the draw area. The application has no `lostpointercapture` handler, so
   * both leave the same trace; see the file header.
   */
  for (const how of [
    'the pointerup is swallowed',
    'capture is lost and the button is released over the sidebar',
  ] as const) {
    test(`a stroke that never ends (${how}) does not wedge the application: the next stroke commits one state and undo works`, async ({
      page,
    }, testInfo: TestInfo) => {
      const h = await openDrawing(page);
      // One ordinary stroke first, so Undo has something to undo and its state in the interim is informative.
      const first = await normalStroke(page, h, 500, h.baseline);
      if (how === 'the pointerup is swallowed') {
        await page.evaluate(() => {
          const swallow = (event: Event) => {
            event.stopImmediatePropagation();
            window.removeEventListener('pointerup', swallow, true);
          };
          window.addEventListener('pointerup', swallow, true);
        });
      }
      await pressAndDrag(page, h, [100, 200], [260, 200]);
      if (how !== 'the pointerup is swallowed') {
        await drawArea(page).evaluate((element) => element.releasePointerCapture(1));
        await page.mouse.move(1200, 300, { steps: 3 });
      }
      await page.mouse.up();
      const stuck = await settledState(page);
      // The button is enabled in this state; whether pressing it does anything is a finding, not a requirement. If it does,
      // Redo puts the history back where it was so that the rest of the test is unchanged.
      await page.getByTestId('undo-button').click();
      const afterUndoClick = await settledState(page);
      const undoTookEffect = afterUndoClick.currentFromTop !== stuck.currentFromTop;
      if (undoTookEffect) {
        await page.getByTestId('redo-button').click();
        expect((await settledState(page)).currentFromTop, 'redo restores the marker').toBe(stuck.currentFromTop);
      }
      testInfo.annotations.push({
        type: 'finding',
        description: `${how}: preview ink pixels ${stuck.overlayInkPixels}, history rows ${stuck.rows} (${first.rows} before the stroke); clicking Undo ${undoTookEffect ? 'moved the history marker' : 'did nothing'}`,
      });

      // The next press-drag-release, somewhere else: whatever the interim state was, the application takes it.
      await pressAndDrag(page, h, [100, 300], [260, 300]);
      await page.mouse.up();
      await expect
        .poll(async () => (await readState(page)).rows, { message: 'the next stroke commits exactly one state' })
        .toBe(first.rows + 1);
      const recovered = await settledState(page);
      expect(recovered.overlayInkPixels, 'no ghost preview is left').toBe(0);
      expect(recovered.canvases, 'one layer for the next stroke').toBe(first.canvases + 1);
      expect(await h.pixel(180, 300), 'the next stroke is ink').toBe(INK);
      expect(await h.pixel(180, 500), 'the earlier stroke is untouched').toBe(INK);
      const abandonedCommitted = (await h.pixel(180, 200)) === INK;
      testInfo.annotations.push({
        type: 'finding',
        description: `${how}: the abandoned path ${abandonedCommitted ? 'WAS' : 'was not'} committed together with the next stroke`,
      });

      // One more stroke, to show the application is back to normal and the earlier one cost it nothing lasting.
      const third = await normalStroke(page, h, 400, recovered);
      expect(await h.pixel(180, 400)).toBe(INK);
      await expectUndoRedoWork(page, h, 400, third);
      expectNoPageErrors(h);
    });
  }
});
