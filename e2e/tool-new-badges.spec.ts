import { expect } from './fixtures/extended-test';
import { experimentalToolTest } from './helpers/experimental-tools';

// Unfinished tools are hidden in the default build. Retain this scenario for hardening.
experimentalToolTest('new tool badges sync across tabs and stay anchored to flyout rows', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.goto('/');
  await expect(page.getByTestId('tool-button-pen')).toBeVisible();
  await expect(page.getByTestId('tool-new-badge-pen')).toBeVisible();

  const otherTab = await context.newPage();
  await otherTab.setViewportSize({ width: 1280, height: 1400 });
  await otherTab.goto('/');
  await otherTab.getByTestId('main-preset-landscape-button').click();
  await expect(otherTab.getByTestId('tool-button-pen')).toBeVisible();
  await expect(otherTab.getByTestId('tool-new-badge-pen')).toBeVisible();

  await page.getByTestId('tool-button-pen').hover();
  await expect(page.getByTestId('tool-new-badge-pen')).toHaveCount(0);
  await expect(otherTab.getByTestId('tool-new-badge-pen')).toHaveCount(0);

  await page.getByTestId('tool-button-pen').click({ button: 'right' });
  const freeformPen = page.getByRole('menuitemradio', { name: 'Freeform Pen Tool' });
  const badge = page.getByTestId('tool-new-badge-freeform-pen');
  await expect(badge).toBeVisible();
  expect(await badge.evaluate((element) => (element as HTMLElement).offsetParent === element.closest('button'))).toBe(
    true
  );

  await freeformPen.focus();
  await expect(badge).toHaveCount(0);
  await otherTab.close();
});
