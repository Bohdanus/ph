import { expect, test, type Page } from './fixtures/extended-test';

async function mountHarness(page: Page, boxSizing: 'content-box' | 'border-box') {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async (mode) => {
    const url = '/e2e/fixtures/resize-observer-harness.tsx';
    const harness = await import(/* @vite-ignore */ url);
    harness.mountResizeHarness(mode);
  }, boxSizing);
  const target = page.getByTestId('resize-observer-harness');
  await expect(target).toHaveAttribute('data-notifications', /[1-9]/);
  return target;
}

test('reports a border-only resize with fixed content dimensions', async ({ page }) => {
  const target = await mountHarness(page, 'content-box');
  await expect(target).toHaveAttribute('data-border-width', '100');
  const before = Number(await target.getAttribute('data-notifications'));
  await target.evaluate((node) => {
    node.style.borderWidth = '10px';
  });
  await expect.poll(async () => Number(await target.getAttribute('data-notifications'))).toBeGreaterThan(before);
  await expect(target).toHaveAttribute('data-border-width', '120');
  await expect(target).toHaveAttribute('data-border-height', '70');
  await expect(target).toHaveAttribute('data-client-width', '100');
  await expect(target).toHaveAttribute('data-client-height', '50');
});

test('reports a content-only resize with fixed border dimensions', async ({ page }) => {
  const target = await mountHarness(page, 'border-box');
  await expect(target).toHaveAttribute('data-border-width', '100');
  const before = Number(await target.getAttribute('data-notifications'));
  await target.evaluate((node) => {
    node.style.borderWidth = '4px';
  });
  await expect.poll(async () => Number(await target.getAttribute('data-notifications'))).toBeGreaterThan(before);
  await expect(target).toHaveAttribute('data-border-width', '100');
  await expect(target).toHaveAttribute('data-border-height', '50');
  await expect(target).toHaveAttribute('data-client-width', '92');
  await expect(target).toHaveAttribute('data-client-height', '42');
  const client = await target.evaluate((node) => ({ width: node.clientWidth, height: node.clientHeight }));
  expect(Math.min(client.width / 100, client.height / 50)).toBeCloseTo(0.84);
});
