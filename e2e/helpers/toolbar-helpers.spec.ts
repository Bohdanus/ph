import { test, expect } from '../fixtures/extended-test';
import type { Page } from '@playwright/test';
import { toolbarMap } from '../../toolbar-mapping.ts';
import {
  clickToolButton,
  getToolButton,
  openToolFlyout,
  selectFromFlyout,
  toggleToolbarLayout,
  verifyPrimaryTool,
} from './toolbar-helpers';

/**
 * The fixtures below set `window.__clicked` from an inline `onclick`, so the flag is
 * read back through a typed window rather than an `any` cast.
 */
const readClickedFlag = (page: Page): Promise<boolean | undefined> =>
  page.evaluate(() => (window as Window & { __clicked?: boolean }).__clicked);

test.describe('Toolbar Helpers - Integration', () => {
  test('getToolButton returns locator with correct testid', async ({ page }) => {
    await page.setContent('<button data-testid="tool-button-brush">Brush</button>');
    const button = getToolButton(page, 'brush');
    await expect(button).toHaveAttribute('data-testid', 'tool-button-brush');
  });

  test('getToolButton normalizes tool name correctly', async ({ page }) => {
    await page.setContent('<button data-testid="tool-button-select-and-move">Select & Move</button>');
    const button = getToolButton(page, 'select-and-move');
    await expect(button).toHaveAttribute('data-testid', 'tool-button-select-and-move');
  });

  test('clickToolButton clicks testid button when available', async ({ page }) => {
    await page.setContent('<button data-testid="tool-button-brush" onclick="window.__clicked=true">Brush</button>');
    await clickToolButton(page, 'brush');
    expect(await readClickedFlag(page)).toBe(true);
  });

  test('clickToolButton falls back to role button when testid not found', async ({ page }) => {
    await page.setContent('<button role="button" onclick="window.__clicked=true">Eraser</button>');
    await clickToolButton(page, 'eraser');
    expect(await readClickedFlag(page)).toBe(true);
  });

  test('verifyPrimaryTool checks button text', async ({ page }) => {
    await page.setContent('<button data-testid="tool-button-brush">Brush Tool</button>');
    await verifyPrimaryTool(page, 'brush', 'Brush Tool');
  });

  test('toggleToolbarLayout clicks toggle button', async ({ page }) => {
    await page.setContent(
      '<button data-testid="toolbar-layout-toggle" onclick="window.__clicked=true">Toggle</button>'
    );
    await toggleToolbarLayout(page);
    expect(await readClickedFlag(page)).toBe(true);
  });
});

/**
 * A rail that keeps the app's contract and nothing else, so each readiness case can be built on
 * purpose instead of waited for in the real app.
 *
 * What it keeps, all from `SidebarLeft`: a `left-toolbar-tools` box that is absent until the
 * "document" opens; one tile per group, minted `tool-button-<representative>`, which a pick from
 * that tile's own flyout re-mints and a pick from the three-dots flyout does not; collapsed groups
 * whose tiles stay mounted with `data-toolbar-fit-plan-visible="false"` under a hidden `<li>`;
 * a three-dots tile whose menu lists every tool of every collapsed group; a long press that opens
 * on a 250ms timer which `pointerup` cancels; right-click opening at once; `aria-expanded` on the
 * open tile only. Everything it does is logged to `window.__railLog`, so a test asserts the
 * gesture that happened and its order relative to the mount.
 */
interface FixtureTool {
  readonly name: string;
  readonly label: string;
}

interface FixtureGroup {
  readonly tools: readonly FixtureTool[];
  /** Index of the tool the group's tile currently stands for. Defaults to the first. */
  readonly representative?: number;
  readonly collapsed?: boolean;
}

interface RailFixture {
  readonly groups: readonly FixtureGroup[];
  /** 0 mounts in the same task as setup; anything else is how long the "document" takes. */
  readonly mountDelayMs: number;
  /** Render no tile at all for a collapsed group, instead of a mounted-but-hidden one. */
  readonly unmountCollapsed?: boolean;
}

