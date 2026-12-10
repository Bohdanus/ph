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
  footer: await page.locator('[data-chrome="footer"]').boundingBox(),
  workspace: await getWorkspaceCanvas(page).boundingBox(),
});

test.describe('Footer layout', () => {
  test('a long dev status line neither wraps the footer nor resizes the workspace', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const strip = page.getByTestId('dev-status-strip');
    await expect(strip, 'the dev server renders the status strip').toBeVisible();
    await settle(page);

    const before = await measure(page);
    expect(before.footer, 'the footer has a box').not.toBeNull();
    expect(before.workspace, 'the workspace has a box').not.toBeNull();

    await strip.evaluate((element) => {
      element.append(` · ${'a long diagnostic entry '.repeat(40)}`);
    });
    await settle(page);

    const after = await measure(page);
    expect(after.footer?.height, 'the footer stays one line tall').toBe(before.footer?.height);
    expect(after.workspace, 'the workspace keeps its box, so the document does not move').toEqual(before.workspace);
  });
});
