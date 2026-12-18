import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-950: the app shell with CONTENT in it — the left rail, the Layers and History panels with several layer rows,
 * the header and the status strip — in both themes at desktop and tablet widths. The blank-document shell is
 * already scanned by accessibility.spec.ts; this covers what only appears once a document has several layers:
 *
 *   - text contrast and labelling pass axe over the whole page (R4);
 *   - no two controls or labels overlap anywhere in the shell (R1).
 *
 * It does not cover dialogs (their own specs), the options bars (options-bar-polish.spec.ts) or touch layouts.
 */

const SIZES = [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
] as const;

async function populated(page: Page, theme: 'light' | 'dark', size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (theme === 'dark') {
    await useAppDefaultTheme(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  }
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const add = page.getByTestId('layers-new-layer-button');
  for (let i = 0; i < 3; i++) await add.click();
  await expect(page.getByTestId('layer-row')).toHaveCount(4);
}

/** Runs in the page. */
function overlaps(): string[] {
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const describe = (el: Element) =>
    `<${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? ` ${el.getAttribute('data-testid')}` : ''}${
      el.getAttribute('aria-label') ? ` "${el.getAttribute('aria-label')}"` : ''
    }${el.children.length === 0 && el.textContent ? ` "${el.textContent.trim().slice(0, 20)}"` : ''}>`;
  const scope = [
    ...document.querySelectorAll<HTMLElement>('header, [data-testid="left-sidebar"], [data-testid^="panel-group-"]'),
  ];
  const parts = scope
    .flatMap((root) => [...root.querySelectorAll<HTMLElement>('button, input, select, [role="slider"], label')])
    .filter(
      (el, i, all) =>
        all.indexOf(el) === i &&
        visible(el) &&
        !el.closest('[class*="sr-only"]') &&
        // The contents of a closed <details> keep a box but are not rendered.
        !el.closest('details:not([open]) > :not(summary)')
    );
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i]!;
      const b = parts[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      // The foreground and background swatches overlap on purpose, as in every Photoshop-style rail.
      const swatches = new Set(['foreground-color-input', 'background-color-input']);
      if (swatches.has(a.getAttribute('data-testid') ?? '') && swatches.has(b.getAttribute('data-testid') ?? ''))
        continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2) out.push(`${describe(a)} overlaps ${describe(b)} by ${Math.round(w)}x${Math.round(h)}px`);
    }
  }
  return out;
}

test.describe('the populated shell, against the UI polish rules', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const theme of ['dark', 'light'] as const) {
    for (const size of SIZES) {
      test(`${theme} ${size.width}x${size.height}`, async ({ page }) => {
        await populated(page, theme, size);
        const issues = await page.evaluate(overlaps);
        const axe = await new AxeBuilder({ page })
          .withRules(['color-contrast', 'label', 'button-name', 'select-name'])
          .exclude('canvas')
          .analyze();
        for (const v of axe.violations) {
          for (const node of v.nodes.slice(0, 4)) {
            issues.push(`axe ${v.id}: ${node.target.join(' ')} ${node.failureSummary?.split('\n')[1]?.trim() ?? ''}`);
          }
        }
        expect(issues.join('\n'), 'no overlap, readable text, labelled controls').toBe('');
      });
    }
  }
});
