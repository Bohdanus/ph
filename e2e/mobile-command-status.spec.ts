import { expect, type Page, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-1347: a refused command says why on a phone too. Invert has no panel, so its reason goes to the footer, which
 * below 768px shows only that reason, under the header and clear of the tool sheet and the bar.
 */
test.use({ viewport: { width: 390, height: 844 } });

const status = (page: Page) => page.getByTestId('footer-command-status');
const footer = (page: Page) => page.locator('footer[data-chrome="footer"]');

async function box(page: Page, testId: string) {
  const found = await page.getByTestId(testId).boundingBox();
  if (!found) throw new Error(`${testId} has no box`);
  return found;
}

test.describe('Command status on a narrow screen', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('mobile-header')).toBeVisible();
  });

  test('a refused Invert is readable, moves nothing, and leaves with the state it was about', async ({ page }) => {
    await expect(footer(page), 'no footer on a phone while there is nothing to say').toBeHidden();

    await page.getByTestId('mobile-layers-toggle-button').click();
    const drawer = page.getByTestId('mobile-layers-drawer');
    // The first layer is the bedrock and cannot be locked, so the lock goes on a second one.
    await page.getByTestId('mobile-add-layer-button').click();
    await drawer.getByRole('button', { name: 'Lock Blank 2' }).click();
    await drawer.getByRole('button', { name: 'Close layers drawer' }).click();
    await expect(drawer).toBeHidden();

    const canvasBefore = await getWorkspaceCanvas(page).boundingBox();
    await page.keyboard.press('Control+i');

    await expect(status(page)).toBeVisible();
    await expect(status(page)).toHaveAttribute('data-code', 'locked');
    await expect(page.getByRole('status').filter({ hasText: 'locked layer' }), 'one announcer').toHaveCount(1);
    await expect(footer(page).getByText(/Dimensions:/)).toBeHidden();
    await expect(footer(page).getByText(/Photo App/)).toBeHidden();
    await expect(page.getByTestId('dev-status-strip')).toBeHidden();

    const notice = await box(page, 'footer-command-status');
    const header = await box(page, 'mobile-header');
    expect(notice.x).toBeGreaterThanOrEqual(0);
    expect(notice.x + notice.width, 'inside the screen').toBeLessThanOrEqual(390);
    expect(notice.y, 'under the header').toBeGreaterThanOrEqual(header.y + header.height);
    const clipped = await status(page).evaluate((element) => element.scrollWidth > element.clientWidth);
    expect(clipped, 'the whole sentence is shown').toBe(false);
    expect(await getWorkspaceCanvas(page).boundingBox(), 'the document does not move').toEqual(canvasBefore);

    // The tool sheet grows upwards when opened; the reason has to stay readable above it.
    const sheet = page.getByTestId('mobile-tool-sheet');
    await sheet.getByRole('button', { expanded: false }).first().click();
    await expect(sheet.getByRole('button', { expanded: true }).first()).toBeVisible();
    await expect
      .poll(async () => (await box(page, 'mobile-tool-sheet')).y)
      .toBeGreaterThanOrEqual(notice.y + notice.height);
    await expect(status(page)).toBeVisible();
    await sheet.getByRole('button', { expanded: true }).first().click();

    await page.getByTestId('mobile-layers-toggle-button').click();
    await page.getByTestId('mobile-add-layer-button').click();
    await expect(status(page)).toHaveCount(0);
    await expect(footer(page)).toBeHidden();
  });
});
