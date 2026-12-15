import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { PAINT_TOOLS_TEST_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';
import { toolbarMap, type ToolbarTool } from '../toolbar-mapping.ts';
import { isVisibleTool } from './helpers/experimental-tools';

/**
 * The fit's own contract, measured in a browser: the rendered grid fits the space it has, and
 * what it leaves behind is too short to hold another tile.
 *
 * This file exists because the first version of the fit did not honour its own rule and nothing
 * could see it. The section separator was measured from a `<ul>`'s border-box `top`, which puts
 * the separator's own `padding-top` and `border-top` INSIDE the box — so the measurement returned
 * the margin alone, which here is exactly the 6px row gap, the `between > 0` guard discarded it,
 * and `sectionBreakHeight` was 0 in every reachable state. The planner charged 6px per boundary
 * where the DOM costs 13. The 16-row rail was modelled as 794px and measured 822px, the rendered
 * content exceeded `0.8 x slot` at six of seventeen window heights (by up to 20.8px), and no test
 * failed — the 20% headroom is a margin, not a slack, and a rule stated as a bound has to be
 * measured against.
 *
 * **THE RULE IS NOW "FILL THE SLOT", and the second assertion is the one that says so.** The
 * budget was 80% of the slot, on the stated grounds that the remaining fifth was headroom against
 * a window drag. Rows are accepted whole, so the tile count is a step function of the height
 * either way: the fraction moved the steps, it never widened them, and what it bought was a fifth
 * of the rail left empty with tools the user is looking for sitting one row further down inside
 * the three-dots tile. So `free < one row plus its gap` is asserted at EVERY height, and it is the
 * assertion that fails under the old rule — at every single one of them, which is what a
 * systematic waste looks like from the outside.
 *
 * jsdom cannot catch any of that: `getBoundingClientRect` is zero for every box there and
 * `getComputedStyle().rowGap` is empty, so the whole pipeline reads "unmeasurable" and the planner
 * correctly shows everything. A rule about height needs a browser.
 *
 * The other half is the two-column rail, where a collapse once produced a three-dots tile holding
 * an empty group: no `aria-haspopup`, no menu on right-click, and a `TypeError` on a plain click
 * (`tool.figure` off `undefined`). Every spec here and in `toolbar-overflow.spec.ts` used to run at
 * a height where the default one column collapsed, so nothing caught it. `both layouts collapse and
 * stay reachable` is the tripwire.
 */

const ALL_TOOLS: readonly ToolbarTool[] = (toolbarMap.flat(2) as ToolbarTool[]).filter(isVisibleTool);
const ALL_GROUPS: readonly { name: string; tools: readonly ToolbarTool[] }[] = toolbarMap.flatMap((section) =>
  section.flatMap((group) => {
    const tools = (group as readonly ToolbarTool[]).filter(isVisibleTool);
    return tools[0] ? [{ name: tools[0].name, tools }] : [];
  })
);

type FirstToolbarFrame = {
  slotHeight: number;
  firstGroupDisplay: string;
  overflowListDisplay: string;
  overflowTileVisible: boolean;
  allVisibleTilesFit: boolean;
};

type FirstToolbarFrameWindow = Window & { __firstToolbarFrame?: FirstToolbarFrame | null };

/**
 * Window heights spanning "everything fits" to "almost nothing fits".
 *
 * The ends matter as much as the middle. 1400 is the tall end of the sweep. The current toolbar
 * map has eighteen groups across four sections (7, 1, 7, 3). The full grid is 915px: 18 tiles of
 * 44px, 17 row gaps of 6px, and 3 section boundaries of 13px (6 gap + 7 separator). The slot is
 * the window height minus 235px of fixed chrome, so 1150px is the shortest window that shows all
 * eighteen tiles with no overflow tile. From 1100px down the rail collapses.
 *
 * The list brackets every collapse boundary for the one-column rail. Each adjacent pair straddles
 * a row boundary so the sweep can verify the step function. The heights are derived from the
 * measured chrome offset (235px) and the per-row costs: 50px within a section, 57px at a section
 * boundary (50 + 7 separator).
 *
 * The degenerate band (zero tool tiles, only the three-dots tile) begins at 328px window height
 * (93px slot). The sweep reaches 320px to enter it and 300px to stay in it.
 */
const HEIGHTS = [
  1400, 1300, 1200, 1150, 1100, 1068, 1037, 1036, 1018, 955, 905, 855, 805, 755, 705, 642, 579, 529, 479, 429, 379, 329,
  320, 300,
] as const;

type Measured = {
  slotHeight: number;
  toolsChrome: number;
  available: number;
  /** The app's budget, derived here from the same slot rather than read from the app. */
  budget: number;
  contentHeight: number;
  /** Content minus the available height. Positive means the rail broke its own rule. */
  over: number;
  /** The available height the grid did NOT use. */
  free: number;
  tileHeight: number;
  rowGap: number;
  sectionBreakHeight: number;
  /** Extra height needed to reveal the next collapsed row, measured from its actual section. */
  nextRowCost: number;
  /** Tool tiles only — the three-dots tile is counted separately. */
  toolCount: number;
  tileCount: number;
  hasOverflowTile: boolean;
  isSingleColumn: boolean;
};

const measure = (page: Page): Promise<Measured | null> =>
  page.evaluate((): Measured | null => {
    const slot = document.querySelector('[data-testid="left-toolbar-slot"]') as HTMLElement | null;
    const tools = document.querySelector('[data-testid="left-toolbar-tools"]') as HTMLElement | null;
    if (!slot || !tools) return null;
    const style = getComputedStyle(tools);
    const len = (v: string) => {
      const n = Number.parseFloat(v);
      return Number.isFinite(n) ? n : 0;
    };
    const toolsChrome =
      len(style.paddingTop) + len(style.paddingBottom) + len(style.borderTopWidth) + len(style.borderBottomWidth);
    const available = slot.getBoundingClientRect().height - toolsChrome;

    const lists = [...tools.querySelectorAll<HTMLElement>(':scope > ul')];
    const sectionLists = lists.filter((list) => !list.hasAttribute('data-toolbar-fit-overflow-list'));
    const visibleLists = lists.filter(
      (list) =>
        getComputedStyle(list).display !== 'none' &&
        [...list.querySelectorAll<HTMLElement>('[data-toolbar-tile]')].some(
          (tile) => tile.getBoundingClientRect().height > 0
        )
    );
    const firstTile = visibleLists[0]?.querySelector<HTMLElement>('[data-toolbar-tile]') ?? null;
    const lastList = visibleLists[visibleLists.length - 1] ?? null;
    // From the top of the first visible tile to the bottom of the last visible list: the grid
    // as the user sees it, including the separately rendered overflow row.
    const contentHeight =
      firstTile && lastList ? lastList.getBoundingClientRect().bottom - firstTile.getBoundingClientRect().top : 0;

    // The separator the same way the app measures it: the distance from the previous list's
    // bottom to this section's FIRST TILE, minus the row gap. Read independently here so the
    // assertion is not the app agreeing with itself.
    const rowGap = sectionLists.length > 0 ? len(getComputedStyle(sectionLists[0]).rowGap) : 0;
    let sectionBreakHeight = 0;
    const visibleSectionLists = sectionLists.filter((list) => getComputedStyle(list).display !== 'none');
    for (let i = 1; i < visibleSectionLists.length; i += 1) {
      const tile = visibleSectionLists[i].querySelector<HTMLElement>('[data-toolbar-tile]');
      let previous = i - 1;
      while (previous >= 0 && visibleSectionLists[previous].childElementCount === 0) previous -= 1;
      if (!tile || previous < 0) continue;
      const between =
        tile.getBoundingClientRect().top - visibleSectionLists[previous].getBoundingClientRect().bottom - rowGap;
      if (between > 0) {
        sectionBreakHeight = between;
        break;
      }
    }

    const firstToggle = document.querySelector('[data-testid="toolbar-layout-toggle"]');
    const tiles = [...tools.querySelectorAll<HTMLElement>('[data-toolbar-tile]')].filter(
      (tile) => tile.getBoundingClientRect().height > 0
    );
    const tileHeight = tiles[0]?.getBoundingClientRect().height ?? 0;
    const groups = [...tools.querySelectorAll<HTMLElement>('[data-toolbar-fit-key]')];
    const visibleGroups = groups.filter((group) => group.getBoundingClientRect().height > 0);
    const lastVisibleGroup = visibleGroups.at(-1) ?? null;
    const nextCollapsedGroup = groups.find((group) => group.getBoundingClientRect().height === 0) ?? null;
    const previousGroupSection = lastVisibleGroup?.closest<HTMLElement>('ul[data-toolbar-fit-section]') ?? null;
    const nextGroupSection = nextCollapsedGroup?.closest<HTMLElement>('ul[data-toolbar-fit-section]') ?? null;
    const nextSectionBreak =
      previousGroupSection !== null && nextGroupSection !== null && previousGroupSection !== nextGroupSection
        ? Math.max(
            0,
            len(getComputedStyle(nextGroupSection).marginTop) +
              len(getComputedStyle(nextGroupSection).borderTopWidth) +
              len(getComputedStyle(nextGroupSection).paddingTop) -
              rowGap
          )
        : 0;
    const nextRowCost =
      nextCollapsedGroup === null
        ? 0
        : visibleGroups.length === 0
          ? tileHeight + rowGap
          : tileHeight + rowGap + nextSectionBreak;
    return {
      slotHeight: slot.getBoundingClientRect().height,
      toolsChrome,
      available,
      // The app FLOORS this, and the floor is reproduced here rather than trusted, so the
      // comparison is against a number this file derived from the DOM on its own.
      budget: Math.floor(available),
      contentHeight,
      over: contentHeight - available,
      free: available - contentHeight,
      tileHeight,
      rowGap,
      sectionBreakHeight,
      nextRowCost,
      toolCount: tiles.filter((tile) => tile.dataset.testid?.startsWith('tool-button-')).length,
      tileCount: tiles.length,
      hasOverflowTile: (() => {
        const overflow = tools.querySelector<HTMLElement>('[data-testid="tool-overflow-tile"]');
        return overflow !== null && overflow.getBoundingClientRect().height > 0;
      })(),
      isSingleColumn: firstToggle === null || firstToggle.getAttribute('aria-pressed') === 'true',
    };
  });

async function open(page: Page, height: number) {
  await page.setViewportSize({ width: 1280, height });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTestId('left-toolbar-tools')).toBeVisible();
}

