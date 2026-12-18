import { expect, test, useAppDefaultTheme } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

test.describe('Start page', () => {
  test.use({ initialEntry: 'start-page' });

  test('shows document choices without displaying a workspace canvas', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByTestId('start-page')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Create a new image' })).toBeVisible();
    await expect(page.getByTestId('main-preset-landscape-button')).toBeVisible();
    await expect(page.getByTestId('main-preset-square-button')).toBeVisible();
    await expect(page.getByTestId('main-preset-portrait-button')).toBeVisible();
    await expect(page.getByTestId('main-blank-image-button')).toBeVisible();
    await expect(page.getByTestId('main-open-file-button')).toBeVisible();
    await expect(getWorkspaceCanvas(page)).not.toBeVisible();
  });

  for (const preset of [
    { id: 'landscape', width: 1920, height: 1080 },
    { id: 'square', width: 1080, height: 1080 },
    { id: 'portrait', width: 1080, height: 1350 },
  ]) {
    test(`creates a ${preset.id} document from its preset`, async ({ page }) => {
      await page.goto('/');
      await page.getByTestId(`main-preset-${preset.id}-button`).click();

      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await expect(page.getByTestId('start-page')).toHaveCount(0);
      await expect(page.getByTestId('footer-dimensions')).toContainText(
        `Dimensions: ${preset.width} × ${preset.height} px`
      );
    });
  }

  test('creates a custom document using the dialog default size', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('main-blank-image-button').click();

    await expect(page.getByTestId('new-image-dialog')).toBeVisible();
    await expect(page.getByTestId('new-image-width-input')).toHaveValue('800');
    await expect(page.getByTestId('new-image-height-input')).toHaveValue('600');
    await page.getByTestId('new-image-dialog-submit-button').click();

    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 800 × 600 px');
  });
});

test.describe('Start page preset layout', () => {
  test.use({ initialEntry: 'start-page' });

  for (const viewport of [
    { width: 320, height: 800 },
    { width: 390, height: 844 },
    { width: 640, height: 900 },
    { width: 1024, height: 800 },
  ]) {
    test(`keeps previews inside their cards at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await useAppDefaultTheme(page);
      await page.reload();
      await expect(page.locator('html')).toHaveClass(/dark/);
      const cards = [
        { id: 'landscape', label: 'Landscape', ratio: 1920 / 1080 },
        { id: 'square', label: 'Square', ratio: 1 },
        { id: 'portrait', label: 'Portrait', ratio: 1080 / 1350 },
      ];
      const bounds = [];
      for (const { id, label, ratio } of cards) {
        const card = page.getByTestId(`main-preset-${id}-button`);
        await expect(card.getByText(label, { exact: true })).toBeVisible();
        const geometry = await card.evaluate((element) => {
          const preview = element.querySelector('[data-testid="aspect-preview"]')!;
          const rect = element.getBoundingClientRect();
          const inner = preview.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            card: {
              left: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
              right: rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
              top: rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
              bottom: rect.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom),
            },
            preview: {
              left: inner.left,
              right: inner.right,
              top: inner.top,
              bottom: inner.bottom,
              width: inner.width,
              height: inner.height,
            },
          };
        });
        expect(geometry.preview.width).toBeGreaterThan(0);
        expect(geometry.preview.height).toBeGreaterThan(0);
        expect(Math.abs(geometry.preview.width / geometry.preview.height - ratio)).toBeLessThan(0.03);
        expect(geometry.preview.left).toBeGreaterThanOrEqual(geometry.card.left - 1);
        expect(geometry.preview.right).toBeLessThanOrEqual(geometry.card.right + 1);
        expect(geometry.preview.top).toBeGreaterThanOrEqual(geometry.card.top - 1);
        expect(geometry.preview.bottom).toBeLessThanOrEqual(geometry.card.bottom + 1);
        const boundsForCard = await card.boundingBox();
        expect(boundsForCard).not.toBeNull();
        bounds.push(boundsForCard!);
      }
      for (let i = 0; i < bounds.length; i++) {
        for (let j = i + 1; j < bounds.length; j++) {
          const a = bounds[i]!;
          const b = bounds[j]!;
          expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(
            true
          );
        }
      }
      const pageWidth = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(pageWidth.scroll).toBeLessThanOrEqual(pageWidth.client);
    });
  }
});
