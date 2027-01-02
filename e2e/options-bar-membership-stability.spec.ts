import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

// PEWORK-1916/1960: after Magic Wand -> Quick Selection on the narrowest mouse window the options bar alternated
// between two layouts on every few frames, so Tolerance came and went and More flickered. Nothing else holds the
// bar still long enough to notice: this samples every frame for over a second.

const SAMPLE_MS = 1200;

type Layout = { more: boolean; moved: string; edges: string };

/** The distinct layouts the bar shows over `SAMPLE_MS`, and how many frames were looked at. */
const sampleLayouts = (page: Page) =>
  page.evaluate(
    (duration) =>
      new Promise<{ frames: number; layouts: Layout[] }>((resolve) => {
        const seen = new Map<string, Layout>();
        let frames = 0;
        const start = performance.now();
        const tick = () => {
          const row = document.querySelector<HTMLElement>('[data-bar-row]');
          const children = row ? Array.from(row.children) : [];
          const layout = {
            more: !!document.querySelector('button[aria-label="More options"]'),
            moved: children.map((child) => (child.hasAttribute('data-bar-overflow') ? '1' : '0')).join(''),
            edges: children.map((child) => Math.round(child.getBoundingClientRect().left)).join(','),
          };
          seen.set(JSON.stringify(layout), layout);
          frames += 1;
          if (performance.now() - start < duration) requestAnimationFrame(tick);
          else resolve({ frames, layouts: Array.from(seen.values()) });
        };
        requestAnimationFrame(tick);
      }),
    SAMPLE_MS
  );

async function expectOneLayout(page: Page, when: string): Promise<Layout> {
  const { frames, layouts } = await sampleLayouts(page);
  expect(frames, `enough frames sampled ${when}`).toBeGreaterThan(10);
  expect(layouts, `one layout ${when}`).toHaveLength(1);
  return layouts[0];
}

async function selectQuickSelectionAfterMagicWand(page: Page): Promise<void> {
  await openToolFlyout(page, 'quick-selection');
  await selectFromFlyout(page, { toolName: 'magic-wand', label: 'Magic Wand Tool' });
  await openToolFlyout(page, 'magic-wand');
  await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
  await expect(page.locator('#quick-selection-tolerance')).toBeAttached();
}

const moreButton = (page: Page) => page.getByRole('button', { name: 'More options', exact: true });

async function atWidth(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      })
  );
}

/** The widest viewport at which this bar moves something into More: where a layout could feed back on itself. */
async function widestWidthWithMore(page: Page): Promise<number> {
  // Below about 768px the app swaps this bar for the touch layout.
  let narrow = 800;
  let wide = 1024;
  await atWidth(page, wide);
  await expect(moreButton(page), 'the widest width tried needs no More').toHaveCount(0);
  await atWidth(page, narrow);
  await expect(moreButton(page), 'the narrowest width tried needs More').toHaveCount(1);
  while (wide - narrow > 1) {
    const middle = Math.floor((wide + narrow) / 2);
    await atWidth(page, middle);
    if ((await moreButton(page).count()) > 0) narrow = middle;
    else wide = middle;
  }
  return narrow;
}

async function expectToleranceReachable(page: Page): Promise<void> {
  const tolerance = page.locator('#quick-selection-tolerance');
  if (!(await tolerance.isVisible())) await moreButton(page).click();
  await expect(tolerance).toBeInViewport({ ratio: 1 });
}

for (const theme of ['dark', 'light'] as const) {
  test(`${theme}: the Quick Selection bar holds one layout and keeps Tolerance reachable`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    if (theme === 'dark') {
      await useAppDefaultTheme(page);
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await selectQuickSelectionAfterMagicWand(page);

    const settled = await expectOneLayout(page, 'at 1024px after switching from Magic Wand');
    await page.locator('[data-bar-row] [data-bar-help]').first().hover();
    expect(await expectOneLayout(page, 'with the pointer on the hint')).toEqual(settled);
    await expectToleranceReachable(page);

    await page.keyboard.press('Escape');
    const edge = await widestWidthWithMore(page);
    for (const width of [edge + 1, edge, edge - 1]) {
      await atWidth(page, width);
      const layout = await expectOneLayout(page, `at ${width}px`);
      expect(layout.more, `More at ${width}px`).toBe(width <= edge);
    }
    await expectToleranceReachable(page);
    await expectOneLayout(page, 'with More open');
  });
}

// Control: the flicker does not reproduce on every platform, so show that the sampler does see an alternating bar.
test('the layout sampler sees a bar that alternates between two layouts', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await selectQuickSelectionAfterMagicWand(page);
  await page.evaluate(() => {
    const flip = () => {
      document.querySelector('[data-bar-row] > :first-child')?.toggleAttribute('data-bar-overflow');
      requestAnimationFrame(flip);
    };
    requestAnimationFrame(flip);
  });

  const { layouts } = await sampleLayouts(page);
  expect(layouts.length).toBeGreaterThan(1);
});
