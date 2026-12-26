import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

/**
 * The footer is one line tall whatever it says.
 *
 * The dev status strip in the footer reports the last render, so its text changes on every
 * commit. When it was allowed to wrap, a commit that added a few characters made the footer a
 * line taller, the workspace above it shorter, and the letterboxed document re-centred about
 * 10px higher, under a pointer that had not moved. That is PEWORK-204: on macOS, where the
 * text width crossed the line, a committed polygonal lasso landed 10px above its clicks. The
 * lasso was right; the document had moved.
 *
 * The strip is made long here on purpose, rather than waiting for a render whose text happens
 * to be long, so the check does not depend on a platform's font widths.
 */

/** Two animation frames: enough for a layout change and any resize observer it triggers. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      })
  );

const measure = async (page: Page) => ({
  footer: await page.locator('footer[data-chrome="footer"]').boundingBox(),
  workspace: await getWorkspaceCanvas(page).boundingBox(),
});

test.describe('Footer layout', () => {
  // 768 is the narrowest width that shows the whole footer (below md only a command's refusal
  // appears, PEWORK-1347); 1280 is the desktop size the selection specs pin.
  for (const width of [768, 1280]) {
    test(`at ${width}px a long dev status line neither wraps the footer nor resizes the workspace`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      const strip = page.getByTestId('dev-status-strip');
      await expect(strip, 'the dev server renders the status strip').toBeVisible();
      await settle(page);

      const before = await measure(page);
      expect(before.footer, 'the footer has a box').not.toBeNull();
      expect(before.workspace, 'the workspace has a box').not.toBeNull();

      const marker = 'a long diagnostic entry ';
      await strip.evaluate((element, text) => {
        element.append(` · ${text.repeat(40)}`);
      }, marker);
      await settle(page);
      // Proves the long text is still there when measured: a re-render that dropped it would
      // otherwise let this pass without testing anything.
      await expect(strip).toContainText(marker.repeat(40).trim());

      const after = await measure(page);
      expect(after.footer?.height, 'the footer stays one line tall').toBe(before.footer?.height);
      expect(after.workspace, 'the workspace keeps its box, so the document does not move').toEqual(before.workspace);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow, 'the page does not scroll sideways').toBe(0);
    });
  }
});
