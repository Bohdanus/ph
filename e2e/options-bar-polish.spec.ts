import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { isVisibleTool } from './helpers/experimental-tools';
import { OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { toolbarMap, type ToolbarTool } from '../toolbar-mapping.ts';

/**
 * PEWORK-950 (UI polish epic): the options bar of EVERY tool, audited against the owner's four rules.
 *
 *   R1  no scrolling inside the bar, and no overlapping controls or labels;
 *   R3  consistent label placement: a label stands on the same row as, and to the left of, the slider, select or
 *       text field it names. Only labels that are SEPARATE from their control (`for=`/`htmlFor`) are checked; a label
 *       that wraps its control (the usual stacked caption-over-slider) is the house pattern and is not measured;
 *   R4  text contrast, in the dark default theme and in the light one.
 *
 * The tool list is walked out of `toolbarMap`, never copied, so a tool added tomorrow is audited tomorrow. A tool
 * that is not the first of its group is reached the way a user reaches it, through the group's flyout.
 *
 * What this does NOT prove: touch layouts (the bar scrolls by design under `pointer: coarse`), the phone layouts
 * (not supported), and any state of a bar that needs an image or a selection to appear. It audits each bar as it
 * renders on a blank document, plus the same bar with its More panel open.
 *
 * Every tool is audited before the test fails, and the failure lists them all, so one run names every defect
 * instead of the first.
 */

const BAR = '[data-chrome="options"]';
/** A desktop width at which the Magnetic Lasso bar needs its More control. */
const NARROW_DESKTOP_PX = 1420;
const TALL = 1400; // the whole rail fits, so every group tile is on screen
const AXE_RULES = [
  'color-contrast',
  'label',
  'button-name',
  'select-name',
  'aria-allowed-attr',
  'aria-valid-attr-value',
];

/** Frames the More membership must stay unchanged, and how long the bar gets to reach that. */
const SETTLED_FRAMES = 6;
const SETTLE_LIMIT_MS = 5_000;

type Audit = { tool: string; issues: string[] };

const GROUPS: readonly (readonly ToolbarTool[])[] = toolbarMap.flatMap((section) =>
  section.map((group) => (group as readonly ToolbarTool[]).filter(isVisibleTool)).filter((group) => group.length > 0)
);

async function openBlankDocument(page: Page, theme: 'light' | 'dark', width: number): Promise<void> {
  await page.setViewportSize({ width, height: TALL });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (theme === 'dark') {
    await useAppDefaultTheme(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  }
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
}

async function selectTool(page: Page, group: readonly ToolbarTool[], tool: ToolbarTool): Promise<void> {
  // A group's tile carries its current member's id, so a tool is reached through the helpers that resolve the tile,
  // and a tool nested in a group through that group's flyout.
  if (group.length === 1) {
    await clickToolButton(page, tool.name);
    return;
  }
  await openToolFlyout(page, tool.name);
  await selectFromFlyout(page, { toolName: tool.name, label: tool.label });
}

/** Runs in the page. Returns one sentence per defect found in the bar as it is drawn right now. */
function measureBar(barSelector: string): string[] {
  const bar = document.querySelector<HTMLElement>(barSelector);
  if (!bar) return ['the options bar is not on the page'];
  const issues: string[] = [];
  const shown = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const name = (el: Element): string => {
    const own = el.getAttribute('aria-label') ? ` "${el.getAttribute('aria-label')}"` : '';
    const text = el.textContent && el.children.length === 0 ? ` "${el.textContent.trim().slice(0, 24)}"` : '';
    const owner = el.closest('label')?.textContent?.trim().slice(0, 24);
    const id = el.getAttribute('type') ?? el.getAttribute('id');
    return `<${el.tagName.toLowerCase()}${id ? ` ${id}` : ''}${own}${text}${owner && !text ? ` in "${owner}"` : ''}>`;
  };

  // R1: nothing scrolls.
  if (bar.scrollWidth > bar.clientWidth + 1)
    issues.push(`the bar scrolls sideways (${bar.scrollWidth} > ${bar.clientWidth})`);
  for (const el of bar.querySelectorAll<HTMLElement>('*')) {
    const cs = getComputedStyle(el);
    const scrolls =
      ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1) ||
      ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1);
    if (scrolls && shown(el)) issues.push(`${name(el)} scrolls inside the bar`);
  }

  // R1: nothing overlaps.
  const parts = [
    ...bar.querySelectorAll<HTMLElement>('label, button, input, select, textarea, [role="slider"]'),
  ].filter((el) => shown(el) && !el.closest('[class*="sr-only"]'));
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i]!;
      const b = parts[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2) issues.push(`${name(a)} overlaps ${name(b)} by ${Math.round(w)}x${Math.round(h)}px`);
    }
  }

  // R3: a label names a control on its own row, to the right of it.
  for (const label of bar.querySelectorAll<HTMLLabelElement>('label')) {
    const control = label.control as HTMLInputElement | HTMLSelectElement | null;
    if (!control || !shown(label) || !shown(control) || label.contains(control)) continue;
    if (control instanceof HTMLInputElement && (control.type === 'checkbox' || control.type === 'radio')) continue;
    const l = label.getBoundingClientRect();
    const c = control.getBoundingClientRect();
    if (c.left < l.left - 1) issues.push(`label ${name(label)} is after its control instead of before it`);
    if (Math.abs((l.top + l.bottom) / 2 - (c.top + c.bottom) / 2) > 14) {
      issues.push(`label ${name(label)} is not on the same row as its control`);
    }
  }
  if (bar.getBoundingClientRect().height > 52)
    issues.push(`the bar grew to ${Math.round(bar.getBoundingClientRect().height)}px`);
  return issues;
}

