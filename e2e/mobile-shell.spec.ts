import { expect, type Page, test } from './fixtures/extended-test';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { DEFAULT_TEST_TIMEOUT_MS, SEARCH_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * Below 768 CSS pixels the mobile chrome is shown and the desktop chrome is hidden —
 * `MobileShell` stays MOUNTED at every width and is hidden with `md:hidden`, so nothing is
 * torn down at the boundary. `MOBILE_MEDIA_QUERY` states that boundary as `(width < 768px)`
 * so the JS check and the query Tailwind emits are the same string. 390x844 is the
 * reference phone size, well clear of the boundary, so a test cannot drift into the tablet
 * band by rounding.
 */
test.use({ viewport: { width: 390, height: 844 } });

const mobileHeader = (page: Page) => page.getByTestId('mobile-header');
const bottomBar = (page: Page) => page.getByTestId('mobile-bottom-bar');

test.describe('Mobile shell', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    // The desktop chrome is hidden rather than unmounted below `md`, so the absence of the
    // left rail is a statement about the stylesheet, not about React having torn it down.
    await expect(page.getByTestId('left-sidebar')).toBeHidden();
    await expect(mobileHeader(page)).toBeVisible();
  });

  test('the shell replaces the desktop chrome, and hides the footer with the rest of it', async ({ page }) => {
    // The shell's own contract: it renders no canvas of its own, so `Main` is still the one
    // drawing. Below md the footer is hidden unless a command's refusal is in it (PEWORK-1347),
    // and its dimensions readout stays hidden either way, so a phone cannot see it
    // — and asserting its text while it is `display: none` would pass on content no user
    // can reach, which is why the assertion is that it is hidden.
    await expect(getWorkspaceCanvas(page), 'the canvas is the desktop Main, still mounted').toBeVisible();
    await expect(bottomBar(page)).toBeVisible();
    await expect(page.locator('footer'), 'with no refusal to show, the footer is hidden below md').toBeHidden();
  });

  test('the bottom bar selects a tool, and marks exactly the active group', async ({ page }) => {
    const options = page.getByTestId('mobile-tool-options-toggle');
    await expect(options, 'no options panel over the canvas on first paint').toHaveAttribute('aria-expanded', 'false');

    // A group tile is one button whose `aria-pressed` is computed from the whole group, so
    // pressing it and reading it back is the shell's own contract rather than a class name.
    // The tile's accessible name is its group's FIRST tool label, while the caption on the
    // tile is the primary's label with the ` Tool` suffix stripped. Reading the name rather
    // than the text is what keeps this a statement about the group and not about the caption.
    const drawTile = bottomBar(page).getByRole('button', { name: 'Draw Tool' });
    await drawTile.click();
    await expect(drawTile).toHaveAttribute('aria-pressed', 'true');
    // The options panel belongs to the tool, and it only opens when it is asked for: a tile
    // selecting its own tool is a different concern, and conflating them was the bug the
    // source comment on the toggle records.
    await expect(options).toHaveAttribute('aria-expanded', 'false');

    const moveTile = bottomBar(page).getByRole('button', { name: 'Move Tool' });
    await expect(moveTile, 'only one group is active at a time').toHaveAttribute('aria-pressed', 'false');
    await moveTile.click();
    await expect(moveTile).toHaveAttribute('aria-pressed', 'true');
    await expect(drawTile).toHaveAttribute('aria-pressed', 'false');
  });

  test('the options sheet carries the group picker, and it selects a sibling tool', async ({ page }) => {
    const toggle = page.getByTestId('mobile-tool-options-toggle');
    await bottomBar(page).getByRole('button', { name: 'Brush Tool', exact: true }).click();
    await toggle.click();

    // The sheet's outer div is rendered whether or not the sheet is open — only its content
    // is gated on `isOpen` — so `mobile-tool-sheet` being visible says nothing and is not
    // asserted. The content is the assertion.
    const sheet = page.getByTestId('mobile-tool-sheet');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // The bottom bar holds one tile per GROUP, so a five-member group is otherwise
    // unreachable on a phone. The sheet is the only place the other members exist.
    const picker = sheet.getByRole('group', { name: 'Brush tools' });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('button', { name: 'Brush Tool', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    await picker.getByRole('button', { name: 'Pencil Tool' }).click();
    await expect(picker.getByRole('button', { name: 'Pencil Tool' })).toHaveAttribute('aria-pressed', 'true');
    // The bar's own tile lights for the whole group, so it is the pressed member of the
    // picker, not the tile, that says which tool within the group is now active.
    await expect(bottomBar(page).getByRole('button', { name: 'Brush Tool', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(sheet).toContainText('pencil Options');

    await toggle.click();
    await expect(sheet.getByRole('group', { name: 'Brush tools' })).toBeHidden();
  });

  test('the navigation drawer carries the file commands the header no longer shows', async ({ page }) => {
    await page.getByTestId('mobile-menu-button').click();
    const drawer = page.getByRole('dialog', { name: 'Mobile Navigation Menu' });
    await expect(drawer).toBeVisible();

    // Every one of these is a header command the mobile header has no room for, so the
    // drawer is the only place they can be reached at this width.
    for (const id of [
      'mobile-menu-new-button',
      'mobile-menu-open-button',
      'mobile-menu-save-button',
      'mobile-menu-theme-button',
    ]) {
      await expect(page.getByTestId(id)).toBeVisible();
    }

    // The untouched starter is clean, so the drawer should open New directly without
    // asking the user to discard work they have not made.
    await page.getByTestId('mobile-menu-new-button').click();
    await expectNoDiscardPrompt(page);
    await expect(page.getByTestId('new-image-dialog'), 'New reaches the same dialog it does on desktop').toBeVisible();
  });

  test('the theme toggle in the drawer moves the document, as it does from the header', async ({ page }) => {
    const root = page.locator('html');
    // Starts LIGHT because the shared `test` pins `localStorage.theme` to `light` before
    // the app's first statement — the `pinnedTheme` fixture in
    // `e2e/fixtures/extended-test.ts`, and the reason every spec is. The app's own
    // default with nothing stored is DARK, which is a separate test's claim
    // (`e2e/document-dialogs.spec.ts`); asserting a light start here without that would
    // pin the app's default rather than the suite's.
    await expect(root).toHaveClass(/\blight\b/);
    await page.getByTestId('mobile-menu-button').click();
    await page.getByTestId('mobile-menu-theme-button').click();
    // The stored value first: it is the semantic signal and the one that survives a reload,
    // while the class is the rendered consequence of it.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('theme'))).toBe('dark');
    await expect(root).toHaveClass(/\bdark\b/);
  });

  /**
   * P1 — brush collision dark theme: on dark mode the brush tile must keep a
   * distinguishing style that does NOT merge with the hover state of a neighbour.
   *
   * The active class on `MobileBottomBar` tiles is `bg-blue-50 font-bold text-blue-600`
   * in light mode and `dark:bg-blue-500/15 dark:text-blue-400` in dark — the hover-only
   * class is `dark:hover:bg-gray-800 dark:hover:text-gray-200`. A regression that drops
   * the dark active variant (or makes it identical to the hover variant) renders the
   * brush's focus indistinguishable from a plain tile on a dark background.
   *
   * This test pins the active class string on the brush tile itself, so a CSS regression
   * that merges the two states in dark mode surfaces here rather than as a silent UX
   * bug that a pixel diff would only catch after a release.
   */
  test('the brush tile keeps a dark-mode-active style distinct from hover', async ({ page }) => {
    // Switch to dark mode via the header drawer (the same path `theme toggle` tests).
    await page.getByTestId('mobile-menu-button').click();
    await page.getByTestId('mobile-menu-theme-button').click();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    // Close the drawer before touching the bottom bar — the overlay intercepts
    // pointer events while the drawer is open. Escape is handled by `useModalA11y`.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Mobile Navigation Menu' })).toBeHidden();

    // Select the brush tool. The bottom bar groups tools, so the brush tile lights up
    // for the whole group — the same `aria-pressed` contract the bottom-bar test asserts.
    const brushTile = bottomBar(page).getByRole('button', { name: 'Brush Tool', exact: true });
    await brushTile.click();
    await expect(brushTile).toHaveAttribute('aria-pressed', 'true');

    // The active class must carry the dark-mode variant. If a future refactor drops
    // `dark:bg-blue-500/15` from the active branch — leaving only `dark:text-gray-400`,
    // which is the same text colour the inactive hover branch uses — this assertion
    // catches it. We read the class list directly rather than asserting a computed
    // colour, because the spec pins the STYLING CONTRACT (the Tailwind variant that
    // encodes it) rather than a value the browser resolves through a variable.
    const brushClass = (await brushTile.getAttribute('class')) ?? '';
    expect(brushClass, 'active brush tile must carry a dark-mode active style').toContain('dark:text-blue-400');
    expect(brushClass).toContain('dark:bg-blue-500/15');

    // A neighbour tile must NOT carry the active style, proving the two are
    // distinguishable — the brush tile does not inherit its sibling's hover class
    // and vice-versa.
    const otherTile = bottomBar(page).getByTestId('mobile-tool-options-toggle');
    const otherClass = (await otherTile.getAttribute('class')) ?? '';
    expect(otherClass, 'a non-active tile must not carry the active dark-mode style').not.toContain(
      'dark:bg-blue-500/15'
    );
    expect(otherClass).not.toContain('dark:text-blue-400');
  });

  test('the layers drawer hides a layer, and the header badge counts the layers', async ({ page }) => {
    const toggle = page.getByTestId('mobile-layers-toggle-button');
    await expect(toggle, 'one layer is too few for a badge to be worth drawing').toContainText('📑');

    await toggle.click();
    const drawer = page.getByTestId('mobile-layers-drawer');
    await expect(drawer).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    // The drawer has two tabs, and the history tab is the other half of the same surface the
    // desktop right-hand panel shows.
    await page.getByTestId('mobile-tab-history').click();
    await expect(page.getByRole('list', { name: 'History' })).toBeVisible();
    await page.getByTestId('mobile-tab-layers').click();
    await expect(page.getByRole('list', { name: 'Layers' })).toBeVisible();

    const hide = page.getByRole('button', { name: 'Hide Blank 1' });
    await expect(hide).toBeVisible();
    await hide.click();
    await expect(page.getByRole('button', { name: 'Show Blank 1' })).toBeVisible();

    // The badge is the header's only statement about the stack, and it counts layers rather
    // than visible ones, so adding a second is what makes it appear at all.
    await page.getByTestId('mobile-add-layer-button').click();
    await expect(toggle).toContainText('2');
  });

  test('the header undo and redo mirror the desktop buttons', async ({ page }) => {
    const undo = page.getByTestId('mobile-undo-button');
    const redo = page.getByTestId('mobile-redo-button');
    await expect(undo, 'a fresh document has nothing to undo').toBeDisabled();
    await expect(redo).toBeDisabled();

    await bottomBar(page).getByRole('button', { name: 'Draw Tool' }).click();
    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('The workspace canvas has no box on a phone');
    await drawLineFromDocument(page, box, 150, 150, 350, 150);

    await expect(undo, 'the stroke is a history entry the header can reach').toBeEnabled();
    await undo.click();
    await expect(undo).toBeDisabled();
    await expect(redo).toBeEnabled();
    await redo.click();
    await expect(redo).toBeDisabled();
  });

  /**
   * PEWORK-1073. The navigation drawer is `aria-modal`, and focus sits on its panel (a plain
   * `tabIndex={-1}` div) or on one of its buttons — neither is an editable target, so before the
   * fix the app's document-level shortcut layer still answered every key pressed in the drawer:
   * `j` switched the tool, Undo rewound the document and Escape reset a tilted view while it
   * closed the drawer. Every key here is a native Playwright keyboard press, and every assertion
   * reads the app's own state, never a mocked event.
   */
  test('the navigation drawer keeps editor shortcuts from reaching the document behind it', async ({ page }) => {
    const undo = page.getByTestId('mobile-undo-button');
    const redo = page.getByTestId('mobile-redo-button');
    const sheet = page.getByTestId('mobile-tool-sheet');
    const opener = page.getByTestId('mobile-menu-button');
    const drawer = page.getByRole('dialog', { name: 'Mobile Navigation Menu' });

    await bottomBar(page).getByRole('button', { name: 'Draw Tool' }).click();
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('The workspace canvas has no box on a phone');
    await drawLineFromDocument(page, box, 150, 150, 350, 150);
    await expect(undo, 'the stroke is a history entry').toBeEnabled();
    await expect(sheet).toContainText('draw Options');

    await opener.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator('#mobile-menu-panel'), 'the panel owns focus on open').toBeFocused();

    await page.keyboard.press('j');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(sheet, '`j` must not change the tool behind the drawer').toContainText('draw Options');
    await expect(undo, 'Undo must not rewind the document behind the drawer').toBeEnabled();
    await expect(redo).toBeDisabled();

    // Keyboard navigation inside the drawer still works, and a focused menu BUTTON is as
    // non-editable as the panel, so it is the second place the keys must stay inside.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Close menu' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('mobile-menu-theme-button'), 'Shift+Tab wraps to the last action').toBeFocused();
    await page.keyboard.press('j');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(sheet).toContainText('draw Options');
    await expect(undo).toBeEnabled();

    // Enter on a menu action still activates it.
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(drawer, 'the theme action does not close the drawer').toBeVisible();

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(opener, 'focus returns to the control that opened the drawer').toBeFocused();

    // With the drawer gone the same keys reach the editor again.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(undo, 'Undo works again once the drawer has closed').toBeDisabled();
    await expect(redo).toBeEnabled();
    await page.keyboard.press('j');
    await expect(sheet, '`j` works again once the drawer has closed').toContainText('healing brush Options');
  });

  test('Escape closes the navigation drawer without resetting a rotated view', async ({ page }) => {
    const workspace = page.getByTestId('workspace-container');
    const opener = page.getByTestId('mobile-menu-button');
    const drawer = page.getByRole('dialog', { name: 'Mobile Navigation Menu' });
    const rotation = () => workspace.evaluate((node) => Number((node as HTMLElement).dataset.viewRotation));

    const tilt = async () => {
      const box = await getWorkspaceCanvas(page).boundingBox();
      if (!box) throw new Error('The workspace canvas has no box on a phone');
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const radius = Math.min(box.width, box.height) / 3;
      await page.mouse.move(cx + radius, cy);
      await page.mouse.down();
      for (let step = 1; step <= 8; step++) {
        const angle = (step / 8) * (Math.PI / 3);
        await page.mouse.move(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
      }
      await page.mouse.up();
      await expect.poll(rotation, 'the drag tilts the view').not.toBe(0);
    };

    // A real pointer press first, so the page owns keyboard focus, then `r` for Rotate View.
    await bottomBar(page).getByRole('button', { name: 'Draw Tool' }).click();
    await page.keyboard.press('r');
    await expect(page.getByTestId('mobile-tool-sheet')).toContainText('rotate view Options');

    // Control: with no drawer, Escape is Rotate View's own "reset the angle".
    await tilt();
    await page.keyboard.press('Escape');
    await expect.poll(rotation, 'Escape resets the view with no drawer open').toBe(0);

    await tilt();
    await opener.click();
    await expect(drawer).toBeVisible();
    // Read only now: the tilt's poll resolves on the first non-zero angle, and a late pointer
    // move may still land after it, so the reference is taken immediately before the Escape.
    const tilted = await rotation();
    await page.keyboard.press('Escape');
    await expect(drawer, 'Escape closes the drawer').toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(await rotation(), 'closing the drawer must not reset the rotation').toBe(tilted);

    // The opener retains local keys until the canvas has the keyboard again.
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();
    expect(await rotation()).toBe(tilted);
    await workspace.focus();
    await page.keyboard.press('Escape');
    await expect.poll(rotation, 'a fresh canvas Escape resets the view').toBe(0);
  });

  /**
   * P2 — the mobile bottom bar scrolls 615px with no affordance. `nav[data-testid="mobile-
   * bottom-bar"]` overflows its width by 615px at 390×844 and carries `scrollbar-none`, so
   * the only cue that most tiles are off-screen is gone. This is the reachability test the
   * OPEN_PROBLEMS.md entry calls for: scroll the bar to its last tile and assert that tile
   * is inside the bar's CLIENT box, the same shape as the rail's swatch test in
   * `no-document-overflow.spec.ts`. No `scrollTo` exists for a horizontal flex row in
   * Tailwind's `overflow-x-auto`, so the scroll is driven through the DOM `scrollLeft`
   * property the way the rail test drives the vertical scroll container.
   */
  test('the bottom bar is reachable end-to-end: its last tile is inside the client box', async ({ page }) => {
    test.setTimeout(SEARCH_TEST_TIMEOUT_MS);
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await expect(bottomBar(page)).toBeVisible();

    // Non-vacuity: the bar must actually overflow, or this test cannot mean anything.
    const overflow = await bottomBar(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, 'the bottom bar must overflow its own width, or the reachability is untested').toBeGreaterThan(0);

    // The bar carries 18 tiles (16 groups + Options + Layers). The last is Layers, and it
    // is the one a user reaching the end of the list must find.
    const lastTile = bottomBar(page).getByRole('button').last();

    // Scroll to the end in a bounded poll: `scrollLeft = scrollWidth` is the target, but the
    // bar may not reach it in one step on a slow render, so retry until the last tile's right
    // edge is at or past the client box's right edge.
    await expect
      .poll(async () => {
        await page.evaluate(() => {
          const bar = document.querySelector('[data-testid="mobile-bottom-bar"]') as HTMLElement | null;
          if (!bar) return;
          bar.scrollLeft = bar.scrollWidth;
        });

        const tile = await lastTile.boundingBox();
        const barBox = await bottomBar(page).boundingBox();
        if (!tile || !barBox) return false;

        // The tile's right edge must be at or inside the bar's client right edge, so a
        // user at the end of the scroll sees it rather than a blank gap.
        const tileRight = tile.x + tile.width;
        const barRight = barBox.x + barBox.width;
        return tileRight <= barRight + 1;
      })
      .toBe(true);
  });

  test('the export button is visible and opens the save dialog on a document with content', async ({ page }) => {
    const exportButton = page.getByTestId('mobile-export-button');
    await expect(exportButton, 'the export button lives in the mobile header').toBeVisible();

    // `handleExport` bails when `commitDirtyTool` has nothing committed, so the draw
    // must land as a real entry first — the same gesture the undo/redo test makes.
    await bottomBar(page).getByRole('button', { name: 'Draw Tool' }).click();
    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('The workspace canvas has no box on a phone');
    await drawLineFromDocument(page, box, 150, 150, 350, 150);
    await expect(exportButton, 'enabled once the document carries committed content').toBeEnabled();

    await exportButton.click();
    await expect(
      page.getByTestId('save-dialog'),
      'the header export button opens the same save dialog the desktop path does'
    ).toBeVisible();
  });

  test('the delete-layer button appears once there are two layers, and removes the active one', async ({ page }) => {
    const toggle = page.getByTestId('mobile-layers-toggle-button');
    await toggle.click();
    const drawer = page.getByTestId('mobile-layers-drawer');
    await expect(drawer).toBeVisible();
    await page.getByTestId('mobile-tab-layers').click();
    await expect(page.getByRole('list', { name: 'Layers' })).toBeVisible();

    // The delete button renders only when `activeLayerId && sortedLayers.length > 1`
    // (`MobileLayersDrawer.tsx`), so a single layer must not surface it.
    await expect(page.getByTestId('mobile-delete-layer-button'), 'absent with one layer').toHaveCount(0);
    await expect(page.getByTestId('mobile-delete-layer-button'), 'absent with one layer').toBeHidden();

    // Adding a second layer surfaces the delete button — the same trigger the layers
    // test above asserts for the badge count.
    await page.getByTestId('mobile-add-layer-button').click();
    await expect(toggle).toContainText('2');
    await expect(page.getByTestId('mobile-delete-layer-button'), 'present with two layers').toHaveCount(1);
    await expect(page.getByTestId('mobile-delete-layer-button'), 'present with two layers').toBeVisible();

    // The tablet delete control confirms before removing the active layer.
    await page.getByTestId('mobile-delete-layer-button').click();
    await expect(page.getByTestId('mobile-layers-drawer')).toHaveAttribute('aria-hidden', 'true');
    await page.getByTestId('confirm-dialog-confirm-button').click();
    await expect(toggle, 'the layer was removed, so the toggle no longer shows a multi-layer count').not.toContainText(
      '2'
    );
    await expect(page.getByTestId('mobile-delete-layer-button'), 'retracted after removal').toHaveCount(0);
    await expect(page.getByTestId('mobile-delete-layer-button'), 'retracted after removal').toBeHidden();
  });
});

test.describe('Tablet touch bottom bar', () => {
  // This is iPad mini portrait, not a phone viewport; touch is enabled while mobile emulation stays off.
  test.use({
    viewport: { width: 744, height: 1133 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: false,
  });

  test('pointer scroll buttons reveal the Layers tile and return to the color controls', async ({ page }) => {
    await page.goto('/');
    const bar = bottomBar(page);
    const left = page.getByRole('button', { name: 'Scroll tools left' });
    const right = page.getByRole('button', { name: 'Scroll tools right' });
    await expect(bar).toBeVisible();
    await expect(left).toHaveAttribute('aria-disabled', 'true');
    await expect(right).toHaveAttribute('aria-disabled', 'false');

    const overflow = await bar.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, 'the supported tablet toolbar must overflow before pointer navigation').toBeGreaterThan(0);

    const waitForScrollToSettle = async () => {
      let previousScrollLeft = -1;
      let stablePolls = 0;
      await expect
        .poll(async () => {
          const scrollLeft = await bar.evaluate((element) => element.scrollLeft);
          stablePolls = Math.abs(scrollLeft - previousScrollLeft) < 1 ? stablePolls + 1 : 0;
          previousScrollLeft = scrollLeft;
          return stablePolls >= 2;
        })
        .toBe(true);
    };

    for (let step = 0; step < 5 && (await right.getAttribute('aria-disabled')) !== 'true'; step += 1) {
      const before = await bar.evaluate((element) => element.scrollLeft);
      await right.click();
      await expect
        .poll(() => bar.evaluate((element) => element.scrollLeft), {
          message: 'the right scroll button advances the tablet toolbar',
        })
        .toBeGreaterThan(before);
      await waitForScrollToSettle();
    }

    await expect(right).toHaveAttribute('aria-disabled', 'true');
    const layers = page.getByTestId('mobile-bottom-layers-button');
    await expect
      .poll(async () => {
        const [tile, box] = await Promise.all([layers.boundingBox(), bar.boundingBox()]);
        return Boolean(tile && box && tile.x >= box.x - 1 && tile.x + tile.width <= box.x + box.width + 1);
      })
      .toBe(true);

    for (let step = 0; step < 5 && (await left.getAttribute('aria-disabled')) !== 'true'; step += 1) {
      const before = await bar.evaluate((element) => element.scrollLeft);
      await left.click();
      await expect
        .poll(() => bar.evaluate((element) => element.scrollLeft), {
          message: 'the left scroll button returns to the first toolbar controls',
        })
        .toBeLessThan(before);
      await waitForScrollToSettle();
    }

    await expect(left).toHaveAttribute('aria-disabled', 'true');
    const firstControl = bar.getByRole('button').first();
    await expect
      .poll(async () => {
        const [tile, box] = await Promise.all([firstControl.boundingBox(), bar.boundingBox()]);
        return Boolean(tile && box && tile.x >= box.x - 1 && tile.x + tile.width <= box.x + box.width + 1);
      })
      .toBe(true);
  });

  test('horizontal touch swipes reach the Layers tile', async ({ page }) => {
    await page.goto('/');
    const bar = bottomBar(page);
    await expect(bar).toBeVisible();
    expect(await page.evaluate(() => window.innerWidth), 'this is the iPad mini portrait tablet viewport').toBe(744);
    expect(
      await page.evaluate(() => navigator.maxTouchPoints),
      'the browser context must expose touch input'
    ).toBeGreaterThan(0);

    const overflow = await bar.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, 'the tablet bottom bar must overflow before the swipe').toBeGreaterThan(0);

    const barBox = await bar.boundingBox();
    if (!barBox) throw new Error('The tablet bottom bar has no bounding box');
    const y = Math.round(barBox.y + barBox.height / 2);
    const startX = Math.round(barBox.x + barBox.width - 24);
    const endX = Math.round(barBox.x + 24);
    const cdp = await page.context().newCDPSession(page);
    let touchActive = false;

    const sendTouch = async (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', x?: number) => {
      await cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: x === undefined ? [] : [{ id: 1, x, y, radiusX: 1, radiusY: 1, force: 1 }],
      });
    };

    const swipeLeft = async () => {
      touchActive = true;
      await sendTouch('touchStart', startX);
      for (const fraction of [0.2, 0.4, 0.6, 0.8, 1]) {
        const x = Math.round(startX + (endX - startX) * fraction);
        await sendTouch('touchMove', x);
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            })
        );
      }
      await sendTouch('touchEnd');
      touchActive = false;
    };

    const layersFitWithinBar = async () =>
      bar.evaluate((element) => {
        const tile = element.querySelector<HTMLElement>('[data-testid="mobile-bottom-layers-button"]');
        const barRect = element.getBoundingClientRect();
        const tileRect = tile?.getBoundingClientRect();
        return Boolean(tileRect && tileRect.left >= barRect.left - 1 && tileRect.right <= barRect.right + 1);
      });

    try {
      // The two fixed 44px scroll buttons narrow the touch scrollport. Allow up to three swipes,
      // and stop early if the Layers tile is already fully visible.
      for (let swipe = 0; swipe < 3; swipe += 1) {
        if (await layersFitWithinBar()) break;
        // The previous swipe can still be scrolling, and a bar that has reached its end cannot advance again.
        const { scrollLeftBeforeSwipe, atEnd } = await bar.evaluate((element) => ({
          scrollLeftBeforeSwipe: element.scrollLeft,
          atEnd: element.scrollLeft >= element.scrollWidth - element.clientWidth - 1,
        }));
        if (atEnd) break;
        await swipeLeft();
        await expect
          .poll(() => bar.evaluate((element) => element.scrollLeft), {
            message: `tablet touch swipe ${swipe + 1} must advance the bottom bar`,
          })
          .toBeGreaterThan(scrollLeftBeforeSwipe);
      }
    } finally {
      try {
        if (touchActive) {
          try {
            await sendTouch('touchCancel');
          } catch {
            // The page or CDP target may already have closed after a failed assertion.
          }
        }
      } finally {
        await cdp.detach();
      }
    }

    await expect
      .poll(
        async () => {
          const metrics = await bar.evaluate((element) => {
            const tile = element.querySelector<HTMLElement>('[data-testid="mobile-bottom-layers-button"]');
            const barRect = element.getBoundingClientRect();
            const tileRect = tile?.getBoundingClientRect();
            const tileLeft = tileRect?.left ?? null;
            const tileRight = tileRect?.right ?? null;
            return {
              fullyVisible:
                tileLeft !== null &&
                tileRight !== null &&
                tileLeft >= barRect.left - 1 &&
                tileRight <= barRect.right + 1,
              scrollLeft: element.scrollLeft,
              maxScrollLeft: element.scrollWidth - element.clientWidth,
              tileLeft,
              tileRight,
              barLeft: barRect.left,
              barRight: barRect.right,
            };
          });
          return metrics.fullyVisible ? true : JSON.stringify(metrics);
        },
        {
          message: 'the Layers tile must fit inside the visible bottom bar after the swipe',
        }
      )
      .toBe(true);
  });

  test('confirms layer deletion through tablet touch without overlapping modal drawers', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('mobile-layers-toggle-button').tap();
    const drawer = page.getByTestId('mobile-layers-drawer');
    await expect(drawer).toBeVisible();
    await page.getByTestId('mobile-add-layer-button').tap();

    const deleteButton = page.getByTestId('mobile-delete-layer-button');
    await expect(deleteButton).toBeVisible();
    await deleteButton.tap();

    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await expect(drawer).toHaveAttribute('aria-hidden', 'true');
    await expect(drawer).not.toHaveAttribute('aria-modal');
    await page.getByTestId('confirm-dialog-confirm-button').tap();

    await expect(drawer).toHaveAttribute('aria-modal', 'true');
    await expect(page.getByTestId('mobile-delete-layer-button')).toHaveCount(0);
  });
});

