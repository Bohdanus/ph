import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

// PEWORK-1916/1960: after Magic Wand -> Quick Selection on the narrowest mouse window the options bar alternated
// between two layouts on every few frames, so Tolerance came and went and More flickered. Nothing else holds the
// bar still long enough to notice: this samples every frame for over a second.

const SAMPLE_MS = 1200;

type Layout = {
  more: boolean;
  children: { name: string; moved: boolean; left: number }[];
  tolerance: { moved: boolean; shown: boolean } | null;
};

/** The distinct layouts the Quick Selection bar shows over `SAMPLE_MS`, and how many frames were looked at. */
const sampleLayouts = (page: Page) =>
  page.evaluate(
    (duration) =>
      new Promise<{ frames: number; layouts: Layout[] }>((resolve) => {
        const seen = new Map<string, Layout>();
        let frames = 0;
        const start = performance.now();
        const tick = () => {
          // Found through its own control: another bar's row must not stand in for this one.
          const tolerance = document.querySelector<HTMLElement>('#quick-selection-tolerance');
          const row = tolerance?.closest<HTMLElement>('[data-bar-row]');
          const layout: Layout = {
            more: !!document.querySelector('button[aria-label="More options"]'),
            children: Array.from(row?.children ?? []).map((child) => ({
              name:
                Array.from(child.querySelectorAll('input, select, button'), (control) => control.id).join() ||
                (child.textContent ?? '').trim(),
              moved: child.hasAttribute('data-bar-overflow'),
              left: Math.round(child.getBoundingClientRect().left),
            })),
            tolerance: tolerance
              ? {
                  moved: !!tolerance.closest('[data-bar-overflow]'),
                  shown: tolerance.getBoundingClientRect().width > 0,
                }
              : null,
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
  const [layout] = layouts;
  expect(layout.children.map((child) => child.name).join(), `the bar's controls are there ${when}`).toContain(
    'quick-selection-tolerance'
  );
  return layout;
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
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    if (theme === 'dark') {
      await useAppDefaultTheme(page);
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await selectQuickSelectionAfterMagicWand(page);

    const settled = await expectOneLayout(page, 'at 1024px after switching from Magic Wand');
    expect(settled.tolerance, 'Tolerance is on the bar at 1024px').toEqual({ moved: false, shown: true });
    await page.locator('[data-bar-row] [data-bar-help]').first().hover();
    expect(await expectOneLayout(page, 'with the pointer on the hint')).toEqual(settled);
    await expectToleranceReachable(page);

    await page.keyboard.press('Escape');
    const edge = await widestWidthWithMore(page);
    for (const width of [edge + 1, edge, edge - 1]) {
      await atWidth(page, width);
      const layout = await expectOneLayout(page, `at ${width}px`);
      expect(layout.more, `More at ${width}px`).toBe(width <= edge);
      // Sliders leave first, the last one first: that is Tolerance.
      expect(layout.tolerance, `Tolerance at ${width}px`).toEqual({ moved: width <= edge, shown: width > edge });
    }
    await expectToleranceReachable(page);
    const open = await expectOneLayout(page, 'with More open');
    expect(open.tolerance, 'Tolerance in the open More panel').toEqual({ moved: true, shown: true });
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
      document
        .querySelector('#quick-selection-tolerance')
        ?.closest('[data-bar-row]')
        ?.firstElementChild?.toggleAttribute('data-bar-overflow');
      requestAnimationFrame(flip);
    };
    requestAnimationFrame(flip);
  });

  const { layouts } = await sampleLayouts(page);
  expect(layouts.length).toBeGreaterThan(1);
});