async function auditCurrentBar(page: Page, tool: string, withAxe: boolean): Promise<Audit> {
  const issues = await page.evaluate(measureBar, BAR);
  if (!withAxe) return { tool, issues };
  const axe = await new AxeBuilder({ page }).include(BAR).withRules(AXE_RULES).analyze();
  for (const violation of axe.violations) {
    for (const node of violation.nodes) {
      issues.push(`axe ${violation.id}: ${node.target.join(' ')} ${node.failureSummary?.split('\n')[1]?.trim() ?? ''}`);
    }
  }
  return { tool, issues };
}

/**
 * Whether the settled bar has a More button. The bar re-measures while a panel mounts, so one look can catch a button
 * that is about to go, and a click on it then waits for the whole test. Settled means unchanged for a few frames with
 * the button shown exactly when controls were moved out of the row.
 */
async function settledMore(page: Page, limitMs: number = SETTLE_LIMIT_MS): Promise<boolean> {
  const state = await page.evaluate(
    async ({ barSelector, frames, limit }) => {
      await document.fonts.ready;
      const read = () => {
        const bar = document.querySelector<HTMLElement>(barSelector);
        const button = bar?.querySelector<HTMLElement>('button[aria-label="More options"]');
        return {
          more: !!button && button.getClientRects().length > 0,
          moved: bar?.querySelectorAll('[data-bar-overflow]').length ?? 0,
          width: bar?.scrollWidth ?? 0,
        };
      };
      const deadline = performance.now() + limit;
      let now = read();
      let same = 0;
      while (performance.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const next = read();
        same = JSON.stringify(next) === JSON.stringify(now) ? same + 1 : 0;
        now = next;
        if (same >= frames && now.more === now.moved > 0) return { ...now, settled: true };
      }
      return { ...now, settled: false };
    },
    { barSelector: BAR, frames: SETTLED_FRAMES, limit: limitMs }
  );
  if (!state.settled) {
    throw new Error(`More did not settle: button ${state.more ? 'shown' : 'absent'}, ${state.moved} controls moved`);
  }
  return state.more;
}

