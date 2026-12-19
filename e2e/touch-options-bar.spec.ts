import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { isVisibleTool } from './helpers/experimental-tools';
import { OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';
import { toolbarMap } from '../toolbar-mapping.ts';

/**
 * PEWORK-950: the options bar on a TOUCH tablet. The owner's decision (17 Dec) is that touch is detected by the
 * primary pointer and the bar scrolls sideways there instead of moving controls into a More panel. So, on a
 * coarse-pointer 1024x768 tablet, for the first tool of every group:
 *
 *   - there is no More button and nothing is parked in one;
 *   - the bar scrolls horizontally (it is allowed to, and must be able to);
 *   - the last control of the bar is reachable: scrolled to the end it sits inside the bar.
 *
 * Phone layouts are not supported and not tested. Dropdown behaviour and slider hit boxes have their own specs.
 */

const BAR = '[data-chrome="options"]';

const FIRST_TOOLS = toolbarMap.flatMap((section) =>
  section.flatMap((group) => {
    const visible = group.filter(isVisibleTool);
    return visible[0] ? [visible[0].name] : [];
  })
);

async function auditTouchBar(page: Page): Promise<string[]> {
  return page.evaluate((selector) => {
    const bar = document.querySelector<HTMLElement>(selector);
    if (!bar) return ['no options bar'];
    const issues: string[] = [];
    if (bar.querySelector('button[aria-label="More options"]')) issues.push('has a More button on a touch bar');
    if (bar.querySelector('[data-bar-overflow]')) issues.push('has controls parked for More on a touch bar');
    const overflowX = getComputedStyle(bar).overflowX;
    const widest = Math.max(
      bar.scrollWidth,
      ...[...bar.querySelectorAll<HTMLElement>('*')].map(
        (el) => el.getBoundingClientRect().right - bar.getBoundingClientRect().left
      )
    );
    if (widest > bar.clientWidth + 1) {
      if (overflowX !== 'auto' && overflowX !== 'scroll')
        issues.push(
          `content is wider than the bar (${Math.round(widest)} > ${bar.clientWidth}) and the bar does not scroll (overflow-x ${overflowX})`
        );
      bar.scrollLeft = bar.scrollWidth;
      const barRight = bar.getBoundingClientRect().right;
      const controls = [
        ...bar.querySelectorAll<HTMLElement>('button, input, select, textarea, [role="slider"]'),
      ].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 2 && r.height > 2;
      });
      const last = controls.reduce<HTMLElement | null>(
        (a, el) => (!a || el.getBoundingClientRect().right > a.getBoundingClientRect().right ? el : a),
        null
      );
      if (last && last.getBoundingClientRect().right > barRight + 1) {
        issues.push(
          `the last control stays out of reach when scrolled to the end (${Math.round(last.getBoundingClientRect().right)} > ${Math.round(barRight)})`
        );
      }
      bar.scrollLeft = 0;
    }
    return issues;
  }, BAR);
}

test.describe('options bars on a touch tablet', () => {
  test.describe.configure({ timeout: OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS });
  test.use({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, hasTouch: true, isMobile: false });

  test('the pointer is coarse and the bar scrolls instead of using More', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a coarse primary pointer').toBe(true);
    const report: string[] = [];
    for (const tool of FIRST_TOOLS) {
      try {
        await clickToolButton(page, tool);
        // The bar always exists; it is this tool's own bar once its region is labelled with the tool.
        await expect(page.locator(`${BAR}[aria-label="${tool} tool options"]`)).toBeVisible();
        const issues = await auditTouchBar(page);
        if (issues.length) report.push(`${tool}\n    - ${issues.join('\n    - ')}`);
      } catch (error) {
        report.push(`${tool}\n    - could not be audited: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    expect(FIRST_TOOLS.length, 'tools audited').toBeGreaterThan(15);
    expect(report.join('\n'), 'touch bars scroll, never park controls, and keep every control reachable').toBe('');
  });
});
