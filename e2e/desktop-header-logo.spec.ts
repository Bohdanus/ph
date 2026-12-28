import type { Page } from '@playwright/test';
import { expect, test, type TestInfo } from './fixtures/extended-test';

const logoByName = (page: Page) => page.getByRole('img', { name: 'Lightshopy logo' });

async function expectLoadedLogo(page: Page) {
  const logo = logoByName(page);
  await expect(logo).toBeVisible();
  await expect
    .poll(() =>
      logo.evaluate((node) => {
        const image = node as HTMLImageElement;
        return {
          complete: image.complete,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight,
          objectFit: getComputedStyle(image).objectFit,
          sameOrigin: new URL(image.currentSrc || image.src, window.location.href).origin === window.location.origin,
        };
      })
    )
    .toEqual({ complete: true, naturalWidth: 825, naturalHeight: 188, objectFit: 'contain', sameOrigin: true });
  const bounds = await logo.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds?.width).toBe(64);
  expect(bounds?.height).toBe(32);
  return logo;
}

async function attachHeaderScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

test('keeps the bundled logo readable across themes, desktop widths, and offline use', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 800, height: 720 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const logo = await expectLoadedLogo(page);
  const narrowMenu = await page.getByTestId('header-file-menu-button').boundingBox();
  expect(narrowMenu).not.toBeNull();
  await attachHeaderScreenshot(page, testInfo, 'logo-narrow-initial-theme');

  const initialTheme = await page
    .locator('html')
    .evaluate((element) => (element.classList.contains('dark') ? 'dark' : 'light'));
  await page.getByTestId('theme-toggle-button').click();
  await expect
    .poll(() => page.locator('html').evaluate((element) => (element.classList.contains('dark') ? 'dark' : 'light')))
    .not.toBe(initialTheme);
  await expectLoadedLogo(page);
  const toggledMenu = await page.getByTestId('header-file-menu-button').boundingBox();
  expect(toggledMenu?.x).toBe(narrowMenu?.x);

  await page.setViewportSize({ width: 1440, height: 900 });
  await expectLoadedLogo(page);
  const wideMenu = await page.getByTestId('header-file-menu-button').boundingBox();
  expect(wideMenu?.x).toBe(narrowMenu?.x);
  await attachHeaderScreenshot(page, testInfo, 'logo-wide-toggled-theme');

  await page.context().setOffline(true);
  await expectLoadedLogo(page);
  expect(await logo.getAttribute('src')).not.toContain('lightshopy.com');
});
