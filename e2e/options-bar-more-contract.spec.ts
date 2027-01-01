import { createHash } from 'node:crypto';

import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { CHROME_FOR_TESTING_VERSION } from '../scripts/chrome-for-testing.ts';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout, verifyPrimaryTool } from './helpers/toolbar-helpers';

const NARROW_VIEWPORT = { width: 1420, height: 800 };
const WIDE_VIEWPORT = { width: 1920, height: 900 };
const MORE_CONTRACT_TIMEOUT_MS = 60_000;
const CANVAS_SETTLE_TIMEOUT_MS = 10_000;
const SMOOTH_NAME = /^Smooth \d+(?:\.\d+)?px$/;

// Keep a trace even for a single-attempt local failure, where the repository default
// ('on-first-retry') would otherwise have no retry from which to retain one.
test.use({ trace: 'retain-on-failure' });

const optionsBar = (page: Page) => page.locator('[data-chrome="options"]');
const moreButton = (page: Page) => page.getByRole('button', { name: 'More options', exact: true });
const smoothSlider = (page: Page) => page.getByRole('slider', { name: SMOOTH_NAME, includeHidden: true });
const draftOverlay = (page: Page) => page.getByTestId('text-edit-overlay');
const commitButton = (page: Page) => page.getByRole('button', { name: 'Commit', exact: true });
const cancelButton = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true });
const layerRows = (page: Page) => page.getByTitle('Drag to reorder');

async function openWorkspace(page: Page, viewport: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(viewport);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page), 'the workspace document is available').toBeVisible();
}

async function selectMagneticLasso(page: Page): Promise<void> {
  await openToolFlyout(page, 'freehand-lasso');
  await selectFromFlyout(page, { toolName: 'feather-magnetic-lasso', label: 'Magnetic Lasso Tool' });
  await verifyPrimaryTool(page, 'feather-magnetic-lasso', 'Magnetic Lasso Tool');
  await expect(optionsBar(page), 'the Magnetic Lasso options bar is mounted').toBeVisible();
}

async function activeElementDescription(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return '<none>';
    const label = active.getAttribute('aria-label') || active.textContent?.trim().replace(/\s+/g, ' ') || '';
    return active.tagName.toLowerCase() + '#' + (active.id || '<no-id>') + '[' + label + ']';
  });
}

async function tabUntilFocused(
  page: Page,
  target: ReturnType<typeof moreButton>,
  key: 'Tab' | 'Shift+Tab',
  maxPresses: number,
  requireClosedOverflowToStayUntabbable = false
): Promise<void> {
  const visited: string[] = [];
  for (let press = 0; press < maxPresses; press += 1) {
    await page.keyboard.press(key);
    const description = await activeElementDescription(page);
    visited.push(description);
    if (await target.evaluate((element) => element === document.activeElement)) return;
    if (requireClosedOverflowToStayUntabbable) {
      const focusedOverflow = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[data-bar-overflow]'))
      );
      expect(focusedOverflow, 'a closed overflow control received focus at ' + description).toBe(false);
    }
  }
  throw new Error(
    'Keyboard traversal did not reach More after ' + maxPresses + ' ' + key + ' presses: ' + visited.join(' -> ')
  );
}

