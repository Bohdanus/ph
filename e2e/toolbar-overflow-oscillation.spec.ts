import AxeBuilder from '@axe-core/playwright';
import { expect, test, useAppDefaultTheme, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

const BAR = '[data-chrome="options"]';
const MEMBERSHIP_WINDOW_MS = 1_100;
const AXE_RULES = [
  'color-contrast',
  'label',
  'button-name',
  'select-name',
  'aria-allowed-attr',
  'aria-valid-attr-value',
];

async function openBlankDocument(page: Page, theme: 'light' | 'dark', width = 1024): Promise<void> {
  await page.setViewportSize({ width, height: 1400 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (theme === 'dark') {
    await useAppDefaultTheme(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  }
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
}

async function chooseQuickSelection(page: Page): Promise<void> {
  await openToolFlyout(page, 'magic-wand');
  await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
  await expect(page.locator('#quick-selection-tolerance')).toHaveCount(1);
}

async function chooseMagneticLasso(page: Page): Promise<void> {
  await openToolFlyout(page, 'freehand-lasso');
  await selectFromFlyout(page, { toolName: 'feather-magnetic-lasso', label: 'Magnetic Lasso Tool' });
  await expect(page.locator(BAR + ' [data-bar-row] [data-bar-help]')).toHaveCount(1);
}

async function assertStableMembership(
  page: Page,
  label: string
): Promise<{
  more: boolean;
  moved: number;
  indices: number[];
  identities: string[];
  nodeIds: number[];
  changes: number;
}> {
  const result = await page.evaluate(
    async ({ selector, windowMs }) => {
      await document.fonts.ready;
      const identityOf = (element: Element) => {
        const controls = [
          ...(element.matches('button, input, select, textarea, [role]') ? [element] : []),
          ...Array.from(element.querySelectorAll<HTMLElement>('button, input, select, textarea, [role]')),
        ];
        if (controls.length > 0) {
          const identityOfControl = (control: Element) => {
            const label =
              control.closest<HTMLLabelElement>('label') ??
              (control.id
                ? Array.from(document.querySelectorAll<HTMLLabelElement>('label[for]')).find(
                    (candidate) => candidate.htmlFor === control.id
                  )
                : null);
            const labelText = label
              ? Array.from(label.childNodes)
                  .filter((node) => node.nodeType === Node.TEXT_NODE)
                  .map((node) => node.textContent ?? '')
                  .join(' ')
                  .trim()
                  .replace(/\s+/g, ' ')
              : '';
            const buttonText =
              control.tagName === 'BUTTON' || control.getAttribute('role') === 'button'
                ? (control.textContent ?? '').trim().replace(/\s+/g, ' ')
                : '';
            return [
              control.tagName.toLowerCase(),
              control.id,
              control.getAttribute('data-testid'),
              control.getAttribute('name'),
              control.getAttribute('role'),
              control.getAttribute('type'),
              control.getAttribute('aria-labelledby'),
              control.getAttribute('title'),
              labelText || control.getAttribute('aria-label') || buttonText,
            ]
              .filter(Boolean)
              .join(':');
          };
          return controls.map(identityOfControl).join('>');
        }

        const directText = Array.from(element.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent ?? '')
          .join(' ')
          .trim()
          .replace(/\s+/g, ' ');
        return (
          element.tagName.toLowerCase() +
          (element.id ? ':id=' + element.id : '') +
          (element.getAttribute('data-testid') ? ':testid=' + element.getAttribute('data-testid') : '') +
          (element.getAttribute('aria-label') ? ':aria=' + element.getAttribute('aria-label') : '') +
          (element.getAttribute('title') ? ':title=' + element.getAttribute('title') : '') +
          (directText ? ':' + directText : '')
        );
      };
      const identityWindow = window as Window & {
        __phToolbarOverflowNodeIdentityRegistry?: { ids: WeakMap<Element, number>; nextId: number };
      };
      const nodeRegistry =
        identityWindow.__phToolbarOverflowNodeIdentityRegistry ??
        (identityWindow.__phToolbarOverflowNodeIdentityRegistry = { ids: new WeakMap(), nextId: 1 });
      const nodeIdOf = (element: Element): number => {
        const existing = nodeRegistry.ids.get(element);
        if (existing !== undefined) return existing;
        const assigned = nodeRegistry.nextId++;
        nodeRegistry.ids.set(element, assigned);
        return assigned;
      };
      const read = () => {
        const bar = document.querySelector<HTMLElement>(selector);
        if (!bar) throw new Error('options bar is missing');
        const row = bar.querySelector<HTMLElement>('[data-bar-row]');
        const more = bar.querySelector<HTMLButtonElement>('button[aria-label="More options"]');
        const movedChildren = row
          ? Array.from(row.children).filter((child) => child.hasAttribute('data-bar-overflow'))
          : [];
        return {
          more: !!more && more.getClientRects().length > 0,
          moved: movedChildren.length,
          indices: row
            ? Array.from(row.children)
                .map((child, index) => (child.hasAttribute('data-bar-overflow') ? index : -1))
                .filter((index) => index >= 0)
            : [],
          identities: movedChildren.map(identityOf),
          nodeIds: row ? Array.from(row.children, nodeIdOf) : [],
        };
      };
      const initial = read();
      const end = performance.now() + windowMs;
      let previous = JSON.stringify(initial);
      let changes = 0;
      while (performance.now() < end) {
        await new Promise(requestAnimationFrame);
        const next = read();
        const serialized = JSON.stringify(next);
        if (serialized !== previous) changes += 1;
        previous = serialized;
      }
      return { ...read(), changes };
    },
    { selector: BAR, windowMs: MEMBERSHIP_WINDOW_MS }
  );

  expect(result.changes, `${label}: More membership changed during the 1.1s observation window`).toBe(0);
  expect(result.more, `${label}: More must be present exactly when a control moved`).toBe(result.moved > 0);
  expect(new Set(result.identities).size, `${label}: every moved control must have a unique stable identity`).toBe(
    result.identities.length
  );
  return result;
}

async function assertNoMoreAtDesktop(page: Page, label: string): Promise<void> {
  const state = await assertStableMembership(page, label);
  expect(state.more, label + ': controls fit without a More panel on the desktop bar').toBe(false);
  expect(state.moved, label + ': no controls move into More on the desktop bar').toBe(0);
  expect(state.indices, label + ': the desktop overflow membership is empty').toEqual([]);
  expect(state.identities, label + ': the desktop overflow identity list is empty').toEqual([]);
  await expect(page.getByRole('button', { name: 'More options' })).toHaveCount(0);
}

async function auditMagneticGeometry(page: Page, label: string): Promise<void> {
  const result = await page.evaluate((selector) => {
    const toolbar = document.querySelector<HTMLElement>(selector);
    const row = toolbar?.querySelector<HTMLElement>('[data-bar-row]');
    if (!toolbar || !row) throw new Error('Magnetic Lasso options row is missing');
    const visible = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return (
        !element.closest('[data-bar-overflow]') &&
        element.getClientRects().length > 0 &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        bounds.width > 0 &&
        bounds.height > 0
      );
    };
    const directItems = Array.from(row.children).filter(
      (element): element is HTMLElement => element instanceof HTMLElement && visible(element)
    );
    const labelOf = (element: HTMLElement) =>
      element.getAttribute('aria-label') || element.textContent?.trim().replace(/\s+/g, ' ') || element.tagName;
    const measuredItems = [...directItems];
    const overlaps: string[] = [];
    const more = toolbar.querySelector<HTMLButtonElement>('button[aria-label="More options"]');
    if (more && visible(more)) measuredItems.push(more);
    for (let first = 0; first < measuredItems.length; first += 1) {
      const a = measuredItems[first].getBoundingClientRect();
      for (let second = first + 1; second < measuredItems.length; second += 1) {
        const b = measuredItems[second].getBoundingClientRect();
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 0.5 && overlapY > 0.5) {
          overlaps.push(labelOf(measuredItems[first]) + ' overlaps ' + labelOf(measuredItems[second]));
        }
      }
    }
    const pinnedButtons = Array.from(row.querySelectorAll<HTMLButtonElement>('button')).filter((button) => {
      const name = labelOf(button);
      return button.closest('[data-bar-pin]') !== null || /^(Copy|Paste|Deselect)$/.test(name);
    });
    const buttonHitFailures = pinnedButtons
      .filter((button) => visible(button))
      .map((button) => {
        const bounds = button.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
        if (hit === button || hit?.closest('button') === button) return null;
        return (
          labelOf(button) +
          ' at (' +
          Math.round(bounds.left + bounds.width / 2) +
          ',' +
          Math.round(bounds.top + bounds.height / 2) +
          ') hit ' +
          (hit
            ? hit.tagName.toLowerCase() +
              ' ' +
              hit.outerHTML.slice(0, 120) +
              (hit.id ? '#' + hit.id : '') +
              (hit.className && typeof hit.className === 'string'
                ? '.' + hit.className.trim().replace(/\\s+/g, '.')
                : '')
            : '<nothing>')
        );
      })
      .filter((failure): failure is string => failure !== null);
    if (more && visible(more)) {
      const bounds = more.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      if (hit !== more && hit?.closest('button') !== more) buttonHitFailures.push('More options');
    }
    const help = row.querySelector<HTMLElement>('[data-bar-help]');
    if (!help || !visible(help)) throw new Error('Magnetic Lasso help is not visible inline');
    const helpBounds = help.getBoundingClientRect();
    const helpHit = document.elementFromPoint(
      helpBounds.left + helpBounds.width / 2,
      helpBounds.top + helpBounds.height / 2
    );
    const documentElement = document.documentElement;
    return {
      documentOverflow: documentElement.scrollWidth - documentElement.clientWidth,
      toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth,
      overlaps,
      buttonHitFailures,
      helpHitTested: helpHit === help || helpHit?.closest('[data-bar-help]') === help,
      pinnedButtonNames: pinnedButtons.filter((button) => visible(button)).map(labelOf),
    };
  }, BAR);

  expect(result.documentOverflow, label + ': the document must not scroll horizontally').toBeLessThanOrEqual(1);
  expect(result.toolbarOverflow, label + ': the options bar must not scroll horizontally').toBeLessThanOrEqual(1);
  expect(result.overlaps, label + ': visible row controls must not overlap').toEqual([]);
  expect(result.buttonHitFailures, label + ': each pinned action must receive a center hit').toEqual([]);
  expect(result.helpHitTested, label + ': the blue help must receive a center hit').toBe(true);
  expect(result.pinnedButtonNames).toEqual(
    expect.arrayContaining(['Feather Magnetic Lasso settings information', 'Copy', 'Paste', 'Deselect'])
  );
}

async function resizeAndSettle(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 1400 });
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
}