/** Wait for the fit to have re-measured, which a `ResizeObserver` does a frame after layout. */
const settled = async (page: Page): Promise<Measured> => {
  await expect
    .poll(async () => (await measure(page))?.slotHeight ?? -1, { timeout: 5000, message: 'the rail never measured' })
    .toBeGreaterThan(0);
  const m = await measure(page);
  if (m === null) throw new Error('the rail did not render');
  return m;
};

const prefersTwoColumns = async (page: Page) => {
  const toggle = page.getByTestId('toolbar-layout-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-pressed')) !== 'false') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  // Polled, because the fit re-measures through a ResizeObserver and the layout is a frame
  // behind the click. A one-shot read fails on a window that is about to be correct.
  await expect.poll(async () => await page.locator('[data-toolbar-tile]').first().isVisible()).toBe(true);
};

const row = (m: Measured) =>
  `slot=${m.slotHeight.toFixed(0)} avail=${m.available.toFixed(0)} budget=${m.budget.toFixed(0)} ` +
  `content=${m.contentHeight.toFixed(0)} over=${m.over.toFixed(1)} free=${m.free.toFixed(0)} tile=${m.tileHeight} gap=${m.rowGap} ` +
  `sep=${m.sectionBreakHeight} next=${m.nextRowCost} tools=${m.toolCount}/${ALL_GROUPS.length} overflow=${m.hasOverflowTile ? 'Y' : 'n'}`;