function installRail(fixture: RailFixture): void {
  const log: string[] = [];
  (window as Window & { __railLog?: string[] }).__railLog = log;
  const slug = (label: string): string => label.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');

  const menu = document.createElement('ul');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  let openTile: HTMLButtonElement | null = null;
  const closeMenu = (): void => {
    menu.hidden = true;
    menu.replaceChildren();
    openTile?.setAttribute('aria-expanded', 'false');
    openTile = null;
  };
  const openMenu = (tile: HTMLButtonElement, tools: readonly FixtureTool[], onPick: (tool: FixtureTool) => void) => {
    closeMenu();
    for (const tool of tools) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitemradio');
      button.dataset.testid = `tool-flyout-item-${tool.name}-${slug(tool.label)}`;
      button.textContent = tool.label;
      button.addEventListener('click', () => {
        log.push(`select ${tool.name}`);
        onPick(tool);
        closeMenu();
      });
      item.append(button);
      menu.append(item);
    }
    menu.hidden = false;
    tile.setAttribute('aria-expanded', 'true');
    openTile = tile;
    log.push(`open ${tile.dataset.testid}`);
  };

  const tile = (testId: string, label: string, shown: boolean, hasMenu: boolean) => {
    const item = document.createElement('li');
    if (!shown) item.style.display = 'none';
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = testId;
    button.dataset.toolbarTile = '';
    button.dataset.toolbarFitPlanVisible = String(shown);
    button.setAttribute('aria-label', label);
    button.textContent = label;
    if (hasMenu) {
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false');
    }
    item.append(button);
    return { item, button };
  };

  const rail = document.createElement('div');
  rail.dataset.testid = 'left-toolbar-tools';
  const groupList = document.createElement('ul');
  rail.append(groupList);
  for (const group of fixture.groups) {
    if (group.collapsed && fixture.unmountCollapsed) continue;
    let representative = group.tools[group.representative ?? 0];
    const grouped = group.tools.length > 1;
    const { item, button } = tile(
      `tool-button-${representative.name}`,
      representative.label,
      !group.collapsed,
      grouped
    );
    const promote = (tool: FixtureTool): void => {
      representative = tool;
      button.dataset.testid = `tool-button-${tool.name}`;
      button.setAttribute('aria-label', tool.label);
    };
    let timer: number | undefined;
    button.addEventListener('pointerdown', (event) => {
      if (!grouped || event.button !== 0) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => openMenu(button, group.tools, promote), 250);
    });
    button.addEventListener('pointerup', () => window.clearTimeout(timer));
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (grouped) openMenu(button, group.tools, promote);
    });
    button.addEventListener('click', () => log.push(`select ${representative.name}`));
    groupList.append(item);
  }

  const collapsedTools = fixture.groups.filter((group) => group.collapsed).flatMap((group) => group.tools);
  const overflow = tile('tool-overflow-tile', 'More Tools', collapsedTools.length > 0, true);
  overflow.button.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openMenu(overflow.button, collapsedTools, () => {});
  });
  const overflowList = document.createElement('ul');
  overflowList.append(overflow.item);
  rail.append(overflowList);

  const mount = (): void => {
    document.body.prepend(rail);
    document.body.append(menu);
    log.push('mounted');
  };
  if (fixture.mountDelayMs === 0) mount();
  else window.setTimeout(mount, fixture.mountDelayMs);
}

async function openRail(page: Page, fixture: RailFixture): Promise<void> {
  await page.setContent('<!doctype html><title>rail fixture</title><body></body>');
  await page.evaluate(installRail, fixture);
}

const readRailLog = (page: Page): Promise<string[] | undefined> =>
  page.evaluate(() => (window as Window & { __railLog?: string[] }).__railLog);

/** A group straight out of the app's map, so the fixture and the helper's group lookup agree. */
function mapGroup(name: string): readonly FixtureTool[] {
  const group = toolbarMap.flat().find((candidate) => candidate[0].name === name);
  if (!group) throw new Error(`toolbarMap has no group led by "${name}"`);
  return group.map(({ name: toolName, label }) => ({ name: toolName, label }));
}

const MOVE = mapGroup('reposition');
const BRUSH = mapGroup('brush');
const DRAW = mapGroup('draw');

/**
 * How long the fixture's "document" takes to open: the real rail mounts only once the starter
 * document exists, measured 67-90ms after `page.goto()` resolved on a fast host. Larger than
 * that, so the old helper's single look lands before the mount with a wide margin, and far
 * inside the suite's expect timeout, which bounds the helper's wait.
 */
const DELAYED_MOUNT_MS = 500;

