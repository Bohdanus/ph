import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import type { Page } from '@playwright/test';

/**
 * The one-time chooser that follows the landing page's Start button, and the New Document dialog it can hand over
 * to. `initialEntry: 'landing'` starts as a first-time visitor (no landing flag); every other spec starts past it.
 */
const LANDING_KEY = 'lightshopy_landing_viewed';
const SPLIT_IMAGE = 'e2e/fixtures/split-half-red-blue.png';

const chooserDialog = (page: Page) => page.getByRole('dialog', { name: 'Create a new image' });
const newDocumentDialog = (page: Page) => page.getByRole('dialog', { name: 'New Document' });
const startFirstRun = async (page: Page) => {
  await page.goto('/');
  await page.getByTestId('landing-start-button').click();
  await expect(chooserDialog(page)).toBeVisible();
};

test.describe('First-run chooser', () => {
  test.use({ initialEntry: 'landing' });

  test('shows the intro on a clean profile and opens one modal with the empty editor options on Start', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('landing-start-button')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), LANDING_KEY)).toBeNull();

    await page.getByTestId('landing-start-button').click();

    await expect(page.getByTestId('landing-start-button')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(1);
    const chooser = chooserDialog(page);
    await expect(chooser).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), LANDING_KEY)).toBe('true');

    // The same options as the empty editor under it, in the same order.
    const optionLabels = (scope: ReturnType<Page['locator']>) =>
      scope.locator('[data-testid^="main-"]').allInnerTexts();
    const modalOptions = await optionLabels(chooser);
    expect(modalOptions).toHaveLength(5);
    expect(modalOptions).toEqual(await optionLabels(page.getByTestId('start-page')));
    await expect(chooser.getByTestId('main-blank-image-button')).toBeFocused();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();
  });

  test('keeps the empty editor under the modal inert', async ({ page }) => {
    await startFirstRun(page);

    expect(
      await page.evaluate(() => document.querySelector('[data-testid="start-page"]')?.closest('[inert]') !== null)
    ).toBe(true);
    // Tab never leaves the dialog.
    for (let press = 0; press < 12; press += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);
    }
  });

  test('a double-click on Start opens one modal and chooses nothing', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('landing-start-button').dblclick();

    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(chooserDialog(page)).toBeVisible();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();
  });

  test('a preset closes the modal and leaves a usable document, and a refresh shows neither intro nor modal', async ({
    page,
  }) => {
    await startFirstRun(page);

    await chooserDialog(page).getByTestId('main-preset-square-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 1080 × 1080 px');
    await expect(page.getByTestId('start-page')).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId('landing-start-button')).toHaveCount(0);
    await expect(chooserDialog(page)).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), LANDING_KEY)).toBe('true');
  });

  test('Custom size hands over to the one New Document dialog, and Create closes everything onto a document', async ({
    page,
  }, testInfo) => {
    await startFirstRun(page);

    await chooserDialog(page).getByTestId('main-blank-image-button').click();

    const dialog = newDocumentDialog(page);
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath('first-run-new-document.png') });

    await dialog.getByTestId('new-image-preset-tile-a4').click();
    await expect(dialog.getByLabel('Width (px)')).toHaveValue('2480');
    await dialog.getByLabel('Width (px)').fill('320');
    await dialog.getByLabel('Height (px)').fill('240');
    await dialog.getByRole('button', { name: 'Create' }).click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 320 × 240 px');
    await expect(
      page.getByLabel('History and Layers panels').locator('li[title="Click to go back to this state"]')
    ).toHaveCount(1);
  });

  test('closing the New Document dialog brings the chooser back, then Escape leaves the empty editor', async ({
    page,
  }) => {
    await startFirstRun(page);
    await chooserDialog(page).getByTestId('main-blank-image-button').click();
    await newDocumentDialog(page).getByRole('button', { name: 'Close', exact: true }).click();

    await expect(newDocumentDialog(page)).toHaveCount(0);
    await expect(chooserDialog(page)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(chooserDialog(page).getByTestId('main-blank-image-button')).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('start-page')).toBeVisible();
    await expect(page.getByTestId('main-blank-image-button')).toBeFocused();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();
  });

  test('the close button and the backdrop dismiss to the empty editor, which then works', async ({ page }) => {
    await startFirstRun(page);
    await chooserDialog(page).getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();

    await page.reload();
    await expect(page.getByTestId('landing-start-button')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('start-page')).toBeVisible();

    await page.getByTestId('main-preset-portrait-button').click();
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 1080 × 1350 px');
  });

  test('clicking the backdrop dismisses without creating a document', async ({ page }) => {
    await startFirstRun(page);

    await page.mouse.click(4, 4);

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('start-page')).toBeVisible();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();
  });

  test('a cancelled picker leaves the chooser, and a real image then opens and closes it', async ({ page }) => {
    await startFirstRun(page);
    const chooser = chooserDialog(page);

    const cancelled = page.waitForEvent('filechooser');
    await chooser.getByTestId('main-open-file-button').click();
    await (await cancelled).setFiles([]);
    await expect(chooser).toBeVisible();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();

    const picked = page.waitForEvent('filechooser');
    await chooser.getByTestId('main-open-file-button').click();
    await (await picked).setFiles(SPLIT_IMAGE);

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('keeps every control reachable by scrolling on a short tablet-width window', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 420 });
    await startFirstRun(page);
    const chooser = chooserDialog(page);
    await chooser.getByTestId('main-open-file-button').scrollIntoViewIfNeeded();
    await expect(chooser.getByTestId('main-open-file-button')).toBeInViewport();

    await chooser.getByTestId('main-blank-image-button').click();
    const dialog = newDocumentDialog(page);
    await expect(dialog).toBeVisible();
    const create = dialog.getByRole('button', { name: 'Create' });
    await create.scrollIntoViewIfNeeded();
    await expect(create).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
    await create.click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });
});