test.describe('Touch tool tile presentation', () => {
  test.use({ hasTouch: true, isMobile: false, deviceScaleFactor: 2 });
  for (const viewport of [
    { name: 'narrow phone', width: 320, height: 640 },
    { name: 'standard phone', width: 390, height: 844 },
    { name: 'iPad mini portrait', width: 744, height: 1133 },
    { name: 'narrow split view', width: 600, height: 900 },
  ]) {
    test(`shows accessible icons and labels at ${viewport.name} size`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      const bar = bottomBar(page);
      await expect(bar).toBeVisible();
      for (const name of ['Move', 'Hand']) {
        const tile = bar.getByRole('button', { name: `${name} Tool`, exact: true });
        await tile.scrollIntoViewIfNeeded();
        await expect(tile.locator('svg[aria-hidden="true"]')).toBeVisible();
        await expect(tile.getByText(name, { exact: true })).toBeVisible();
        const box = await tile.boundingBox();
        expect(box?.width).toBeGreaterThanOrEqual(44);
        expect(box?.height).toBeGreaterThanOrEqual(44);
        await tile.focus();
        await expect(tile).toBeFocused();
        await tile.press('Enter');
        await expect(tile).toHaveAttribute('aria-pressed', 'true');
        await expect(tile).toBeFocused();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      await page.getByTestId('mobile-menu-button').click();
      await page.getByTestId('mobile-menu-theme-button').click();
      await expect(page.locator('html')).toHaveClass(/\bdark\b/);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'Mobile Navigation Menu' })).toBeHidden();
      await testInfo.attach(`${viewport.name}-dark`, { body: await bar.screenshot(), contentType: 'image/png' });
      await page.getByTestId('mobile-menu-button').click();
      await page.getByTestId('mobile-menu-theme-button').click();
      await expect(page.locator('html')).toHaveClass(/\blight\b/);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'Mobile Navigation Menu' })).toBeHidden();
      await testInfo.attach(`${viewport.name}-light`, { body: await bar.screenshot(), contentType: 'image/png' });
    });
  }

  // PEWORK-1849: the tests above scroll the tile into view and press Enter. This one only does what a finger can: the
  // bar's own pager to reach a tile, then a tap where the tile is drawn. Emulated touch, not a physical device.
  for (const viewport of [
    { width: 320, height: 640, startsOffscreen: true },
    { width: 390, height: 844, startsOffscreen: false },
    { width: 600, height: 900, startsOffscreen: false },
    { width: 744, height: 1133, startsOffscreen: false },
  ]) {
    test(`Move and Hand are reached and tapped by touch alone at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      const bar = bottomBar(page);
      await expect(bar).toBeVisible();
      const next = page.getByRole('button', { name: 'Scroll tools right' });
      const previous = page.getByRole('button', { name: 'Scroll tools left' });

      const tileState = (name: string) =>
        bar.getByRole('button', { name: `${name} Tool`, exact: true }).evaluate((tile) => {
          const port = tile.closest('[data-testid="mobile-bottom-bar"]')!.getBoundingClientRect();
          const box = tile.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          const icon = tile.querySelector('svg[aria-hidden="true"]');
          const label = [...tile.querySelectorAll('span')].find((span) => span.textContent?.trim().length);
          // Whether the icon and the label are whole, inside the tile and inside the visible strip.
          const whole = [icon, label].every((part) => {
            const rect = part?.getBoundingClientRect();
            return (
              !!rect &&
              rect.width > 0 &&
              rect.left >= Math.max(box.left, port.left) - 0.5 &&
              rect.right <= Math.min(box.right, port.right) + 0.5
            );
          });
          return {
            x,
            y,
            // At 320px a paged position can clip a few pixels of a tile's padding; its picture and name stay whole.
            where: whole ? 'inside' : x < port.left + port.width / 2 ? 'left' : 'right',
            hit: tile.contains(document.elementFromPoint(x, y)),
            iconAboveLabel:
              !!icon && !!label && icon.getBoundingClientRect().bottom <= label.getBoundingClientRect().top + 0.5,
          };
        });

      /** Pages with the bar's own buttons until the tile's icon and label are visible, then taps its centre. */
      const tapTool = async (name: string) => {
        let state = await tileState(name);
        for (let presses = 0; state.where !== 'inside'; presses += 1) {
          expect(presses, `${name} is reachable with the pager`).toBeLessThan(8);
          const start = await bar.evaluate((element) => element.scrollLeft);
          await (state.where === 'right' ? next : previous).tap();
          // The pager scrolls smoothly: wait for it to leave where it was, then to come to rest.
          await expect.poll(() => bar.evaluate((element) => element.scrollLeft)).not.toBe(start);
          let last = Number.NaN;
          await expect
            .poll(async () => {
              const before = last;
              last = await bar.evaluate((element) => element.scrollLeft);
              return last === before;
            })
            .toBe(true);
          state = await tileState(name);
        }
        expect(state.hit, `${name} is not covered`).toBe(true);
        expect(state.iconAboveLabel, `${name} draws its icon above its label`).toBe(true);
        await page.touchscreen.tap(state.x, state.y);
        await expect(bar.getByRole('button', { name: `${name} Tool`, exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        );
      };

      if (viewport.startsOffscreen) expect((await tileState('Hand')).where).not.toBe('inside');
      await tapTool('Hand');
      await tapTool('Move');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

      // Control: a tile under something else is reported as not hit.
      await page.evaluate(() => {
        const cover = document.body.appendChild(document.createElement('div'));
        cover.style.cssText = 'position:fixed;inset:auto 0 0 0;height:80px;z-index:9999';
      });
      expect((await tileState('Move')).hit).toBe(false);
    });
  }

  test('landscape tablet keeps the existing desktop rail', async ({ page }) => {
    await page.setViewportSize({ width: 1133, height: 744 });
    await page.goto('/');
    await expect(page.getByTestId('left-sidebar')).toBeVisible();
    await expect(bottomBar(page)).toBeHidden();
  });
});
