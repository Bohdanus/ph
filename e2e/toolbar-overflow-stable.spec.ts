import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { openToolFlyout, selectFromFlyout, verifyPrimaryTool } from './helpers/toolbar-helpers';

/**
 * PEWORK-1916: at 1024px the options bar moved Tolerance into More and back again, frame after frame, without any
 * user input. Membership is read on every animation frame, so a bar that alternates cannot pass by being sampled at
 * a lucky moment.
 */
const SAMPLE_MS = 1_500;

const select = async (page: Page, toolName: 'magic-wand' | 'quick-selection', label: string) => {
  await openToolFlyout(page, toolName);
  await selectFromFlyout(page, { toolName, label });
  await verifyPrimaryTool(page, toolName, label);
};

/** Every distinct arrangement seen while sampling: what is on the row, what is in More, and whether More is shown. */
const arrangements = (page: Page) =>
  page.evaluate(async (duration) => {
    const read = () => {
      const bar = document.querySelector('[data-chrome="options"]')!;
      const row = bar.querySelector('[data-bar-row]');
      const parts = Array.from(row?.children ?? []).map(
        (child, index) => `${index}:${child.hasAttribute('data-bar-overflow') ? 'more' : 'row'}`
      );
      return `${parts.join(' ')} | button=${bar.querySelector('[aria-label="More options"]') ? 'shown' : 'absent'}`;
    };
    const seen = new Set<string>();
    const end = performance.now() + duration;
    while (performance.now() < end) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      seen.add(read());
    }
    return Array.from(seen);
  }, SAMPLE_MS);

for (const colorScheme of ['light', 'dark'] as const) {
  for (const [route, viaWand] of [
    ['on its own', false],
    ['after the Magic Wand', true],
  ] as const) {
    test(`Quick Selection ${route} keeps one arrangement at 1024px (${colorScheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1024, height: 800 });
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      if (viaWand) await select(page, 'magic-wand', 'Magic Wand Tool');
      await select(page, 'quick-selection', 'Quick Selection Tool');

      expect(await arrangements(page)).toHaveLength(1);

      // Tolerance is reachable from exactly one place.
      const tolerance = page.getByRole('slider', { name: /^Tolerance/, includeHidden: true });
      await expect(tolerance).toHaveCount(1);
      const more = page.getByRole('button', { name: 'More options', exact: true });
      if (await tolerance.evaluate((element) => !!element.closest('[data-bar-overflow]'))) await more.click();
      await expect(tolerance).toBeVisible();
    });
  }
}