test.describe('Toolbar Helpers - rail readiness', () => {
  test('clickToolButton waits for a rail that mounts after the call, then clicks the direct tile', async ({ page }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW }], mountDelayMs: DELAYED_MOUNT_MS });

    await clickToolButton(page, 'draw');

    expect(await readRailLog(page)).toEqual(['mounted', 'select draw']);
  });

  test('clickToolButton waits for a rail that mounts after the call, then uses the three-dots flyout', async ({
    page,
  }) => {
    await openRail(page, {
      groups: [{ tools: MOVE }, { tools: DRAW, collapsed: true }],
      mountDelayMs: DELAYED_MOUNT_MS,
    });

    await clickToolButton(page, 'draw');

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-overflow-tile', 'select draw']);
  });

  test('clickToolButton fails as soon as a late rail mounts without the tool, not when the wait runs out', async ({
    page,
  }) => {
    await openRail(page, { groups: [{ tools: MOVE }], mountDelayMs: DELAYED_MOUNT_MS });

    const error = await clickToolButton(page, 'draw').then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('no clickable button found for tool "draw"');
    expect((error as Error).message).toContain('tool-button-draw (not mounted)');
    expect((error as Error).message).not.toContain('never settled');
    expect(await readRailLog(page)).toEqual(['mounted']);
  });

  test('clickToolButton clicks a direct tile on a ready rail', async ({ page }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW }], mountDelayMs: 0 });

    await clickToolButton(page, 'draw');

    expect(await readRailLog(page)).toEqual(['mounted', 'select draw']);
  });

  test('clickToolButton reaches a collapsed tool through the three-dots flyout, not its hidden tile', async ({
    page,
  }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW, collapsed: true }], mountDelayMs: 0 });

    await clickToolButton(page, 'draw');

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-overflow-tile', 'select draw']);
    await expect(page.getByTestId('tool-overflow-tile')).toHaveAttribute('aria-expanded', 'false');
  });

  test('clickToolButton keeps the accessible-name fallback for a tool with no tile of its own', async ({ page }) => {
    // `crop-history.spec.ts` asks for `move`, which mints no tile: the Move Tool's tile is
    // `tool-button-reposition`, and the role search by name is what reaches it.
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW }], mountDelayMs: 0 });

    await clickToolButton(page, 'move');

    expect(await readRailLog(page)).toEqual(['mounted', 'select reposition']);
  });

  test('clickToolButton fails at once, naming the rail, for a tool a ready rail does not have', async ({ page }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW }], mountDelayMs: 0 });

    const failure = clickToolButton(page, 'clone-stamp');

    await expect(failure).rejects.toThrow(/no clickable button found for tool "clone-stamp"/);
    await expect(failure).rejects.toThrow(/Rail \[data-testid="left-toolbar-tools"\]: visible/);
    await expect(failure).rejects.not.toThrow(/never settled/);
  });

  test('openToolFlyout long-presses the tile the group is promoted to', async ({ page }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: BRUSH, representative: 1 }], mountDelayMs: 0 });

    await openToolFlyout(page, 'pencil');
    await selectFromFlyout(page, { toolName: 'brush', label: 'Brush Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-button-pencil', 'select brush']);
  });

  test('openToolFlyout long-presses the group tile when the requested tool is not its representative', async ({
    page,
  }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: BRUSH }], mountDelayMs: 0 });

    await openToolFlyout(page, 'pencil');
    await selectFromFlyout(page, { toolName: 'pencil', label: 'Pencil Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-button-brush', 'select pencil']);
    // The pick promoted Pencil, so the group's tile is Pencil's now and a second call follows it.
    await expect(page.getByTestId('tool-button-pencil')).toBeVisible();
  });

  test('openToolFlyout opens the three-dots flyout when the group is collapsed and its tile stays mounted', async ({
    page,
  }) => {
    // The CI #214 shape: Pencil was picked from the three-dots menu, which promotes nothing, so
    // `tool-button-pencil` does not exist and the group's tile is a hidden `tool-button-brush`.
    await openRail(page, { groups: [{ tools: MOVE }, { tools: BRUSH, collapsed: true }], mountDelayMs: 0 });

    await openToolFlyout(page, 'pencil');
    await selectFromFlyout(page, { toolName: 'brush', label: 'Brush Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-overflow-tile', 'select brush']);
  });

  test('openToolFlyout opens the three-dots flyout for a mounted, fit-hidden tile of the tool itself', async ({
    page,
  }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: BRUSH, collapsed: true }], mountDelayMs: 0 });
    await expect(page.getByTestId('tool-button-brush')).toHaveAttribute('data-toolbar-fit-plan-visible', 'false');

    await openToolFlyout(page, 'brush');
    await selectFromFlyout(page, { toolName: 'pencil', label: 'Pencil Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-overflow-tile', 'select pencil']);
  });

  test('openToolFlyout opens the three-dots flyout when the collapsed group has no tile mounted at all', async ({
    page,
  }) => {
    await openRail(page, {
      groups: [{ tools: MOVE }, { tools: BRUSH, collapsed: true }],
      mountDelayMs: 0,
      unmountCollapsed: true,
    });
    await expect(page.locator('[data-testid^="tool-button-"]')).toHaveCount(1);

    await openToolFlyout(page, 'pencil');
    await selectFromFlyout(page, { toolName: 'pencil', label: 'Pencil Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-overflow-tile', 'select pencil']);
  });

  test('openToolFlyout waits for a rail that mounts after the call', async ({ page }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: BRUSH }], mountDelayMs: DELAYED_MOUNT_MS });

    await openToolFlyout(page, 'pencil');
    await selectFromFlyout(page, { toolName: 'pencil', label: 'Pencil Tool' });

    expect(await readRailLog(page)).toEqual(['mounted', 'open tool-button-brush', 'select pencil']);
  });

  test('openToolFlyout fails at once, naming every tile it looked for, when no flyout offers the tool', async ({
    page,
  }) => {
    await openRail(page, { groups: [{ tools: MOVE }, { tools: DRAW }], mountDelayMs: 0 });

    const failure = openToolFlyout(page, 'pencil');

    await expect(failure).rejects.toThrow(/no tile and no More Tools flyout offers tool "pencil"/);
    await expect(failure).rejects.toThrow(/tool-button-pencil \(not mounted\), tool-button-brush \(not mounted\)/);
    await expect(failure).rejects.toThrow(/More Tools tile: hidden, fit plan false/);
    await expect(failure).rejects.not.toThrow(/never settled/);
    expect(await readRailLog(page)).toEqual(['mounted']);
  });
});