test.describe('Toolbar fit', () => {
  test('the first constrained frame already fits the toolbar rail', async ({ page }) => {
    await page.addInitScript(() => {
      const probeWindow = window as FirstToolbarFrameWindow;
      probeWindow.__firstToolbarFrame = null;
      const observer = new MutationObserver(() => {
        const slot = document.querySelector<HTMLElement>('[data-testid="left-toolbar-slot"]');
        const tools = document.querySelector<HTMLElement>('[data-testid="left-toolbar-tools"]');
        const firstGroup = tools?.querySelector<HTMLElement>('[data-toolbar-fit-key]');
        const overflowList = tools?.querySelector<HTMLElement>('[data-toolbar-fit-overflow-list]');
        if (!slot || !tools || !firstGroup || !overflowList) return;

        observer.disconnect();
        requestAnimationFrame(() => {
          const slotRect = slot.getBoundingClientRect();
          const overflowTile = overflowList.querySelector<HTMLElement>('[data-testid="tool-overflow-tile"]');
          const visibleTiles = [...tools.querySelectorAll<HTMLElement>('[data-toolbar-tile]')].filter(
            (tile) => tile.getBoundingClientRect().height > 0
          );
          probeWindow.__firstToolbarFrame = {
            slotHeight: slotRect.height,
            firstGroupDisplay: getComputedStyle(firstGroup).display,
            overflowListDisplay: getComputedStyle(overflowList).display,
            overflowTileVisible: overflowTile !== null && overflowTile.getBoundingClientRect().height > 0,
            allVisibleTilesFit: visibleTiles.every((tile) => {
              const rect = tile.getBoundingClientRect();
              return rect.top >= slotRect.top && rect.bottom <= slotRect.bottom;
            }),
          };
        });
      });
      observer.observe(document, { childList: true, subtree: true });
    });

    await open(page, 320);
    await expect
      .poll(() => page.evaluate(() => (window as FirstToolbarFrameWindow).__firstToolbarFrame ?? null))
      .not.toBeNull();
    const firstFrame = await page.evaluate(() => (window as FirstToolbarFrameWindow).__firstToolbarFrame ?? null);
    if (firstFrame === null) throw new Error('the initial toolbar frame was not captured');
    expect(firstFrame.slotHeight, 'the viewport constrained the initial rail').toBeLessThan(93);
    expect(firstFrame.firstGroupDisplay, 'CSS hides the first tool group in the initial constrained frame').toBe(
      'none'
    );
    expect(firstFrame.overflowListDisplay, 'CSS shows the overflow list in the initial constrained frame').toBe('grid');
    expect(firstFrame.overflowTileVisible, 'the overflow tile itself is visible in the initial constrained frame').toBe(
      true
    );
    expect(firstFrame.allVisibleTilesFit, 'every visible tool tile stays inside the first-frame rail slot').toBe(true);
  });

  test('CSS responds to a constrained slot before React receives its resize notification', async ({ page }) => {
    await open(page, 720);

    const fit = await page.evaluate(() => {
      const slot = document.querySelector<HTMLElement>('[data-testid="left-toolbar-slot"]');
      const tools = document.querySelector<HTMLElement>('[data-testid="left-toolbar-tools"]');
      const firstGroup = tools?.querySelector<HTMLElement>('[data-toolbar-fit-key]');
      const overflowList = tools?.querySelector<HTMLElement>('[data-toolbar-fit-overflow-list]');
      const firstButton = firstGroup?.querySelector<HTMLButtonElement>('[data-toolbar-tile]');
      if (!slot || !firstGroup || !overflowList || !firstButton) {
        throw new Error('The toolbar fit probe could not find its rendered controls');
      }

      slot.style.flex = 'none';
      slot.style.height = '50px';
      return {
        firstGroupDisplay: getComputedStyle(firstGroup).display,
        overflowListDisplay: getComputedStyle(overflowList).display,
        firstButtonPlan: firstButton.dataset.toolbarFitPlanVisible,
      };
    });

    expect(fit.firstGroupDisplay, 'the CSS query hides the group at the short height').toBe('none');
    expect(fit.overflowListDisplay, 'CSS reveals the overflow tile without a React render').toBe('grid');
    expect(fit.firstButtonPlan, 'React still has the previous tall-rail plan').toBe('true');
  });

  test('the rail fits at the initial viewport before any resize', async ({ page }) => {
    // `open` sets this viewport before navigation. The first measured rail is therefore the
    // one mounted into the constrained slot; this test never resizes a toolbar after load.
    await open(page, 720);

    const fit = await measure(page);
    expect(fit, 'the toolbar is measured on its initial viewport').not.toBeNull();
    if (fit === null) throw new Error('The initial toolbar did not render');

    expect(fit.isSingleColumn, 'the initial fit uses the default one-column rail').toBe(true);
    expect(fit.hasOverflowTile, 'the short initial slot exposes the overflow tile').toBe(true);
    expect(fit.toolCount, 'the initial slot collapses at least one tool group').toBeLessThan(ALL_GROUPS.length);
    expect(fit.over, 'the initial rendered grid stays within its slot').toBeLessThanOrEqual(0);
    expect(fit.nextRowCost, 'the next collapsed row has a measurable cost').toBeGreaterThan(0);
    expect(fit.free, 'the initial fit leaves less room than the next actual row costs').toBeLessThan(fit.nextRowCost);

    const fitStyles = await page.locator('style[data-toolbar-fit-styles]').textContent();
    expect(fitStyles, 'the initial rail installed its container-query fit rules').toContain('@container');
  });

  test('selects a collapsed tool through More Tools while its hidden button remains mounted', async ({ page }) => {
    await open(page, 600);
    const layoutToggle = page.getByTestId('toolbar-layout-toggle');
    await expect(layoutToggle).toBeVisible();
    if ((await layoutToggle.getAttribute('aria-pressed')) !== 'true') await layoutToggle.click();
    await expect(layoutToggle).toHaveAttribute('aria-pressed', 'true');

    const hiddenSmudgeButton = page.getByTestId('tool-button-smudge');
    await expect(hiddenSmudgeButton).toHaveCount(1);
    await expect(hiddenSmudgeButton).toBeHidden();
    await expect(page.getByTestId('tool-overflow-tile')).toBeVisible();

    await clickToolButton(page, 'smudge');

    await expectToolSelected(page, 'smudge');
    await expect(page.getByRole('region', { name: 'smudge tool options', exact: true })).toBeVisible();
    await expect(hiddenSmudgeButton).toHaveCount(1);
    await expect(hiddenSmudgeButton).toBeHidden();
  });

  test('the rendered grid fits its slot, and leaves less than a row behind, at every window height', async ({
    page,
  }) => {
    test.setTimeout(PAINT_TOOLS_TEST_TIMEOUT_MS);
    const degenerate: string[] = [];
    const rows: string[] = [];

    for (const height of HEIGHTS) {
      await open(page, height);
      const m = await settled(page);

      // THE DEGENERATE BAND, found STRUCTURALLY rather than by re-deriving the fit's own
      // arithmetic. The old test recognised it as `budget < tile`, which is not the same
      // condition: the plan gives up on tool rows once the budget cannot hold a row AND the
      // three-dots tile's row, so the band is `tile + gap + tile` wide and the old test
      // under-reported it at every height in it. `one tool tile and the three-dots tile` is the
      // state itself, with no arithmetic in it that could drift.
      if (m.hasOverflowTile && m.toolCount === 0) {
        degenerate.push(`H=${height} (slot ${m.slotHeight.toFixed(0)} holds one tile of ${m.tileHeight})`);
        expect(m.hasOverflowTile, `H=${height}: the one reachable tile must be the three-dots tile`).toBe(true);
        expect(
          m.nextRowCost,
          `H=${height}: the first tool row has a measurable incremental cost — ${row(m)}`
        ).toBeGreaterThan(0);
        expect(m.free, `H=${height}: no room remains for the first tool row — ${row(m)}`).toBeLessThan(m.nextRowCost);
        continue;
      }

      expect(m.over, `H=${height} the grid overflowed its own budget — ${row(m)}`).toBeLessThanOrEqual(0);
      // AND IT IS NOT SHORT-CHANGED. Whatever the rail does not use must be too short for the
      // next collapsed row at its actual section boundary. Under the old 80% budget this failed
      // at every height on this list. Once every group has a tile, the leftover is not waste —
      // there is nothing left to put in it, and a rail that padded itself out would be lying.
      if (m.toolCount < ALL_GROUPS.length) {
        expect(m.nextRowCost, `H=${height} the next collapsed row has a measurable cost — ${row(m)}`).toBeGreaterThan(
          0
        );
        expect(
          m.free,
          `H=${height} left ${m.free.toFixed(0)}px of the slot empty, which is more than a row — ${row(m)}`
        ).toBeLessThan(m.nextRowCost);
      }
      rows.push(`H=${String(height).padStart(4)} ${row(m)}`);
    }

    // Non-vacuity, and the reason the numbers in AGENTS.md are trustworthy. If the measurement
    // pipeline read nothing, `rowGap` and `sectionBreakHeight` would both be 0 and every
    // `over` would be ≤ 0 for the wrong reason — which is exactly how the separator bug
    // survived: the rule was unenforced and the shortfall hid inside the 20% headroom.
    const any = rows.find((line) => line.includes('H=1400')) ?? rows[0];
    expect(any, 'the sweep measured something').toBeDefined();
    expect(any, 'the tile height is read from the DOM, not from a constant').toContain('tile=44');
    expect(any, 'the row gap is read from computed style').toContain('gap=6');
    // The separator is the one the bug zeroed out. It is `mt-1.5 border-t pt-1.5` (13px) minus
    // the 6px gap, so 7 is the only correct reading; 0 is the bug this file exists to catch.
    expect(any, 'the section separator is measured, not silently zero').toContain('sep=7');
    // And the tall end must really show everything, or the sweep never tested the full grid.
    expect(any, 'H=1400 is the height at which nothing collapses').toContain('overflow=n');
    expect(any, 'and it shows every group').toContain(`tools=${ALL_GROUPS.length}/${ALL_GROUPS.length}`);
    // The upper collapse band is measured rather than assumed: the current map has eighteen
    // groups, so the overflow tile is already needed at these adjacent heights.
    expect(
      rows.find((line) => line.startsWith('H=1037')),
      '1037 is measured in the upper collapse band'
    ).toContain('overflow=Y');
    expect(
      rows.find((line) => line.startsWith('H=1036')),
      '1036 is measured next to the upper collapse band'
    ).toContain('overflow=Y');

    // Printed so the next agent can re-derive the figures in this file without re-measuring.
    console.log(`TOOLBAR FIT (one column)\n${rows.join('\n')}\ndegenerate: ${degenerate.join(', ') || 'none'}`);
    expect(degenerate.length, 'the degenerate band is a narrow edge, not most of the sweep').toBeLessThanOrEqual(3);
  });

  test('the count follows the window, and only the count that fits is ever shown', async ({ page }) => {
    // THE RESIZE PATH, on one loaded page rather than on seventeen reloads, because the claim
    // is about a window being dragged: every step below is a `setViewportSize` on a live rail,
    // which is the only way the `ResizeObserver` path is the thing under test.
    //
    // Two properties, and the second is the load-bearing one:
    //
    //  1. the count never decreases as the window grows. A collapse that dropped from the middle
    //     would move tools out from under a cursor already on its way to one of them, and the
    //     fit is only allowed to take a SUFFIX;
    //  2. the count is MAXIMAL at every height — the rendered grid leaves less than a row of
    //     the slot empty. This is the property a window drag could not have had before: the
    //     count was recomputed on every frame and settled, after the drag, on the right answer,
    //     so a per-height assertion is what says the fit was right WHILE the user was dragging
    //     rather than only afterwards.
    test.setTimeout(PAINT_TOOLS_TEST_TIMEOUT_MS);
    await open(page, 1400);

    const steps: { height: number; tools: number; free: number }[] = [];
    let previousTools = ALL_GROUPS.length;

    for (let height = 1400; height >= 300; height -= 20) {
      await page.setViewportSize({ width: 1280, height });
      // Polled on the property itself rather than on a fixed delay: a settle that waits for
      // "some measurement" would accept the previous height's answer, and one that waits for a
      // frame is a race on a loaded CI machine. Under the old rule this poll never becomes true.
      await expect
        .poll(
          async () => {
            const m = await measure(page);
            if (m === null || m.over > 0) return false;
            // A rail showing every group has nothing left to fill the slot with, so the
            // maximality claim only applies while a collapse is in play.
            return m.toolCount >= ALL_GROUPS.length || (m.nextRowCost > 0 && m.free < m.nextRowCost);
          },
          { timeout: 3000, message: `H=${height}: the rail never filled its slot` }
        )
        .toBe(true);

      const m = await measure(page);
      if (m === null) throw new Error(`H=${height}: the rail did not render`);
      expect(m.toolCount, `H=${height} lost a tile while the window was still shrinking`).toBeLessThanOrEqual(
        previousTools
      );
      previousTools = m.toolCount;
      steps.push({ height, tools: m.toolCount, free: m.free });
    }

    // And the far end really is a degenerate rail, so the sweep covered the whole range rather
    // than thirty heights of the same state.
    const counts = steps.map((step) => step.tools);
    expect(counts[0], 'the tallest window in the sweep shows every group').toBe(ALL_GROUPS.length);
    expect(counts[counts.length - 1], 'the shortest shows no tool tile at all, only the three-dots').toBe(0);
    // The sweep spans the WHOLE range, which is what makes the two properties above evidence
    // about a drag rather than about one height: a rail that pinned its count would satisfy
    // both of them at every step.
    //
    // Eighteen groups means the count takes values 18, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0
    // (seventeen is unreachable: seventeen tools plus the three-dots tile IS the full eighteen-row
    // grid, so no budget produces seventeen). That is eighteen distinct values across the sweep.
    expect(new Set(counts).size, `the count took ${new Set(counts).size} values: ${counts.join(',')}`).toBe(
      ALL_GROUPS.length
    );
    expect(counts.includes(ALL_GROUPS.length - 1), 'and 17 is unreachable, not merely unsampled').toBe(false);
    // And no 20px of window moves it by more than one tile. Row boundaries are 50px apart within a
    // section and 57px at a section boundary, so a step that dropped two would mean the fit had
    // decided something other than geometry — which is what a separator that reads 0 on one layout
    // and 7 on the next does, and that was exactly the §97 defect, with a 7px band to hide in.
    //
    // There is exactly one legal exception, the one above: the step off "everything" goes to
    // sixteen, because seventeen plus the three-dots tile is the full grid and so no budget
    // produces seventeen at all. Every other step is one boundary or none.
    const skips = steps.flatMap((step, index) => {
      if (index === 0) return [];
      const drop = counts[index - 1] - counts[index];
      if (drop <= 1) return [];
      const documented =
        drop === 2 && counts[index - 1] === ALL_GROUPS.length && counts[index] === ALL_GROUPS.length - 2;
      return documented ? [] : [`H=${step.height}: ${counts[index - 1]} -> ${counts[index]}`];
    });
    expect(skips, `a 20px step dropped more than one tile — ${counts.join(',')}`).toEqual([]);
  });

  // ONE TEST PER (layout, height), where this was ONE test over all ten. The two-column rail is
  // what this file is really a tripwire for: `toolbarSlots` minted `two-column-N` keys there while
  // the three-dots flyout asked about `section-group` keys, so a collapse matched nothing and the
  // tile came out holding an empty group.
  //
  // TEN combinations inside one test meant ten full app loads against ONE 30s budget, so the test
  // could lose on Playwright's default while every assertion in it was far inside its own — which is
  // what TEST-FLAKES.md §13 recorded, and only under CPU contention. Splitting is the structural
  // answer and it is free: Playwright's budget is PER TEST, so ten tests give ten budgets, and the
  // work is unchanged because each test still gets its own fresh page from `open()`. It is also the
  // better report, because a red run now names the layout and the height instead of leaving the
  // reader to infer both from one failure.
  //
  // WHAT WAS NOT DONE, and it is the obvious first idea: the ten loads are not shareable. The fit
  // is re-planned asynchronously, and this test reads the rail ONCE — `hasOverflowTile` below is a
  // single `count()` immediately after `open()` or after the layout toggle — so a measurement taken
  // against the previous height's plan is a false reading rather than a slow one. `settled` above
  // is the fix for that, and it is a poll on the property, not a delay; the resize sweep uses it
  // because its subject IS the resize path. Navigating once and `setViewportSize`-ing through the
  // other nine would replace ten trustworthy readings with one. So the multiplication can only be
  // removed from the BUDGET, not from the work. No `test.setTimeout` was added anywhere.
  //
  // The heights are the ones where each layout actually folds something, which changed when
  // the budget stopped being 80%: a two-column grid is 394px of tiles and fits whole from a
  // 700px window up, so 720 and 900 are a no-collapse control here and 600 and 500 are not.
  for (const twoColumns of [false, true]) {
    for (const height of [1400, 900, 720, 600, 500]) {
      const label = `${twoColumns ? 'two' : 'one'}-col H=${height}`;
      test(`both layouts collapse and stay reachable — ${label}`, async ({ page }) => {
        await open(page, height);
        test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
        if (twoColumns) await prefersTwoColumns(page);
        else {
          const toggle = page.getByTestId('toolbar-layout-toggle');
          if ((await toggle.count()) && (await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
        }

        // A collapse has to have happened for the rest to mean anything, and one of the two
        // layouts at one height is the only place all fifteen groups fit.
        const hasOverflowTile = await page.getByTestId('tool-overflow-tile').isVisible();

        // REACHABILITY, per tool: a tile or the three-dots entry, never neither, never both.
        //
        // The menu stays OPEN for the partition. It was closed before this loop in the first
        // version, and `getByTestId` on a menu item in an unmounted overlay counts zero without
        // failing — so every collapsed tool read as "in neither" and the test failed on a rail
        // that was entirely correct. A locator that reports absence is only evidence of absence
        // when the thing it names is on the page.
        if (hasOverflowTile) {
          await page.getByTestId('tool-overflow-tile').click({ button: 'right' });
          await expect(page.getByTestId('tool-flyout-overflow')).toBeVisible();
          // The empty-group bug showed up here: no `aria-haspopup`, no menu, and a TypeError on
          // a plain click. Both are asserted, because both were real.
          await expect(
            page.getByTestId('tool-overflow-tile'),
            `${label}: the tile must advertise a flyout`
          ).toHaveAttribute('aria-haspopup', 'menu');
          await expect
            .poll(
              async () => await page.getByTestId('tool-flyout-overflow').locator('[role="menuitemradio"]').count(),
              { message: `${label}: the three-dots menu must list the collapsed tools` }
            )
            .toBeGreaterThan(0);

          for (const group of ALL_GROUPS) {
            const hasTile = await page.getByTestId(`tool-button-${group.name}`).isVisible();
            for (const tool of group.tools) {
              const inMenu = (await page.getByTestId(`tool-flyout-item-${tool.name}-${slug(tool)}`).count()) > 0;
              expect(hasTile !== inMenu, `${label}: ${tool.name} tile=${hasTile} three-dots=${inMenu}`).toBe(true);
            }
          }

          const inMenu = await page.getByTestId('tool-flyout-overflow').locator('[role="menuitemradio"]').count();
          let toolsOnTiles = 0;
          for (const group of ALL_GROUPS) {
            if (await page.getByTestId(`tool-button-${group.name}`).isVisible()) toolsOnTiles += group.tools.length;
          }
          expect(toolsOnTiles + inMenu, `${label}: tools accounted for`).toBe(ALL_TOOLS.length);
          await page.keyboard.press('Escape');
        } else {
          // Nothing collapsed, so every group has a tile of its own and every tool is reachable
          // through it. Still asserted, because "no collapse" must not become "no tiles".
          for (const group of ALL_GROUPS) {
            expect(
              await page.getByTestId(`tool-button-${group.name}`).isVisible(),
              `${label}: ${group.name} must have a tile when nothing collapsed`
            ).toBe(true);
          }
        }

        expect(
          await page.locator('[data-testid^="tool-button-"]:visible').count(),
          `${label}: a rail with no tile at all is not a layout`
        ).toBeGreaterThan(0);

        // And the crash the two-column bug produced: a plain click on a tile holding an empty
        // group read `tool.figure` off `undefined`. An uncaught page error is the only witness.
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(String(error)));
        if (hasOverflowTile) await page.getByTestId('tool-overflow-tile').click();
        expect(pageErrors, `${label}: clicking the three-dots tile must not throw`).toEqual([]);
      });
    }
  }
});

/** The app's slug rule, restated: a label becomes a run of non-alphanumerics as one dash. */
const slug = (tool: ToolbarTool) => tool.label.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
