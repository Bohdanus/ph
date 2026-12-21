import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { waitForCommittedAnts, waitForNoCommittedAnts } from './helpers/selection-ants';
import { isVisibleTool } from './helpers/experimental-tools';
import { OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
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
const TALL = 1400; // the whole rail fits, so every group tile is on screen
const AXE_RULES = [
  'color-contrast',
  'label',
  'button-name',
  'select-name',
  'aria-allowed-attr',
  'aria-valid-attr-value',
];

type Audit = { tool: string; issues: string[] };

const GROUPS: readonly (readonly ToolbarTool[])[] = toolbarMap.flatMap((section) =>
  section.map((group) => (group as readonly ToolbarTool[]).filter(isVisibleTool)).filter((group) => group.length > 0)
);

async function openBlankDocument(
  page: Page,
  theme: 'light' | 'dark',
  width: number,
  height = TALL
): Promise<void> {
  await page.setViewportSize({ width, height });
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
      // The workspace fixture creates a starter document. A generic bar can be empty or stale.
      await expect(page.getByRole('region', { name: `${tool.name} tool options`, exact: true })).toBeVisible();
      audits.push(await auditCurrentBar(page, label, true));
      const more = page.locator(BAR).getByRole('button', { name: 'More options', exact: true });
      if ((await more.count()) > 0 && (await more.first().isVisible())) {
        await more.first().click();
        await expect(more.first()).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator(`${BAR} [data-bar-overflow]:visible`).first()).toBeVisible();
        audits.push(await auditCurrentBar(page, `${label} with More open`, true));
        await page.keyboard.press('Escape');
        await expect(page.locator(`${BAR} [data-more-open]`)).toHaveCount(0);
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
        expect(report(audits), 'no scrolling, no overlap, labels before controls, readable text').toBe('');
        // More-open records must not count toward the expected base tool audits.
        expect(
          audits.filter((audit) => !audit.tool.endsWith(' with More open')).map((audit) => audit.tool),
          'one base audit per requested tool'
        ).toEqual(group.map((tool) => `${tool.name} (${theme}, ${width}px)`));
      });
    }
  }
});

test('options bar audit detects an inaccessible control only when More is open', async ({ page }) => {
  // Isolated fixture exercises the same audit used for the real toolbar without changing app state.
  await page.setContent(`
    <div data-chrome="options" style="position:relative;width:600px;height:50px;background:white;color:black">
      <button type="button" aria-expanded="false">More options</button>
      <div id="more-panel" hidden><input id="unlabelled" type="text"></div>
    </div>
  `);
  const more = page.getByRole('button', { name: 'More options' });
  await more.evaluate((button) => {
    button.addEventListener('click', () => {
      const panel = document.getElementById('more-panel')!;
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
    });
  });
  const closed = await auditCurrentBar(page, 'closed fixture', true);
  expect(closed.issues).toEqual([]);

  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#unlabelled')).toBeVisible();
  const open = await auditCurrentBar(page, 'open fixture', true);
  expect(open.issues.some((issue) => issue.startsWith('axe label:') && issue.includes('#unlabelled'))).toBe(true);

  // The same fixture must pass after giving the input an accessible name.
  await page.locator('#unlabelled').evaluate((input) => input.setAttribute('aria-label', 'Example value'));
  const repaired = await auditCurrentBar(page, 'repaired fixture', true);
  expect(repaired.issues).toEqual([]);
});

test.describe('options bar at normal window height', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const [theme, width] of [
    ['dark', 1024],
    ['light', 1024],
    ['dark', 1280],
    ['light', 1280],
  ] as const) {
    test(`${theme} ${width}x768: rail overflow and representative options`, async ({ page }) => {
      await openBlankDocument(page, theme, width, 768);
      // The short rail collapses tools into its overflow menu. The shared helper handles either route.
      await expect(page.getByTestId('tool-overflow-tile')).toBeVisible();
      const audits: Audit[] = [];
      for (const tool of ['brush', 'text'] as const) {
        await clickToolButton(page, tool);
        await expect(page.getByRole('region', { name: `${tool} tool options`, exact: true })).toBeVisible();
        audits.push(await auditCurrentBar(page, `${tool} (${theme}, ${width}x768)`, true));
      }
      expect(audits).toHaveLength(2);
      expect(report(audits), 'representative options at normal height').toBe('');
    });
  }
});

