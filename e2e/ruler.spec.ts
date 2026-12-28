import { expect, type Page, test } from './fixtures/extended-test';
import { experimentalToolTest } from './helpers/experimental-tools';
import { acceptDiscardPrompt } from './helpers/discard-prompt';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * The Ruler is a PIXEL_FREE tool, so there is nothing here to assert about pixels. What this spec
 * proves instead is the wiring a unit test cannot reach: that the rail's `I` tile reaches a tool
 * whose area mounts, that a real pointer drag across the workspace canvas publishes readouts into
 * the real options bar, and that `Shift+I` reaches the Ruler by the cycle rather than by a tile
 * that does not exist.
 *
 * The readouts are `<output>` elements carrying `data-testid="ruler-x"` and friends, which is the
 * one place this app's options bars are allowed a test id: they are readouts rather than controls,
 * and a control would be addressed by its label instead.
 */
const readout = (page: Page, id: string) => page.getByTestId(id);

/** The ruler is selected and its readout bar is mounted. */
const expectRulerActive = async (page: Page) => {
  await expect(readout(page, 'ruler-d1'), 'the Ruler bar is the active tool').toBeVisible();
};

test.describe('the Ruler tool', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    // The app seeds a Blank document on load, so this waits for the document that already exists
    // rather than creating one: there is no "create" gesture to get wrong, and the composition
    // poll is what proves the canvas is live rather than merely present.
    await page.goto('/');
    await expect(page.getByTestId('workspace-canvas')).toBeVisible();
    await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  });

  test('reports a drag as X, Y, W, H, the angle and the length', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await clickToolButton(page, 'eyedropper');
    await openToolFlyout(page, 'eyedropper');
    await selectFromFlyout(page, { toolName: 'ruler', label: 'Ruler Tool' });
    await expectRulerActive(page);

    // Empty before anything is dragged, so a bar showing stale numbers fails here rather than
    // quietly satisfying the assertions below.
    await expect(readout(page, 'ruler-d1')).toHaveText('');

    const canvas = page.getByTestId('workspace-canvas');
    const box = await canvas.boundingBox();
    expect(box, 'the workspace canvas must be on screen to drag across it').not.toBeNull();
    const from = { x: box!.x + box!.width * 0.3, y: box!.y + box!.height * 0.3 };
    const to = { x: box!.x + box!.width * 0.3, y: box!.y + box!.height * 0.6 };

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();

    // A purely vertical drag is the one shape whose every readout is knowable in advance: W is
    // zero, A is a right angle, and H equals D1. The exact pixel values depend on the contain fit,
    // which is why the assertions are relational rather than literal.
    await expect(readout(page, 'ruler-w')).toHaveText('0 px');
    await expect(readout(page, 'ruler-a')).toHaveText('90°');
    await expect(readout(page, 'ruler-h')).not.toHaveText('');
    await expect(readout(page, 'ruler-d1')).not.toHaveText('');
    await expect(readout(page, 'ruler-y')).not.toHaveText('');
    // No protractor has been pulled out, so D2 is absent rather than zero.
    await expect(readout(page, 'ruler-d2')).toHaveText('');
  });

  test('clears the line on Clear, and greys the button while there is nothing to clear', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await clickToolButton(page, 'eyedropper');
    await openToolFlyout(page, 'eyedropper');
    await selectFromFlyout(page, { toolName: 'ruler', label: 'Ruler Tool' });

    await expect(page.getByTestId('ruler-clear')).toBeDisabled();

    const box = (await page.getByTestId('workspace-canvas').boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 6 });
    await page.mouse.up();

    await expect(page.getByTestId('ruler-clear')).toBeEnabled();
    await page.getByTestId('ruler-clear').click();

    await expect(readout(page, 'ruler-d1')).toHaveText('');
    await expect(page.getByTestId('ruler-clear')).toBeDisabled();
  });

  test('a same-size new document clears the old ruler line and accepts a fresh one', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    const newSameSizeDocument = async (discard = false) => {
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-new-button').click();
      if (discard) await acceptDiscardPrompt(page);
      await expect(page.getByTestId('new-image-dialog')).toBeVisible();
      await page.getByTestId('new-image-width-input').fill('640');
      await page.getByTestId('new-image-height-input').fill('480');
      await page.getByTestId('new-image-dialog-submit-button').click();
      await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
      await expect(page.getByTestId('workspace-canvas')).toBeVisible();
    };
    const drawMeasurement = async () => {
      const box = await page.getByTestId('workspace-canvas').boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width * 0.4, box!.y + box!.height * 0.4);
      await page.mouse.down();
      await page.mouse.move(box!.x + box!.width * 0.6, box!.y + box!.height * 0.5, { steps: 6 });
      await page.mouse.up();
      await expect(readout(page, 'ruler-d1')).not.toHaveText('');
    };

    await newSameSizeDocument();
    await clickToolButton(page, 'eyedropper');
    await openToolFlyout(page, 'eyedropper');
    await selectFromFlyout(page, { toolName: 'ruler', label: 'Ruler Tool' });
    await expectRulerActive(page);
    await drawMeasurement();

    await newSameSizeDocument(true);
    await expect(readout(page, 'ruler-d1')).toHaveText('');
    await expect(page.getByTestId('ruler-clear')).toBeDisabled();
    await drawMeasurement();
    await expect(page.getByTestId('ruler-clear')).toBeEnabled();
  });

  test('records no history state, because a measuring line is nonprinting', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await clickToolButton(page, 'eyedropper');
    await openToolFlyout(page, 'eyedropper');
    await selectFromFlyout(page, { toolName: 'ruler', label: 'Ruler Tool' });

    const box = (await page.getByTestId('workspace-canvas').boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 6 });
    await page.mouse.up();

    // The History panel's Undo is the app's own statement about what an edit was. A measurement
    // that created a history state would enable it, and this is the assertion that would catch it.
    const undo = page.getByRole('button', { name: /undo/i }).first();
    await expect(undo).toBeDisabled();
  });

  test.describe('taking hold of a standing line (PEWORK-1032)', () => {
    const READOUTS = ['x', 'y', 'w', 'h', 'a', 'd1', 'd2'] as const;
    const snapshot = async (page: Page) => {
      const values: Record<string, string> = {};
      for (const id of READOUTS) values[id] = (await readout(page, `ruler-${id}`).textContent()) ?? '';
      return values;
    };

    /** Selects the Ruler and drags a straight vertical line, returning the screen points of its two ends. */
    const drawVerticalLine = async (page: Page) => {
      await clickToolButton(page, 'eyedropper');
      await openToolFlyout(page, 'eyedropper');
      await selectFromFlyout(page, { toolName: 'ruler', label: 'Ruler Tool' });
      await expectRulerActive(page);
      const box = (await page.getByTestId('workspace-canvas').boundingBox())!;
      const from = { x: box.x + box.width * 0.3, y: box.y + box.height * 0.3 };
      const to = { x: box.x + box.width * 0.3, y: box.y + box.height * 0.6 };
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
      await expect(readout(page, 'ruler-d1')).not.toHaveText('');
      return { from, to };
    };

    test('a press on an end pulls that end and leaves the other where it was', async ({ page }) => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
      const { to } = await drawVerticalLine(page);
      const before = await snapshot(page);
      expect(before.w).toBe('0 px');

      await page.mouse.move(to.x, to.y);
      await page.mouse.down();
      await page.mouse.move(to.x + 90, to.y, { steps: 6 });
      await page.mouse.up();

      // The pulled end moved sideways only. A fresh line begun at that end would have a different start,
      // so an unchanged X, Y and H are what separate pulling an end from drawing a new measurement.
      await expect(readout(page, 'ruler-w')).not.toHaveText('0 px');
      await expect(readout(page, 'ruler-x')).toHaveText(before.x);
      await expect(readout(page, 'ruler-y')).toHaveText(before.y);
      await expect(readout(page, 'ruler-h')).toHaveText(before.h);
      await expect(page.getByRole('button', { name: /undo/i }).first(), 'no history state').toBeDisabled();
    });

    test('a press on the body carries the whole line, keeping its length and angle', async ({ page }) => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
      const { from, to } = await drawVerticalLine(page);
      const before = await snapshot(page);
      const middle = { x: from.x, y: (from.y + to.y) / 2 };

      await page.mouse.move(middle.x, middle.y);
      await page.mouse.down();
      await page.mouse.move(middle.x + 60, middle.y, { steps: 6 });
      await page.mouse.up();

      // Carried rather than redrawn: the line is the same length and still vertical, but it starts elsewhere.
      await expect(readout(page, 'ruler-x')).not.toHaveText(before.x);
      await expect(readout(page, 'ruler-y')).toHaveText(before.y);
      await expect(readout(page, 'ruler-d1')).toHaveText(before.d1);
      await expect(readout(page, 'ruler-w')).toHaveText('0 px');
      await expect(readout(page, 'ruler-a')).toHaveText(before.a);
      await expect(page.getByRole('button', { name: /undo/i }).first(), 'no history state').toBeDisabled();
    });

    test('only the captured pointer can cancel a Ruler drag', async ({ page }) => {
      const { to } = await drawVerticalLine(page);

      // Dispatch from the real captured target so both the native container listener
      // and the React handler see the event.
      const interruptOnMove = (cancelOwner: boolean) =>
        page.evaluate((owner) => {
          document.addEventListener(
            'pointermove',
            (event) => {
              const target = event.target as Element;
              if (owner) {
                target.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: event.pointerId }));
              } else {
                const foreign = { bubbles: true, pointerId: event.pointerId + 1 };
                target.dispatchEvent(new PointerEvent('lostpointercapture', foreign));
                target.dispatchEvent(new PointerEvent('pointercancel', foreign));
              }
            },
            { capture: true, once: true }
          );
        }, cancelOwner);

      await page.mouse.move(to.x, to.y);
      await page.mouse.down();
      await page.mouse.move(to.x + 45, to.y);
      const during = await snapshot(page);
      expect(during.w).not.toBe('0 px');
      await interruptOnMove(false);
      await page.mouse.move(to.x + 90, to.y);
      const extended = await snapshot(page);
      expect(extended.w).not.toBe(during.w);
      expect(extended.x).toBe(during.x);
      await page.mouse.up();
      expect(await snapshot(page)).toEqual(extended);

      await page.mouse.down();
      await page.mouse.move(to.x + 135, to.y);
      await expect(readout(page, 'ruler-w')).not.toHaveText(extended.w);
      await interruptOnMove(true);
      await page.mouse.move(to.x + 155, to.y);
      await expect.poll(() => snapshot(page)).toEqual(extended);
      await page.mouse.up();
      expect(await snapshot(page)).toEqual(extended);
    });

    test('browser capture loss settles the last point and frees the pointer for another drag', async ({ page }) => {
      const { to } = await drawVerticalLine(page);
      await page.evaluate(() => {
        type CaptureProof = { pointerId: number; isTrusted: boolean; buttons: number };
        type CaptureWindow = typeof window & {
          __rulerCaptureProof?: CaptureProof | null;
          __rulerCaptureTarget?: Element | null;
          __rulerCapturePointerId?: number | null;
        };
        const proofWindow = window as CaptureWindow;
        proofWindow.__rulerCaptureProof = null;
        proofWindow.__rulerCaptureTarget = null;
        proofWindow.__rulerCapturePointerId = null;
        document.addEventListener(
          'pointerdown',
          (event) => {
            if (!(event.target instanceof Element)) return;
            proofWindow.__rulerCaptureTarget = event.target;
            proofWindow.__rulerCapturePointerId = event.pointerId;
          },
          { capture: true, once: true }
        );
      });

      await page.mouse.move(to.x, to.y);
      await page.mouse.down();
      await page.mouse.move(to.x + 45, to.y);
      const lastPreview = await snapshot(page);
      expect(lastPreview.w).not.toBe('0 px');

      const capture = await page.evaluate(() => {
        type CaptureWindow = typeof window & {
          __rulerCaptureProof?: { pointerId: number; isTrusted: boolean; buttons: number } | null;
          __rulerCaptureTarget?: Element | null;
          __rulerCapturePointerId?: number | null;
        };
        const proofWindow = window as CaptureWindow;
        const target = proofWindow.__rulerCaptureTarget;
        const pointerId = proofWindow.__rulerCapturePointerId;
        if (!target || pointerId === null || pointerId === undefined) {
          return { captured: false, targetTag: target?.tagName ?? null, pointerId: pointerId ?? null };
        }
        const captured = target.hasPointerCapture(pointerId);
        if (!captured) return { captured, targetTag: target.tagName, pointerId };
        target.addEventListener(
          'lostpointercapture',
          (lost) => {
            const pointerEvent = lost as PointerEvent;
            proofWindow.__rulerCaptureProof = {
              pointerId: pointerEvent.pointerId,
              isTrusted: pointerEvent.isTrusted,
              buttons: pointerEvent.buttons,
            };
          },
          { once: true }
        );
        target.releasePointerCapture(pointerId);
        return { captured, targetTag: target.tagName, pointerId };
      });
      expect(capture.captured, JSON.stringify(capture)).toBe(true);

      const elsewhere = await page.getByTestId('header-file-menu-button').boundingBox();
      expect(elsewhere, 'a visible target outside the tool surface must receive the release').not.toBeNull();
      // Releasing capture queues lostpointercapture for the next pointer event; moving away
      // verifies the browser delivers it while the primary button is still held.
      await page.mouse.move(elsewhere!.x + elsewhere!.width / 2, elsewhere!.y + elsewhere!.height / 2);

      await expect
        .poll(() =>
          page.evaluate(() => {
            const proofWindow = window as typeof window & {
              __rulerCaptureProof?: { pointerId: number; isTrusted: boolean; buttons: number } | null;
            };
            return proofWindow.__rulerCaptureProof ?? null;
          })
        )
        .toMatchObject({ isTrusted: true, buttons: 1 });
      const proof = await page.evaluate(() => {
        const proofWindow = window as typeof window & {
          __rulerCaptureProof?: { pointerId: number; isTrusted: boolean; buttons: number } | null;
        };
        return proofWindow.__rulerCaptureProof ?? null;
      });
      expect(proof).not.toBeNull();
      expect(proof!.pointerId).toBe(capture.pointerId);

      await page.mouse.up();
      expect(await snapshot(page)).toEqual(lastPreview);
      await expect(page.getByRole('button', { name: /undo/i }).first(), 'the ruler stays nonprinting').toBeDisabled();

      const workspace = await page.getByTestId('workspace-canvas').boundingBox();
      expect(workspace).not.toBeNull();
      const nextStart = { x: workspace!.x + workspace!.width * 0.7, y: workspace!.y + workspace!.height * 0.35 };
      await page.mouse.move(nextStart.x, nextStart.y);
      await page.mouse.down();
      await page.mouse.move(nextStart.x + 45, nextStart.y + 25, { steps: 4 });
      await page.mouse.up();
      await expect.poll(() => snapshot(page)).not.toEqual(lastPreview);
    });

    test('Escape during a drag puts the previous line back', async ({ page }) => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
      const { to } = await drawVerticalLine(page);
      const before = await snapshot(page);

      await page.mouse.move(to.x, to.y);
      await page.mouse.down();
      await page.mouse.move(to.x + 90, to.y, { steps: 6 });
      // Mid-gesture the pulled end is live, so the bar shows the line the pointer is holding.
      await expect(readout(page, 'ruler-w')).not.toHaveText('0 px');

      await page.keyboard.press('Escape');
      await expect.poll(() => snapshot(page), 'the standing line is back as soon as Escape lands').toEqual(before);

      // Releasing afterwards must not publish anything: the gesture is over.
      await page.mouse.up();
      expect(await snapshot(page)).toEqual(before);
    });
  });

  test('Shift+I cycles the I tile between the Eyedropper, Color Sampler, and the Ruler', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.keyboard.press('i');
    await expect(page.getByRole('combobox', { name: 'Sample Size' }), 'a bare I selects the tile anchor').toBeVisible();

    await page.keyboard.press('Shift+I');
    await expect(
      page.getByRole('combobox', { name: 'Sample Size' }),
      'Shift+I from Eyedropper reaches Color Sampler'
    ).toBeVisible();

    await page.keyboard.press('Shift+I');
    await expectRulerActive(page);

    await page.keyboard.press('Shift+I');
    await expect(page.getByRole('combobox', { name: 'Sample Size' }), 'the cycle wraps').toBeVisible();
  });

  // Unfinished tools are hidden in the default build. Retain this scenario for hardening.
  experimentalToolTest('dims every unimplemented tool in the rail flyouts, and no working one', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    // The graying is a visual claim, so this reads the COMPUTED FILTER rather than the class name:
    // a class that stopped applying would still satisfy a class-name assertion. The Pen tile is not
    // on the rail at this viewport — the rail folds a suffix of whole rows into its three-dots tile
    // — so it is reached the way a user reaches it, from that tile.
    const filterOfTile = (toolName: string) =>
      page.getByTestId(`tool-button-${toolName}`).evaluate((node) => window.getComputedStyle(node).filter);
    const filterOfRow = (toolName: string) =>
      page
        .getByTestId(new RegExp(`^tool-flyout-item-${toolName}-`))
        .first()
        .evaluate((node) => window.getComputedStyle(node).filter);

    await expect(await filterOfTile('eyedropper'), 'a working tile carries no filter').toBe('none');

    await clickToolButton(page, 'pen');
    await openToolFlyout(page, 'pen');

    await expect(await filterOfRow('pen'), 'an unimplemented row is dimmed').toContain('grayscale');
    await expect(await filterOfRow('freeform-pen'), 'an unimplemented row is dimmed').toContain('grayscale');
    await expect(await filterOfRow('convert-point'), 'an unimplemented row is dimmed').toContain('grayscale');
  });

  experimentalToolTest(
    'dims the Custom Shape row while leaving the working rows of its flyout alone',
    async ({ page }) => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

      // The shape flyout's rows are all `name: 'shape'` with a `figure`, so the id half carries the
      // figure's label slug rather than a distinct tool name — the Custom Shape row is the only one
      // in that flyout with a name of its own.
      const filterOfId = (testId: string) =>
        page.getByTestId(testId).evaluate((node) => window.getComputedStyle(node).filter);

      await clickToolButton(page, 'shape');
      await openToolFlyout(page, 'shape');

      await expect(
        await filterOfId('tool-flyout-item-custom-shape-custom-shape-tool'),
        'Custom Shape is unimplemented'
      ).toContain('grayscale');
      await expect(await filterOfId('tool-flyout-item-shape-line-tool'), 'the Line tool works').toBe('none');
    }
  );
});