async function tabUntilSmoothFocused(page: Page, maxPresses: number): Promise<void> {
  const smooth = smoothSlider(page);
  const visited: string[] = [];
  for (let press = 0; press < maxPresses; press += 1) {
    await page.keyboard.press('Shift+Tab');
    visited.push(await activeElementDescription(page));
    if (await smooth.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error('Shift+Tab did not reach Smooth after ' + maxPresses + ' presses: ' + visited.join(' -> '));
}

async function measureHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const measurements = await page.evaluate(() => {
    const documentElement = document.documentElement;
    const toolbar = document.querySelector<HTMLElement>('[data-chrome="options"]');
    return {
      document: { scrollWidth: documentElement.scrollWidth, clientWidth: documentElement.clientWidth },
      toolbar: toolbar ? { scrollWidth: toolbar.scrollWidth, clientWidth: toolbar.clientWidth } : null,
    };
  });
  const findings: string[] = [];
  if (measurements.document.scrollWidth - measurements.document.clientWidth > 1) {
    findings.push(
      label +
        ': document scrollWidth ' +
        measurements.document.scrollWidth +
        'px exceeds clientWidth ' +
        measurements.document.clientWidth +
        'px'
    );
  }
  if (measurements.toolbar && measurements.toolbar.scrollWidth - measurements.toolbar.clientWidth > 1) {
    findings.push(
      label +
        ': options-bar scrollWidth ' +
        measurements.toolbar.scrollWidth +
        'px exceeds clientWidth ' +
        measurements.toolbar.clientWidth +
        'px'
    );
  }
  return findings;
}

async function expectMoreOpen(page: Page, timeout?: number): Promise<void> {
  const more = moreButton(page);
  const smooth = smoothSlider(page);
  await expect(more, 'the More disclosure reports its open state').toHaveAttribute('aria-expanded', 'true', {
    timeout,
  });
  await expect(smooth, 'the required Smooth action is visible after opening More').toBeVisible({ timeout });
}

async function workspacePixelDigest(page: Page): Promise<string> {
  const image = await getWorkspaceCanvas(page).evaluate((element) => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error('workspace-canvas is not an HTMLCanvasElement');
    return { width: element.width, height: element.height, png: element.toDataURL('image/png') };
  });
  const encoded = image.png.slice(image.png.indexOf(',') + 1);
  const digest = createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex');
  return image.width + 'x' + image.height + ':' + digest;
}

async function expectWorkspacePixels(page: Page, expected: string, message: string): Promise<void> {
  await expect.poll(() => workspacePixelDigest(page), { message, timeout: CANVAS_SETTLE_TIMEOUT_MS }).toBe(expected);
}

async function presentedCursor(page: Page): Promise<number> {
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toHaveAttribute('data-presentation-paint-source', /^(legacy|durable)$/);
  const cursor = await canvas.getAttribute('data-presentation-paint-cursor');
  if (cursor === null || !/^\d+$/.test(cursor)) throw new Error('the workspace canvas has no final paint cursor');
  return Number(cursor);
}

async function expectPresentedCursor(page: Page, cursor: number): Promise<void> {
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', String(cursor));
  await expect(canvas).toHaveAttribute('data-presentation-paint-source', /^(legacy|durable)$/);
}

async function captureOptionsFailureContext(page: Page, testInfo: TestInfo, browserVersion: string): Promise<void> {
  const pageState = await page
    .evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-chrome="options"]');
      const controls = Array.from(
        bar?.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]') ?? []
      ).map((control, order) => {
        const style = window.getComputedStyle(control);
        const rect = control.getBoundingClientRect();
        const labels =
          control instanceof HTMLInputElement
            ? Array.from(control.labels ?? [])
                .map((label) => label.textContent?.trim().replace(/\s+/g, ' ') ?? '')
                .filter(Boolean)
            : [];
        const accessibleName =
          control.getAttribute('aria-label') ||
          labels.join(' ') ||
          control.textContent?.trim().replace(/\s+/g, ' ') ||
          control.getAttribute('title') ||
          '';
        const visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        return {
          order,
          id: control.id || null,
          testId: control.getAttribute('data-testid'),
          accessibleName,
          role: control.getAttribute('role'),
          type: control.getAttribute('type'),
          value: control instanceof HTMLInputElement ? control.value : null,
          visible,
          overflow: control.closest('[data-bar-overflow]') !== null,
          focused: control === document.activeElement,
          tabIndex: control.tabIndex,
        };
      });
      return {
        window: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
        document: {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        },
        baselineLayout: document.body.getAttribute('data-pe1031-baseline-layout'),
        optionsBar: bar
          ? {
              scrollWidth: bar.scrollWidth,
              clientWidth: bar.clientWidth,
              rect: (() => {
                const rect = bar.getBoundingClientRect();
                return { left: rect.left, right: rect.right, width: rect.width };
              })(),
            }
          : null,
        moreExpanded: bar
          ?.querySelector<HTMLButtonElement>('button[aria-label="More options"]')
          ?.getAttribute('aria-expanded'),
        visibleControlIds: controls
          .filter((control) => control.visible)
          .map((control) => control.id || control.testId || control.accessibleName || 'control-' + control.order),
        controls,
      };
    })
    .catch((error: unknown) => ({ captureError: String(error) }));

  await testInfo.attach('options-bar-more-context.json', {
    body: JSON.stringify(
      {
        test: testInfo.title,
        expectedChromeForTesting: CHROME_FOR_TESTING_VERSION,
        launchedBrowserVersion: browserVersion,
        viewport: testInfo.project.use.viewport,
        pageState,
      },
      null,
      2
    ),
    contentType: 'application/json',
  });
}