test.describe('options bar with a committed selection', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: rectangular selection controls`, async ({ page }) => {
      await openBlankDocument(page, theme, 1280, 768);
      await clickToolButton(page, 'rectangular-selection');
      await expectToolSelected(page, 'rectangular-selection');
      const bar = page.getByRole('region', { name: 'rectangular-selection tool options', exact: true });
      await expect(bar).toBeVisible();
      const deselect = bar.getByRole('button', { name: 'Deselect', exact: true, includeHidden: true });
      await expect(deselect).toBeDisabled();

      const size = await readWorkspaceDocumentSize(page, 'options-bar-selection');
      const box = await getWorkspaceCanvas(page).boundingBox();
      if (!box) throw new Error('The workspace canvas has no visible bounds');
      const from = documentToCanvasOffset(box, size.width * 0.3, size.height * 0.3, size);
      const to = documentToCanvasOffset(box, size.width * 0.6, size.height * 0.6, size);
      await page.mouse.move(box.x + from.x, box.y + from.y);
      await page.mouse.down();
      try {
        await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 12 });
      } finally {
        await page.mouse.up();
      }
      await waitForCommittedAnts(page, 'options bar selection');
      await expect(deselect).toBeEnabled();
      const audits = [await auditCurrentBar(page, `selection (${theme})`, true)];
      const more = bar.getByRole('button', { name: 'More options', exact: true });
      if (await more.isVisible()) {
        await more.click();
        await expect(more).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator(`${BAR} [data-bar-overflow]:visible`).first()).toBeVisible();
        audits.push(await auditCurrentBar(page, `selection with More open (${theme})`, true));
      }
      // Deselect can itself be inside More on a narrow bar.
      await deselect.click();
      await waitForNoCommittedAnts(page, 'selection cleared');
      await expect(deselect).toBeDisabled();
      expect(report(audits), 'selection options remain legible and fit').toBe('');
    });
  }
});

test.describe('options bar with a text draft', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });

  for (const theme of ['dark', 'light'] as const) {
    test(`${theme}: text editing controls`, async ({ page }) => {
      await openBlankDocument(page, theme, 1280, 768);
      const layers = page.getByTitle('Drag to reorder');
      const initialLayers = await layers.count();
      await clickToolButton(page, 'text');
      await expectToolSelected(page, 'text');
      const bar = page.getByRole('region', { name: 'text tool options', exact: true });
      await expect(bar).toBeVisible();

      const box = await getWorkspaceCanvas(page).boundingBox();
      if (!box) throw new Error('The workspace canvas has no visible bounds');
      await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
      await page.mouse.down();
      try {
        await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.45, { steps: 12 });
      } finally {
        await page.mouse.up();
      }
      const draft = page.getByTestId('text-edit-overlay');
      await expect(draft).toBeVisible();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('Options audit');
      await expect(draft).toContainText('Options audit');
      const commit = bar.getByRole('button', { name: 'Commit', exact: true, includeHidden: true });
      const cancel = bar.getByRole('button', { name: 'Cancel', exact: true, includeHidden: true });
      await expect(commit).toBeEnabled();
      await expect(cancel).toBeEnabled();
      const audits = [await auditCurrentBar(page, `text draft (${theme})`, true)];
      const more = bar.getByRole('button', { name: 'More options', exact: true });
      if (await more.isVisible()) {
        await more.click();
        await expect(more).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator(`${BAR} [data-bar-overflow]:visible`).first()).toBeVisible();
        audits.push(await auditCurrentBar(page, `text draft with More open (${theme})`, true));
      }
      await cancel.click();
      await expect(draft).toHaveCount(0);
      await expect(layers).toHaveCount(initialLayers);
      expect(report(audits), 'text draft options remain legible and fit').toBe('');
    });
  }
});
