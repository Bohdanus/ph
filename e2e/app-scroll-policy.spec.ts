import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

/**
 * PEWORK-950 rule R2: the app does not scroll, except the canvas workspace and lists that are long by nature
 * (layers, history, dropdown and menu lists). The page itself never scrolls and no panel, rail or bar grows a
 * scrollbar of its own.
 *
 * It reports every element that has an ACTUAL scrollbar (overflow auto or scroll AND content larger than its box)
 * at the common desktop and tablet sizes, minus the allow-list below, and fails listing all of them. An element
 * that merely declares `overflow: auto` but has nothing to scroll is not a defect; it is a safety net.
 *
 * It audits the blank-document shell. What it does not prove: panels with many layers or a long history (those
 * lists are allowed to scroll), dialogs (audited by their own specs), and touch layouts (scroll there is by design).
 */

const SIZES = [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
] as const;

/** Lists and surfaces that are long by nature. Matched against the element or any ancestor. */
const ALLOWED = [
  '[data-testid="workspace-container"]',
  '[data-testid="layers-list"]',
  '[data-testid="history-list"]',
  '[role="listbox"]',
  '[role="menu"]',
];

async function scrollingElements(page: Page, allowed: readonly string[]): Promise<string[]> {
  return page.evaluate((allow) => {
    const out: string[] = [];
    const root = document.scrollingElement as HTMLElement;
    if (root.scrollHeight > root.clientHeight + 1 || root.scrollWidth > root.clientWidth + 1) {
      out.push(
        `the page scrolls (${root.scrollWidth}x${root.scrollHeight} in ${root.clientWidth}x${root.clientHeight})`
      );
    }
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || cs.visibility === 'hidden') continue;
      const x = (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1;
      const y = (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
      if (!x && !y) continue;
      if (allow.some((selector) => el.closest(selector))) continue;
      const id = el.getAttribute('data-testid') || el.id || el.getAttribute('aria-label') || el.tagName.toLowerCase();
      out.push(
        `${id} (${(el.className || '').toString().slice(0, 60)}) scrolls ${x ? 'sideways ' : ''}${y ? 'down' : ''}: content ${el.scrollWidth}x${el.scrollHeight} in ${el.clientWidth}x${el.clientHeight}`
      );
    }
    return out;
  }, allowed);
}

for (const size of SIZES) {
  test(`nothing but the canvas and long lists scrolls at ${size.width}x${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
    expect(await scrollingElements(page, ALLOWED), 'elements with a scrollbar of their own').toEqual([]);
  });
}

test('the scan sees a scrollbar that should not be there', async ({ page }) => {
  // Without this the three tests above pass on a detector that finds nothing at all.
  await page.setViewportSize(SIZES[0]);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
  await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.setAttribute('data-testid', 'scroll-probe');
    probe.style.cssText = 'position:fixed;left:0;top:0;width:50px;height:50px;overflow:auto;z-index:99999';
    probe.innerHTML = '<div style="width:200px;height:200px"></div>';
    document.body.appendChild(probe);
  });
  const found = await scrollingElements(page, ALLOWED);
  expect(found.some((line) => line.startsWith('scroll-probe'))).toBe(true);
});
