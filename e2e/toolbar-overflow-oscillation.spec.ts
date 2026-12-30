import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

const BAR = '[data-chrome="options"]';
const MEMBERSHIP_WINDOW_MS = 1_100;
const AXE_RULES = [
  'color-contrast',
  'label',
  'button-name',
  'select-name',
  'aria-allowed-attr',
  'aria-valid-attr-value',
];

async function openBlankDocument(page: Page, theme: 'light' | 'dark', width = 1024): Promise<void> {
  await page.setViewportSize({ width, height: 1400 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (theme === 'dark') {
    await useAppDefaultTheme(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  }
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
}

async function chooseQuickSelection(page: Page): Promise<void> {
  await openToolFlyout(page, 'magic-wand');
  await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
  await expect(page.locator('#quick-selection-tolerance')).toHaveCount(1);
}

async function assertStableMembership(
  page: Page,
  label: string
): Promise<{ more: boolean; moved: number; indices: number[]; changes: number }> {
  const result = await page.evaluate(
    async ({ selector, windowMs }) => {
      await document.fonts.ready;
      const read = () => {
        const bar = document.querySelector<HTMLElement>(selector);
        if (!bar) throw new Error('options bar is missing');
        const row = bar.querySelector<HTMLElement>('[data-bar-row]');
        const more = bar.querySelector<HTMLButtonElement>('button[aria-label="More options"]');
        return {
          more: !!more && more.getClientRects().length > 0,
          moved: row?.querySelectorAll('[data-bar-overflow]').length ?? 0,
          indices: row
            ? Array.from(row.children)
                .map((child, index) => (child.hasAttribute('data-bar-overflow') ? index : -1))
                .filter((index) => index >= 0)
            : [],
        };
      };
      const initial = read();
      const end = performance.now() + windowMs;
      let previous = JSON.stringify(initial);
      let changes = 0;
      while (performance.now() < end) {
        await new Promise(requestAnimationFrame);
        const next = read();
        const serialized = JSON.stringify(next);
        if (serialized !== previous) changes += 1;
        previous = serialized;
      }
      return { ...read(), changes };
    },
    { selector: BAR, windowMs: MEMBERSHIP_WINDOW_MS }
  );

  expect(result.changes, `${label}: More membership changed during the 1.1s observation window`).toBe(0);
  expect(result.more, `${label}: More must be present exactly when a control moved`).toBe(result.moved > 0);
  return result;
}

async function dispatchResize(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
}

async function setToolbarWidth(page: Page, width: number): Promise<void> {
  await page.locator(BAR).evaluate((element, nextWidth) => {
    const toolbar = element as HTMLElement;
    toolbar.style.width = String(nextWidth) + 'px';
    toolbar.style.maxWidth = String(nextWidth) + 'px';
    toolbar.style.minWidth = '0';
  }, width);
  await dispatchResize(page);
}

async function auditAndExerciseControls(page: Page): Promise<void> {
  const bar = page.locator(BAR);
  const more = bar.getByRole('button', { name: 'More options', exact: true });
  const tolerance = page.locator('#quick-selection-tolerance');
  await expect(tolerance).toHaveCount(1);

  if (await more.isVisible()) {
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
  }
  await expect(tolerance).toBeVisible();
  const axe = await new AxeBuilder({ page }).include(BAR).withRules(AXE_RULES).analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);

  const toleranceBefore = Number(await tolerance.inputValue());
  const toleranceMax = Number(await tolerance.getAttribute('max'));
  await tolerance.focus();
  await tolerance.press(toleranceBefore < toleranceMax ? 'ArrowRight' : 'ArrowLeft');
  await expect.poll(async () => Number(await tolerance.inputValue())).not.toBe(toleranceBefore);

  const size = page.locator('#quick-selection-size');
  const sizeMin = Number(await size.getAttribute('min'));
  await size.focus();
  await size.press('Home');
  await expect.poll(async () => Number(await size.inputValue())).toBe(sizeMin);
  const bounds = await size.boundingBox();
  expect(bounds, 'the Size slider must remain available for pointer drag').not.toBeNull();
  const box = bounds!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Number(await size.inputValue())).toBeGreaterThan(sizeMin);

  const state = await assertStableMembership(page, 'after keyboard adjustment and slider drag');
  if (await more.isVisible()) {
    if ((await more.getAttribute('aria-expanded')) === 'true') await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await assertStableMembership(page, 'after closing More');
  } else {
    expect(state.more).toBe(false);
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`Quick Selection More membership stays stable at 1024px (${theme})`, async ({ page }) => {
    await openBlankDocument(page, theme);
    await chooseQuickSelection(page);
    await assertStableMembership(page, `${theme}, fresh Quick Selection`);
    await auditAndExerciseControls(page);

    await openToolFlyout(page, 'quick-selection');
    await selectFromFlyout(page, { toolName: 'magic-wand', label: 'Magic Wand Tool' });
    await expect(page.locator('#magic-wand-tolerance')).toBeVisible();
    await chooseQuickSelection(page);
    await assertStableMembership(page, `${theme}, Magic Wand to Quick Selection`);
    await auditAndExerciseControls(page);

    await page.setViewportSize({ width: 1280, height: 1400 });
    await assertStableMembership(page, theme + ', resize wider');
    await page.setViewportSize({ width: 1024, height: 1400 });
    await assertStableMembership(page, theme + ', resize narrower');

    await setToolbarWidth(page, 700);
    const narrow = await assertStableMembership(page, theme + ', forced narrow desktop allocation');
    expect(narrow.more, theme + ': the genuinely narrow desktop bar must show More').toBe(true);
    expect(narrow.moved, theme + ': the genuinely narrow desktop bar must move controls').toBeGreaterThan(0);
    const more = page.locator(BAR + ' button[aria-label="More options"]');
    const movedRange = page.locator(BAR + ' [data-bar-overflow] input[type="range"]').first();
    await expect(movedRange).toHaveCount(1);
    await expect(movedRange).toBeHidden();

    const help = page.locator(BAR + ' [data-bar-help]').first();
    await expect(help).toBeVisible();
    await help.hover();
    await dispatchResize(page);
    const hovered = await assertStableMembership(page, theme + ', help hover at narrow width');
    expect({ more: hovered.more, moved: hovered.moved, indices: hovered.indices }).toEqual({
      more: narrow.more,
      moved: narrow.moved,
      indices: narrow.indices,
    });

    await page.mouse.move(1, 1399);
    await dispatchResize(page);
    const unhovered = await assertStableMembership(page, theme + ', help unhover at narrow width');
    expect({ more: unhovered.more, moved: unhovered.moved, indices: unhovered.indices }).toEqual({
      more: narrow.more,
      moved: narrow.moved,
      indices: narrow.indices,
    });

    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(movedRange).toBeVisible();
    await movedRange.focus();
    await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(more).toBeFocused();

    await setToolbarWidth(page, 1200);
    const wide = await assertStableMembership(page, theme + ', forced wide desktop allocation');
    expect(wide.more).toBe(false);
    expect(wide.moved).toBe(0);
    await expect(more).toHaveCount(0);
    await expect(page.locator('#quick-selection-size')).toBeFocused();

    const toleranceAgain = page.locator('#quick-selection-tolerance');
    await toleranceAgain.focus();
    await setToolbarWidth(page, 700);
    const returned = await assertStableMembership(page, theme + ', narrow allocation returns');
    expect(returned.more).toBe(true);
    const toleranceMoved = await toleranceAgain.evaluate((element) => Boolean(element.closest('[data-bar-overflow]')));
    expect(toleranceMoved, theme + ': the re-hidden focused control should move into More').toBe(true);
    await expect(more).toBeFocused();
    await more.click();
    await expect(toleranceAgain).toBeVisible();
  });
}