async function dispatchResize(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
}

async function setToolbarWidth(page: Page, width: number): Promise<void> {
  await page.locator(BAR).evaluate((element, nextWidth) => {
    const toolbar = element as HTMLElement;
    toolbar.style.width = String(nextWidth) + 'px';
    toolbar.style.maxWidth = String(nextWidth) + 'px';
    toolbar.style.minWidth = '0';
  }, width);
  await dispatchResize(page);
}

async function auditAndExerciseControls(page: Page): Promise<void> {
  const bar = page.locator(BAR);
  const more = bar.getByRole('button', { name: 'More options', exact: true });
  const tolerance = page.locator('#quick-selection-tolerance');
  await expect(tolerance).toHaveCount(1);

  if (await more.isVisible()) {
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
  }
  await expect(tolerance).toBeVisible();
  const axe = await new AxeBuilder({ page }).include(BAR).withRules(AXE_RULES).analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);

  const toleranceBefore = Number(await tolerance.inputValue());
  const toleranceMax = Number(await tolerance.getAttribute('max'));
  await tolerance.focus();
  await tolerance.press(toleranceBefore < toleranceMax ? 'ArrowRight' : 'ArrowLeft');
  await expect.poll(async () => Number(await tolerance.inputValue())).not.toBe(toleranceBefore);

  const size = page.locator('#quick-selection-size');
  const sizeMin = Number(await size.getAttribute('min'));
  await size.focus();
  await size.press('Home');
  await expect.poll(async () => Number(await size.inputValue())).toBe(sizeMin);
  const bounds = await size.boundingBox();
  expect(bounds, 'the Size slider must remain available for pointer drag').not.toBeNull();
  const box = bounds!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Number(await size.inputValue())).toBeGreaterThan(sizeMin);

  const state = await assertStableMembership(page, 'after keyboard adjustment and slider drag');
  if (await more.isVisible()) {
    if ((await more.getAttribute('aria-expanded')) === 'true') await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await assertStableMembership(page, 'after closing More');
  } else {
    expect(state.more).toBe(false);
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`Quick Selection More membership stays stable at 1024px (${theme})`, async ({ page }) => {
    await openBlankDocument(page, theme);
    await chooseQuickSelection(page);
    await assertNoMoreAtDesktop(page, `${theme}, fresh Quick Selection`);
    await auditAndExerciseControls(page);

    await openToolFlyout(page, 'quick-selection');
    await selectFromFlyout(page, { toolName: 'magic-wand', label: 'Magic Wand Tool' });
    await expect(page.locator('#magic-wand-tolerance')).toBeVisible();
    await chooseQuickSelection(page);
    await assertNoMoreAtDesktop(page, `${theme}, Magic Wand to Quick Selection`);
    await auditAndExerciseControls(page);

    await page.setViewportSize({ width: 1280, height: 1400 });
    await assertNoMoreAtDesktop(page, theme + ', resize wider');
    await page.setViewportSize({ width: 1024, height: 1400 });
    await assertNoMoreAtDesktop(page, theme + ', resize narrower');

    await setToolbarWidth(page, 700);
    const narrow = await assertStableMembership(page, theme + ', forced narrow desktop allocation');
    expect(narrow.more, theme + ': the genuinely narrow desktop bar must show More').toBe(true);
    expect(narrow.moved, theme + ': the genuinely narrow desktop bar must move controls').toBeGreaterThan(0);
    const more = page.locator(BAR + ' button[aria-label="More options"]');
    const movedRange = page.locator(BAR + ' [data-bar-overflow] input[type="range"]').first();
    await expect(movedRange).toHaveCount(1);
    await expect(movedRange).toBeHidden();

    const help = page.locator(BAR + ' [data-bar-help]').first();
    await expect(help).toBeVisible();
    await help.hover();
    await dispatchResize(page);
    const hovered = await assertStableMembership(page, theme + ', help hover at narrow width');
    expect({
      more: hovered.more,
      moved: hovered.moved,
      indices: hovered.indices,
      identities: hovered.identities,
      nodeIds: hovered.nodeIds,
    }).toEqual({
      more: narrow.more,
      moved: narrow.moved,
      indices: narrow.indices,
      identities: narrow.identities,
      nodeIds: narrow.nodeIds,
    });

    await page.mouse.move(1, 1399);
    await dispatchResize(page);
    const unhovered = await assertStableMembership(page, theme + ', help unhover at narrow width');
    expect({
      more: unhovered.more,
      moved: unhovered.moved,
      indices: unhovered.indices,
      identities: unhovered.identities,
      nodeIds: unhovered.nodeIds,
    }).toEqual({
      more: narrow.more,
      moved: narrow.moved,
      indices: narrow.indices,
      identities: narrow.identities,
      nodeIds: narrow.nodeIds,
    });

    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(movedRange).toBeVisible();
    await movedRange.focus();
    await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(more).toBeFocused();

    await setToolbarWidth(page, 1200);
    const wide = await assertStableMembership(page, theme + ', forced wide desktop allocation');
    expect(wide.more).toBe(false);
    expect(wide.moved).toBe(0);
    expect(wide.nodeIds, theme + ': resize must preserve Quick Selection row nodes').toEqual(narrow.nodeIds);
    await expect(more).toHaveCount(0);
    await expect(page.locator('#quick-selection-size')).toBeFocused();

    const toleranceAgain = page.locator('#quick-selection-tolerance');
    await toleranceAgain.focus();
    await setToolbarWidth(page, 700);
    const returned = await assertStableMembership(page, theme + ', narrow allocation returns');
    expect(returned.more).toBe(true);
    expect(returned.nodeIds, theme + ': returning to narrow width must preserve Quick Selection row nodes').toEqual(
      narrow.nodeIds
    );
    const toleranceMoved = await toleranceAgain.evaluate((element) => Boolean(element.closest('[data-bar-overflow]')));
    expect(toleranceMoved, theme + ': the re-hidden focused control should move into More').toBe(true);
    await expect(more).toBeFocused();
    await more.click();
    await expect(toleranceAgain).toBeVisible();
  });

  test('Magnetic Lasso pinned geometry stays stable through resize (' + theme + ')', async ({ page }) => {
    await openBlankDocument(page, theme, 1024);
    await chooseMagneticLasso(page);

    const narrow = await assertStableMembership(page, theme + ', Magnetic Lasso at 1024px');
    expect(narrow.more, theme + ': 1024px Magnetic Lasso has reachable controls in More').toBe(true);
    expect(narrow.moved).toBeGreaterThan(0);
    await auditMagneticGeometry(page, theme + ', 1024px More closed');

    const more = page.locator(BAR + ' button[aria-label="More options"]');
    const firstMovedSlider = page.locator(BAR + ' [data-bar-overflow] input[type="range"]').first();
    await expect(firstMovedSlider).toHaveCount(1);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(more).toBeFocused();
    await expect(firstMovedSlider).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(more).toBeFocused();

    const help = page.locator(BAR + ' [data-bar-help]');
    await help.hover();
    const popoverContent = await help.evaluate((element) => getComputedStyle(element, '::after').content);
    expect(popoverContent, theme + ': hovering help must retain its tooltip').not.toBe('none');
    expect(popoverContent).not.toBe('normal');
    const hovered = await assertStableMembership(page, theme + ', Magnetic Lasso help hover at 1024px');
    expect(hovered.indices).toEqual(narrow.indices);
    expect(hovered.identities).toEqual(narrow.identities);
    expect(hovered.nodeIds).toEqual(narrow.nodeIds);
    await auditMagneticGeometry(page, theme + ', 1024px help hovered');

    await page.mouse.move(1, 1399);
    await resizeAndSettle(page, 1280);
    const wide = await assertStableMembership(page, theme + ', Magnetic Lasso at 1280px');
    expect(wide.nodeIds, theme + ': 1280px resize must preserve Magnetic Lasso row nodes').toEqual(narrow.nodeIds);
    await auditMagneticGeometry(page, theme + ', 1280px More closed');
    if (wide.more) await expect(more).toHaveAttribute('aria-expanded', 'false');
    else await expect(more).toHaveCount(0);

    await resizeAndSettle(page, 1024);
    const narrowAgain = await assertStableMembership(page, theme + ', Magnetic Lasso returns to 1024px');
    expect(narrowAgain.indices, theme + ': 1024px slider membership must be direction independent').toEqual(
      narrow.indices
    );
    expect(narrowAgain.identities, theme + ': 1024px controls must be direction-independent').toEqual(
      narrow.identities
    );
    expect(narrowAgain.nodeIds, theme + ': 1024px row nodes must be direction-independent').toEqual(narrow.nodeIds);
    expect(narrowAgain.more).toBe(narrow.more);
    await auditMagneticGeometry(page, theme + ', returned 1024px More closed');

    await resizeAndSettle(page, 1280);
    const wideAgain = await assertStableMembership(page, theme + ', Magnetic Lasso returns to 1280px');
    expect(wideAgain.indices, theme + ': 1280px slider membership must be direction independent').toEqual(wide.indices);
    expect(wideAgain.identities, theme + ': 1280px controls must be direction-independent').toEqual(wide.identities);
    expect(wideAgain.nodeIds, theme + ': 1280px row nodes must be direction-independent').toEqual(wide.nodeIds);
    expect(wideAgain.more).toBe(wide.more);
    await auditMagneticGeometry(page, theme + ', returned 1280px More closed');
    if (wideAgain.more) await expect(more).toHaveAttribute('aria-expanded', 'false');
    else await expect(more).toHaveCount(0);

    await resizeAndSettle(page, 1420);
    const desktop = await assertStableMembership(page, theme + ', Magnetic Lasso at 1420px');
    expect(desktop.nodeIds, theme + ': 1420px resize must preserve Magnetic Lasso row nodes').toEqual(narrow.nodeIds);
    await auditMagneticGeometry(page, theme + ', 1420px More closed');
    if (desktop.more) await expect(more).toHaveAttribute('aria-expanded', 'false');
    else await expect(more).toHaveCount(0);

    await resizeAndSettle(page, 1600);
    const extraWide = await assertStableMembership(page, theme + ', Magnetic Lasso at 1600px');
    expect(extraWide.nodeIds, theme + ': 1600px resize must preserve Magnetic Lasso row nodes').toEqual(narrow.nodeIds);
    await auditMagneticGeometry(page, theme + ', 1600px More closed');
    if (extraWide.more) await expect(more).toHaveAttribute('aria-expanded', 'false');
    else await expect(more).toHaveCount(0);

    await resizeAndSettle(page, 1420);
    const desktopAgain = await assertStableMembership(page, theme + ', Magnetic Lasso returns to 1420px');
    expect(desktopAgain.more, theme + ': 1420px More membership must be direction independent').toBe(desktop.more);
    expect(desktopAgain.moved, theme + ': 1420px moved count must be direction independent').toBe(desktop.moved);
    expect(desktopAgain.indices, theme + ': 1420px slider membership must be direction independent').toEqual(
      desktop.indices
    );
    expect(desktopAgain.identities, theme + ': 1420px controls must be direction independent').toEqual(
      desktop.identities
    );
    expect(desktopAgain.nodeIds, theme + ': 1420px row nodes must be direction independent').toEqual(desktop.nodeIds);
    await auditMagneticGeometry(page, theme + ', returned 1420px More closed');
    if (desktopAgain.more) await expect(more).toHaveAttribute('aria-expanded', 'false');
    else await expect(more).toHaveCount(0);

    // The 768-1023px tablet band scrolls even for a fine pointer; 1024px stays on desktop More.
    // Cover both edges and an interior width so the tablet policy cannot leak into desktop viewports.
    const deselect = page.getByRole('button', { name: 'Deselect', exact: true });
    for (const width of [1023, 800, 768]) {
      await resizeAndSettle(page, width);
      const tablet = await page.locator(BAR).evaluate((element) => {
        const toolbar = element as HTMLElement;
        return {
          overflowX: getComputedStyle(toolbar).overflowX,
          clientWidth: toolbar.clientWidth,
          scrollWidth: toolbar.scrollWidth,
          documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(tablet.overflowX, theme + ': ' + width + 'px toolbar should use its horizontal scroll policy').toBe(
        'auto'
      );
      expect(
        tablet.scrollWidth,
        theme + ': the ' + width + 'px tablet toolbar should expose its wide row'
      ).toBeGreaterThan(tablet.clientWidth);
      expect(
        tablet.documentOverflow,
        theme + ': ' + width + 'px toolbar scrolling must not overflow the document'
      ).toBeLessThanOrEqual(1);
      await expect(more, theme + ': tablet scrolling should not create a desktop More panel').toHaveCount(0);

      await page.locator(BAR).evaluate((element) => {
        const toolbar = element as HTMLElement;
        toolbar.scrollLeft = toolbar.scrollWidth;
      });
      await expect(
        deselect,
        theme + ': the last pinned action must be reachable by scrolling at ' + width + 'px'
      ).toBeInViewport();
    }
  });
}

test.describe('coarse-pointer options bar scrolling', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 1200, height: 900 } });

  for (const width of [1024, 1200]) {
    test(`scrolls overflow without a More panel at ${width}px`, async ({ page }) => {
      await openBlankDocument(page, 'light', width);
      await chooseQuickSelection(page);

      const pointer = await page.evaluate(() => ({
        coarse: window.matchMedia('(pointer: coarse)').matches,
        fineHover: window.matchMedia('(pointer: fine) and (hover: hover)').matches,
      }));
      expect(pointer.coarse, 'the emulated primary pointer is actually coarse').toBe(true);
      expect(pointer.fineHover, 'the app desktop-More query is not active').toBe(false);

      const bar = page.locator(BAR);
      // Keep the viewport above the 768-1023px tablet band; constrain only this bar to create deterministic overflow.
      await bar.evaluate((element) => {
        const toolbar = element as HTMLElement;
        toolbar.style.width = '320px';
        toolbar.style.maxWidth = '320px';
        toolbar.style.minWidth = '0';
        toolbar.style.flex = '0 0 320px';
      });
      await expect.poll(async () => bar.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);

      const metrics = await bar.evaluate((element) => {
        const toolbar = element as HTMLElement;
        return {
          overflowX: getComputedStyle(toolbar).overflowX,
          clientWidth: toolbar.clientWidth,
          scrollWidth: toolbar.scrollWidth,
          scrollLeft: toolbar.scrollLeft,
        };
      });
      expect(metrics.overflowX).toBe('auto');
      expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
      await expect(page.getByRole('button', { name: 'More options' })).toHaveCount(0);
      await expect(bar.locator('[data-bar-overflow]')).toHaveCount(0);

      const modeControl = page.locator('#quick-selection-mode');
      await expect(modeControl).toBeEnabled();
      const geometry = () =>
        modeControl.evaluate((element) => {
          const toolbar = element.closest<HTMLElement>('[data-chrome="options"]');
          if (!toolbar) return { belongsToBar: false, inside: false, clippedRight: false, width: 0 };
          const controlBounds = element.getBoundingClientRect();
          const toolbarBounds = toolbar.getBoundingClientRect();
          const left = toolbarBounds.left + toolbar.clientLeft;
          const right = left + toolbar.clientWidth;
          return {
            belongsToBar: true,
            inside: controlBounds.left >= left - 1 && controlBounds.right <= right + 1,
            clippedRight: controlBounds.right > right + 1,
            width: controlBounds.width,
          };
        });
      const initial = await geometry();
      expect(initial.belongsToBar).toBe(true);
      expect(initial.inside, 'the enabled mode control starts outside the visible scrollport').toBe(false);
      expect(initial.clippedRight, 'the enabled mode control is clipped on the scrollport right edge').toBe(true);
      expect(initial.width).toBeLessThanOrEqual(metrics.clientWidth);

      await modeControl.evaluate((element) => {
        const toolbar = element.closest<HTMLElement>('[data-chrome="options"]');
        if (!toolbar) throw new Error('Quick Selection mode control left the options bar');
        const controlRight = element.getBoundingClientRect().right;
        const scrollportRight = toolbar.getBoundingClientRect().left + toolbar.clientLeft + toolbar.clientWidth;
        toolbar.scrollLeft += Math.max(0, controlRight - scrollportRight) + 1;
      });
      await expect.poll(async () => bar.evaluate((element) => element.scrollLeft)).toBeGreaterThan(metrics.scrollLeft);
      await expect.poll(async () => (await geometry()).inside).toBe(true);
    });
  }
});
