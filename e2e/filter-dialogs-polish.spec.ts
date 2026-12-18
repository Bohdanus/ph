import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-950 (UI polish epic): every Filter menu dialog, in both themes, at desktop and tablet widths.
 *
 *   - text contrast and form labelling pass axe, scoped to the dialog (R4);
 *   - the dialog sits inside the viewport and nothing inside it grows a scrollbar of its own (R1, R2);
 *   - no two controls or labels in it overlap (R1).
 *
 * The menu is walked, never listed: every entry of every submenu that opens a dialog is audited, so a filter added
 * tomorrow is audited tomorrow. It runs on the blank document the app starts with.
 */

const SUBMENUS = ['blur', 'noise', 'sharpen', 'other'] as const;
const SIZES = [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
] as const;

type Theme = 'light' | 'dark';

async function start(page: Page, theme: Theme, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (theme === 'dark') {
    await useAppDefaultTheme(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  }
  await expect(getWorkspaceCanvas(page)).toBeVisible();
}

/** Runs in the page: the layout defects of one dialog. */
function measureDialog(selector: string): string[] {
  const dialog = document.querySelector<HTMLElement>(selector);
  if (!dialog) return ['no dialog'];
  const issues: string[] = [];
  const box = dialog.getBoundingClientRect();
  if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1) {
    issues.push(
      `the dialog leaves the viewport (${Math.round(box.left)},${Math.round(box.top)} to ${Math.round(box.right)},${Math.round(box.bottom)} in ${innerWidth}x${innerHeight})`
    );
  }
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && getComputedStyle(el).visibility !== 'hidden';
  };
  const describe = (el: Element) =>
    `<${el.tagName.toLowerCase()}${el.getAttribute('aria-label') ? ` "${el.getAttribute('aria-label')}"` : ''}${
      el.children.length === 0 && el.textContent ? ` "${el.textContent.trim().slice(0, 24)}"` : ''
    }>`;
  for (const el of [dialog, ...dialog.querySelectorAll<HTMLElement>('*')]) {
    const cs = getComputedStyle(el);
    const scrolls =
      ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1) ||
      ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1);
    if (scrolls && visible(el)) issues.push(`${describe(el)} scrolls inside the dialog`);
  }
  const parts = [
    ...dialog.querySelectorAll<HTMLElement>('label, button, input, select, textarea, [role="slider"]'),
  ].filter((el) => visible(el) && !el.closest('[class*="sr-only"]'));
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i]!;
      const b = parts[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2) issues.push(`${describe(a)} overlaps ${describe(b)} by ${Math.round(w)}x${Math.round(h)}px`);
    }
  }
  return issues;
}

async function auditAllDialogs(page: Page, label: string): Promise<string[]> {
  const report: string[] = [];
  let opened = 0;
  for (const submenu of SUBMENUS) {
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId(`filter-menu-${submenu}-button`).click();
    const names = (await page.getByTestId(`filter-menu-${submenu}`).getByRole('button').allTextContents()).map((n) =>
      n.trim()
    );
    await page.keyboard.press('Escape');
    for (const name of names) {
      try {
        await page.getByTestId('header-filter-menu-button').click();
        await page.getByTestId(`filter-menu-${submenu}-button`).click();
        await page.getByTestId(`filter-menu-${submenu}`).getByRole('button', { name, exact: true }).click();
        const dialog = page.getByRole('dialog').last();
        await expect(dialog).toBeVisible();
        opened += 1;
        const issues = await page.evaluate(measureDialog, '[role="dialog"]:last-of-type');
        const axe = await new AxeBuilder({ page })
          .include('[role="dialog"]')
          .withRules([
            'color-contrast',
            'label',
            'button-name',
            'select-name',
            'aria-allowed-attr',
            'aria-valid-attr-value',
          ])
          .analyze();
        for (const v of axe.violations) {
          for (const node of v.nodes.slice(0, 3))
            issues.push(`axe ${v.id}: ${node.target.join(' ')} ${node.failureSummary?.split('\n')[1]?.trim() ?? ''}`);
        }
        if (issues.length) report.push(`${label} ${name}\n    - ${issues.join('\n    - ')}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      } catch (error) {
        report.push(`${label} ${name}\n    - could not be audited: ${(error as Error).message.split('\n')[0]}`);
        await page.keyboard.press('Escape').catch(() => undefined);
      }
    }
  }
  expect(opened, 'filter dialogs audited').toBeGreaterThan(5);
  return report;
}

test.describe('every Filter menu dialog, against the UI polish rules', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const theme of ['dark', 'light'] as const) {
    for (const size of SIZES) {
      test(`${theme} ${size.width}x${size.height}`, async ({ page }) => {
        await start(page, theme, size);
        const report = await auditAllDialogs(page, `(${theme}, ${size.width}x${size.height})`);
        expect(report.join('\n'), 'no scrolling, no overlap, readable text').toBe('');
      });
    }
  }
});