test.describe('Options-bar More browser contract', () => {
  test.describe.configure({ timeout: MORE_CONTRACT_TIMEOUT_MS });

  test.beforeEach(async ({ browser }) => {
    expect(browser.version(), 'the browser contract uses the repository-pinned Chrome build').toBe(
      CHROME_FOR_TESTING_VERSION
    );
  });

  test.afterEach(async ({ browser, page }, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) {
      try {
        await captureOptionsFailureContext(page, testInfo, browser.version());
      } catch (error) {
        testInfo.annotations.push({
          type: 'options-bar-context-capture-failed',
          description: String(error),
        });
      }
    }
  });

  test('Magnetic Lasso Smooth is mouse and keyboard accessible through More and survives measured resizing', async ({
    page,
  }) => {
    await openWorkspace(page, NARROW_VIEWPORT);
    const baselineLayout = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-chrome="options"]');
      return {
        document: {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        },
        optionsBar: bar ? { scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth } : null,
      };
    });
    await page.evaluate((layout) => {
      document.body.setAttribute('data-pe1031-baseline-layout', JSON.stringify(layout));
    }, baselineLayout);
    await selectMagneticLasso(page);
    expect(
      await page.evaluate(() => window.matchMedia('(pointer: fine) and (hover: hover)').matches),
      'the narrow desktop case must exercise the mouse overflow policy'
    ).toBe(true);

    const more = moreButton(page);
    const smooth = smoothSlider(page);
    const horizontalOverflowFindings: string[] = [];
    await expect(more, 'the measured narrow options bar overflows').toHaveCount(1);
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth, 'Smooth remains a single control, not an inline/overflow duplicate').toHaveCount(1);
    await expect(smooth).toBeHidden();
    expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(true);
    const smoothRange = await smooth.evaluate((element) => {
      if (!(element instanceof HTMLInputElement)) throw new Error('Smooth slider is not a native input');
      return { min: Number(element.min), max: Number(element.max), step: Number(element.step) };
    });
    const initialSmooth = Number(await smooth.inputValue());
    expect(initialSmooth).toBeGreaterThanOrEqual(smoothRange.min);
    expect(initialSmooth).toBeLessThanOrEqual(smoothRange.max);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'narrow, More closed')));

    // Mouse opens the disclosure and changes the real native range control.
    await more.click();
    await expectMoreOpen(page);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'narrow, More open')));
    await expect(more).toBeFocused();
    await expect(smooth).toHaveValue(String(initialSmooth));
    await smooth.focus();
    await page.keyboard.press('Home');
    await expect(smooth).toHaveValue(String(smoothRange.min));
    await expect(smooth).toBeFocused();
    const smoothBox = await smooth.boundingBox();
    if (!smoothBox) throw new Error('Smooth slider has no visible mouse target');
    await page.mouse.click(smoothBox.x + smoothBox.width * 0.75, smoothBox.y + smoothBox.height / 2);
    await expect
      .poll(async () => Number(await smooth.inputValue()), { message: 'mouse input changes Smooth' })
      .toBeGreaterThan(smoothRange.min);
    const mouseValue = Number(await smooth.inputValue());
    expect(mouseValue).toBeLessThanOrEqual(smoothRange.max);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more, 'closing by mouse leaves focus on the disclosure').toBeFocused();

    // Tab from an enabled, always-visible checkbox to More; closed overflow controls must never take focus.
    const stableStart = page.getByRole('checkbox', { name: 'Preview feather', exact: true });
    await stableStart.focus();
    await expect(stableStart).toBeFocused();
    await tabUntilFocused(page, more, 'Tab', 80, true);
    await expect(more).toBeFocused();
    await more.press('Space');
    await expectMoreOpen(page);
    await expect(more, 'keyboard opening keeps focus on its disclosure button').toBeFocused();

    // Escape closes from the focused disclosure and leaves a stable keyboard return point.
    await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more, 'Escape leaves keyboard focus on More').toBeFocused();

    // Reopen and reach the hidden parameter by keyboard traversal, then exercise its native step.
    await more.press('Space');
    await expectMoreOpen(page);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'narrow after wide resize, More open')));
    await tabUntilSmoothFocused(page, 24);
    const beforeArrow = Number(await smooth.inputValue());
    expect(beforeArrow).toBeLessThan(smoothRange.max);
    const afterArrow = Math.min(smoothRange.max, beforeArrow + smoothRange.step);
    await page.keyboard.press('ArrowRight');
    await expect(smooth).toHaveValue(String(afterArrow));
    await expect(smooth).toHaveAccessibleName('Smooth ' + afterArrow + 'px');
    await expect(smooth).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more, 'Escape from Smooth restores focus to More').toBeFocused();
    await more.press('Space');
    await expectMoreOpen(page);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more).toBeFocused();

    // At 1600px More is still needed. The document and bar must nevertheless fit.
    await stableStart.focus();
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1600);
    await expect(more).toBeVisible();
    await expect(smooth).toBeHidden();
    expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(true);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, '1600px, More closed')));
    await more.click();
    await expectMoreOpen(page);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, '1600px, More open')));
    await expect(smooth).toBeVisible();
    await more.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more).toBeFocused();
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, '1600px, More closed after Escape')));

    // At 1920px the measured control widths vary by browser and fonts. Both layouts
    // must keep the same control reachable; a larger viewport must put it inline.
    await stableStart.focus();
    await page.setViewportSize(WIDE_VIEWPORT);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    });
    await expect(smooth).toHaveCount(1);
    await expect(smooth).toHaveValue(String(afterArrow));
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'wide measured options')));
    if (await more.count()) {
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(smooth).toBeHidden();
      expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(true);
      await more.click();
      await expectMoreOpen(page);
      await expect(smooth).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(smooth).toBeHidden();
    } else {
      await expect(smooth).toBeVisible();
      expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(false);
    }
    await stableStart.focus();
    await page.setViewportSize({ width: 2560, height: 1000 });
    await expect(more, 'there is no More button when all actions fit').toHaveCount(0);
    await expect(smooth).toHaveCount(1);
    await expect(smooth).toBeVisible();
    expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(false);
    await expect(smooth).toHaveValue(String(afterArrow));
    const wideBox = await smooth.boundingBox();
    if (!wideBox) throw new Error('Inline Smooth slider has no visible mouse target');
    await page.mouse.click(wideBox.x + wideBox.width * 0.9, wideBox.y + wideBox.height / 2);
    await expect
      .poll(async () => Number(await smooth.inputValue()), { message: 'inline mouse input changes Smooth' })
      .toBeGreaterThan(afterArrow);
    const wideValue = Number(await smooth.inputValue());
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'wide, inline options')));

    // Resize back only while the panel is closed and focus is on a control that stays visible.
    await stableStart.focus();
    await page.setViewportSize(NARROW_VIEWPORT);
    await expect(more).toHaveCount(1);
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toHaveCount(1);
    await expect(smooth).toBeHidden();
    await expect(smooth).toHaveValue(String(wideValue));
    expect(
      await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null),
      'Smooth returns to the overflow group after narrowing'
    ).toBe(true);
    horizontalOverflowFindings.push(...(await measureHorizontalOverflow(page, 'narrow after wide resize')));
    await stableStart.focus();
    await tabUntilFocused(page, more, 'Tab', 80, true);
    await expect(more, 'More remains reachable after resizing back').toBeFocused();
    await more.press('Space');
    await expectMoreOpen(page);
    await tabUntilSmoothFocused(page, 24);
    await expect(smooth, 'Smooth remains keyboard reachable after resizing back').toBeFocused();
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
    await expect(more, 'closing after resize returns focus to More').toBeFocused();
    await stableStart.focus();
    await tabUntilFocused(page, more, 'Tab', 80, true);
    expect(horizontalOverflowFindings, 'no horizontal scrolling in any measured state').toEqual([]);
  });

  test('a no-op More mouse activation is rejected by the opening contract (negative control)', async ({ page }) => {
    await openWorkspace(page, NARROW_VIEWPORT);
    await selectMagneticLasso(page);
    const more = moreButton(page);
    const smooth = smoothSlider(page);
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toHaveCount(1);
    await expect(smooth).toBeHidden();
    expect(await smooth.evaluate((element) => element.closest('[data-bar-overflow]') !== null)).toBe(true);

    // Model a regression only in this test page: swallowing the actual click prevents React's
    // opening handler from running. No production source or repository file is changed.
    await more.evaluate((button) => {
      document.addEventListener(
        'click',
        (event) => {
          if (!(event.target instanceof Node) || !button.contains(event.target)) return;
          document.body.setAttribute('data-pe1031-suppressed-clicks', '1');
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        { capture: true }
      );
    });
    await more.click();
    await expect(page.locator('body'), 'the negative control intercepted the real mouse click').toHaveAttribute(
      'data-pe1031-suppressed-clicks',
      '1'
    );

    let openingContractError: unknown;
    try {
      await expectMoreOpen(page, 300);
    } catch (error) {
      openingContractError = error;
    }
    expect(openingContractError, 'the opening contract must reject an activation that is swallowed').toBeInstanceOf(
      Error
    );
    expect(String(openingContractError)).toContain('the More disclosure reports its open state');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(smooth).toBeHidden();
  });

  test('Text Cancel preserves committed pixels and adds no undo or redo history step', async ({ page }) => {
    await openWorkspace(page, { width: 1280, height: 720 });
    await clickToolButton(page, 'text');
    await expect(page.locator('#text-color'), 'the Text options bar is mounted').toBeVisible();

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Text test workspace canvas has no visible coordinates');
    const historyRows = page.getByTitle('Click to go back to this state');
    const initialHistoryCount = await historyRows.count();
    const initialPaintCursor = await presentedCursor(page);
    const initialPixels = await workspacePixelDigest(page);
    const initialLayerCount = await layerRows(page).count();
    const undo = getUndoButton(page);
    const redo = getRedoButton(page);

    const firstDraft = { x1: 200, y1: 200, x2: 600, y2: 320 };
    await page.mouse.move(box.x + firstDraft.x1, box.y + firstDraft.y1);
    await page.mouse.down();
    await page.mouse.move(box.x + firstDraft.x2, box.y + firstDraft.y2, { steps: 10 });
    await page.mouse.up();
    await expect(draftOverlay(page), 'the baseline draft is visibly created').toBeVisible();
    await draftOverlay(page).focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Committed baseline');
    await expect(draftOverlay(page)).toHaveText('Committed baseline');
    await expect(commitButton(page)).toBeEnabled();
    await commitButton(page).click();
    await expect(draftOverlay(page)).toHaveCount(0);
    await expect(layerRows(page)).toHaveCount(initialLayerCount + 1);
    await expect(historyRows).toHaveCount(initialHistoryCount + 1);
    const committedPaintCursor = initialPaintCursor + 1;
    await expectPresentedCursor(page, committedPaintCursor);
    await expect
      .poll(() => workspacePixelDigest(page), {
        message: 'committing baseline text changes document pixels',
        timeout: CANVAS_SETTLE_TIMEOUT_MS,
      })
      .not.toBe(initialPixels);
    const committedPixels = await workspacePixelDigest(page);
    await expect(undo, 'the baseline commit creates an undoable history entry').toBeEnabled();

    const committedLayerCount = await layerRows(page).count();
    const undoBeforeCancel = await undo.isEnabled();
    const redoBeforeCancel = await redo.isEnabled();
    const secondDraft = { x1: 200, y1: 350, x2: 600, y2: 470 };
    await page.mouse.move(box.x + secondDraft.x1, box.y + secondDraft.y1);
    await page.mouse.down();
    await page.mouse.move(box.x + secondDraft.x2, box.y + secondDraft.y2, { steps: 10 });
    await page.mouse.up();
    await expect(draftOverlay(page), 'the second, disposable draft is visibly created').toBeVisible();
    await draftOverlay(page).focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Discarded draft');
    await expect(draftOverlay(page)).toHaveText('Discarded draft');
    await expect(cancelButton(page)).toBeEnabled();
    await cancelButton(page).click();

    await expect(draftOverlay(page), 'Cancel removes the live text editor').toHaveCount(0);
    await expect(cancelButton(page)).toHaveCount(0);
    await expect(commitButton(page)).toHaveCount(0);
    await expect(layerRows(page)).toHaveCount(committedLayerCount);
    await expect(historyRows).toHaveCount(initialHistoryCount + 1);
    await expectPresentedCursor(page, committedPaintCursor);
    await expectWorkspacePixels(page, committedPixels, 'Cancel must preserve every committed canvas pixel');
    expect(await undo.isEnabled(), 'Cancel must preserve the undo availability').toBe(undoBeforeCancel);
    expect(await redo.isEnabled(), 'Cancel must preserve the redo availability').toBe(redoBeforeCancel);

    // If Cancel inserted even a no-op history item, this first Undo would leave the baseline intact.
    await undo.click();
    await expect(historyRows).toHaveCount(initialHistoryCount + 1);
    await expectPresentedCursor(page, initialPaintCursor);
    await expectWorkspacePixels(page, initialPixels, 'the first Undo removes the committed baseline');
    await expect(layerRows(page)).toHaveCount(initialLayerCount);
    await expect(redo).toBeEnabled();

    await redo.click();
    await expect(historyRows).toHaveCount(initialHistoryCount + 1);
    await expectPresentedCursor(page, committedPaintCursor);
    await expectWorkspacePixels(page, committedPixels, 'Redo restores the committed baseline exactly');
    await expect(layerRows(page)).toHaveCount(committedLayerCount);
    await expect(undo).toBeEnabled();
  });
});