test.describe('First-run chooser for a returning visitor', () => {
  test.use({ initialEntry: 'start-page' });

  test('shows neither the intro nor the modal, only the empty editor', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByTestId('start-page')).toBeVisible();
    await expect(page.getByTestId('landing-start-button')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), LANDING_KEY)).toBe('true');
  });
});

test.describe('New Document dialog from the ordinary editor', () => {
  test.use({ initialEntry: 'start-page' });

  test('light theme', async ({ page }, testInfo) => {
    await page.goto('/');
    await page.getByTestId('main-blank-image-button').click();
    await expect(newDocumentDialog(page)).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/light/);
    await page.screenshot({ path: testInfo.outputPath('editor-new-document-light.png') });
  });

  test('dark theme', async ({ page }, testInfo) => {
    await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
    await page.goto('/');
    await page.getByTestId('main-blank-image-button').click();
    await expect(newDocumentDialog(page)).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await newDocumentDialog(page).getByTestId('new-image-preset-tile-us-letter').click();
    await page.screenshot({ path: testInfo.outputPath('editor-new-document-dark.png') });
  });

  test('narrow tablet width', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/');
    await page.getByTestId('main-blank-image-button').click();
    await expect(newDocumentDialog(page)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('narrow-new-document.png') });
  });
});

test.describe('First-run chooser screenshots', () => {
  test.use({ initialEntry: 'landing' });

  for (const theme of ['light', 'dark'] as const) {
    test(`the modal over the empty editor in the ${theme} theme`, async ({ page }, testInfo) => {
      await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
      await startFirstRun(page);
      await expect(page.locator('html')).toHaveClass(new RegExp(theme));
      await page.screenshot({ path: testInfo.outputPath(`first-run-chooser-${theme}.png`) });
    });
  }

  test('the modal at a tablet width', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await startFirstRun(page);
    await page.screenshot({ path: testInfo.outputPath('first-run-chooser-narrow.png') });
  });
});