async function auditGroup(
  page: Page,
  group: readonly ToolbarTool[],
  theme: 'light' | 'dark',
  width: number
): Promise<Audit[]> {
  await openBlankDocument(page, theme, width);
  const audits: Audit[] = [];
  for (const tool of group) {
    const label = `${tool.name} (${theme}, ${width}px)`;
    try {
      await selectTool(page, group, tool);
      await expect(page.locator(BAR)).toBeVisible();
      const hasMore = await settledMore(page);
      audits.push(await auditCurrentBar(page, label, true));
      if (hasMore) {
        const more = page.locator(BAR).getByRole('button', { name: 'More options' });
        await more.click({ timeout: SETTLE_LIMIT_MS });
        await expect(more).toHaveAttribute('aria-expanded', 'true');
        audits.push(await auditCurrentBar(page, `${label} with More open`, false));
        await page.keyboard.press('Escape');
      }
    } catch (error) {
      audits.push({ tool: label, issues: [`could not be audited: ${(error as Error).message.split('\n')[0]}`] });
    }
  }
  return audits;
}

function report(audits: readonly Audit[]): string {
  return audits
    .filter((a) => a.issues.length > 0)
    .map((a) => `${a.tool}\n${[...new Set(a.issues)].map((i) => `    - ${i}`).join('\n')}`)
    .join('\n');
}

test.describe('every options bar, against the UI polish rules', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const [theme, width] of [
    ['dark', 1280],
    ['light', 1280],
    ['dark', 1024],
    ['light', 1024],
  ] as const) {
    for (const group of GROUPS) {
      test(`${theme} ${width}px: ${group.map((t) => t.name).join(', ')}`, async ({ page }) => {
        const audits = await auditGroup(page, group, theme, width);
        expect(audits.length, 'bars audited').toBeGreaterThanOrEqual(group.length);
        expect(report(audits), 'no scrolling, no overlap, labels before controls, readable text').toBe('');
      });
    }
  }
});

// PEWORK-1848: the audit above opens More only when a bar happens to overflow, and measures it without axe. This one
// requires an overflow and runs the same rules on the open panel.
test.describe('the open More panel, against the accessibility rules', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: Magnetic Lasso's overflow controls have names, contrast and valid ARIA`, async ({ page }) => {
      await openBlankDocument(page, theme, NARROW_DESKTOP_PX);
      await openToolFlyout(page, 'freehand-lasso');
      await selectFromFlyout(page, { toolName: 'feather-magnetic-lasso', label: 'Magnetic Lasso Tool' });
      const bar = page.locator(BAR);
      const more = page.getByRole('button', { name: 'More options', exact: true });
      const hidden = bar.getByRole('slider', { name: /^Smooth /, includeHidden: true });
      await expect(hidden).toBeHidden();

      await more.click();
      await expect(more).toHaveAttribute('aria-expanded', 'true');
      await expect(hidden).toBeVisible();
      const audit = () => new AxeBuilder({ page }).include(BAR).withRules(AXE_RULES).analyze();
      expect((await audit()).violations.map((violation) => violation.id)).toEqual([]);

      // Negative control: a defect on a control inside the panel is reported while the panel is open, and only then.
      await hidden.evaluate((element) => element.setAttribute('aria-checked', 'true'));
      expect((await audit()).violations.map((violation) => violation.id)).toEqual(['aria-allowed-attr']);
      await more.click();
      await expect(hidden).toBeHidden();
      expect((await audit()).violations).toEqual([]);
    });
  }
});

// PEWORK-1890: the two ways a single look at More misleads the audit.
test.describe('the More readiness wait', () => {
  const bar = (inner: string) => `<div data-chrome="options">${inner}</div>`;
  const button = '<button aria-label="More options">More</button>';

  test('reports no More once a button that was shown for a moment has gone', async ({ page }) => {
    await page.setContent(bar(`<span data-bar-overflow>control</span>${button}`));
    // The button goes on the second frame the wait itself asks for, so a single look would still report it.
    await page.evaluate(() => {
      const realFrame = window.requestAnimationFrame.bind(window);
      let frames = 0;
      window.requestAnimationFrame = (callback) => {
        frames += 1;
        if (frames === 2) {
          document.querySelector('button')?.remove();
          document.querySelector('[data-bar-overflow]')?.removeAttribute('data-bar-overflow');
        }
        return realFrame(callback);
      };
    });
    expect(await settledMore(page)).toBe(false);
  });

  test('fails when controls were moved out but no More button reaches them', async ({ page }) => {
    await page.setContent(bar('<span data-bar-overflow>control</span>'));
    await expect(settledMore(page, 500)).rejects.toThrow(/button absent, 1 controls moved/);
  });
});