test('the reason a selection tool is unavailable stays on the bar at 1024px (PEWORK-2031)', async ({ page }) => {
  test.setTimeout(MORE_CONTRACT_TIMEOUT_MS);
  await openWorkspace(page, { width: 1024, height: 800 });
  // One row more than the largest document the colour-based selection tools accept.
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await page.getByTestId('new-image-width-input').fill('4097');
  await page.getByTestId('new-image-height-input').fill('4096');
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('footer-dimensions')).toContainText('4097 × 4096');

  await openToolFlyout(page, 'quick-selection');
  await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
  const notice = optionsBar(page).getByRole('status').filter({ hasText: 'Color-based selection is unavailable' });
  await expect(notice).toBeInViewport({ ratio: 1 });
  // The narrowest mouse window has no room for all of it, so the bar has a More button, and it must not cover the text.
  await expect(moreButton(page)).toBeVisible();
  const coveredByMore = async () => {
    const [text, more] = [await notice.boundingBox(), await moreButton(page).boundingBox()];
    return !text || !more || (text.x + text.width > more.x && more.x + more.width > text.x);
  };
  await expect.poll(coveredByMore).toBe(false);
  const [bar, box] = [await optionsBar(page).boundingBox(), await notice.boundingBox()];
  expect(box!.y).toBeGreaterThanOrEqual(bar!.y);
  expect(box!.y + box!.height).toBeLessThanOrEqual(bar!.y + bar!.height);
  await moreButton(page).click();
  await expect(notice).toBeInViewport({ ratio: 1 });
  await moreButton(page).click();
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect.poll(coveredByMore).toBe(false);
  await page.screenshot({ path: test.info().outputPath('selection-budget-notice.png') });
});
