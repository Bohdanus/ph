import { expect, type Page, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  clickToolButton,
  expectToolSelected,
  hasOwnToolTile,
  selectFromFlyout,
  waitForFlyout,
  FLYOUT_VISIBLE_TIMEOUT_MS,
} from './helpers/toolbar-helpers';

type Point = { x: number; y: number };
type Geometry = { scale: number; point: (p: Point) => Point };

async function geometry(page: Page): Promise<Geometry> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('Workspace has no bounds');
  const scale = Math.min(box.width / 800, box.height / 600);
  return {
    scale,
    point: ({ x, y }) => ({
      x: box.x + (box.width - 800 * scale) / 2 + x * scale,
      y: box.y + (box.height - 600 * scale) / 2 + y * scale,
    }),
  };
}

async function sample(page: Page, g: Geometry, point: Point) {
  const p = g.point(point);
  const half = Math.max(2, Math.round(4 * g.scale));
  const image = await loadImageData(
    await page.screenshot({
      clip: { x: Math.round(p.x) - half, y: Math.round(p.y) - half, width: 2 * half, height: 2 * half },
    })
  );
  return Array.from(image.data);
}

async function drag(page: Page, g: Geometry, from: Point, to: Point, release = true) {
  const a = g.point(from);
  const b = g.point(to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 16 });
  if (release) await page.mouse.up();
}

async function slider(page: Page, name: RegExp, value: string) {
  const control = page.getByRole('slider', { name });
  await expect(control).toBeVisible();
  await control.fill(value);
  await expect(control).toHaveValue(value);
}

async function selectTonal(page: Page, tool: 'burn' | 'sponge') {
  for (const name of ['dodge', 'burn', 'sponge']) {
    if (!(await hasOwnToolTile(page, name))) continue;
    const tile = page.getByTestId(`tool-button-${name}`);
    await tile.dispatchEvent('pointerdown', { button: 0 });
    await expect(tile).toHaveAttribute('aria-expanded', 'true', { timeout: FLYOUT_VISIBLE_TIMEOUT_MS });
    await tile.dispatchEvent('pointerup', { button: 0 });
    await expect(page.getByRole('menu')).toBeVisible();
    await selectFromFlyout(page, { toolName: tool, label: tool === 'burn' ? 'Burn Tool' : 'Sponge Tool' });
    return;
  }
  await page.getByTestId('tool-overflow-tile').click({ button: 'right' });
  await waitForFlyout(page);
  await selectFromFlyout(page, { toolName: tool, label: tool === 'burn' ? 'Burn Tool' : 'Sponge Tool' });
}

test.describe('PEWORK-78 selection clipping', () => {
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  for (const tool of ['gradient', 'burn', 'sponge'] as const) {
    test(`${tool} clips preview, commit and history to the selection`, async ({ page }) => {
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await clickToolButton(page, 'draw');
      await slider(page, /^Size/, '60');
      await slider(page, /^Opacity/, '1');
      await setForegroundColor(page, tool === 'burn' ? '#808080' : '#c85020', true);
      let g = await geometry(page);
      await drag(page, g, { x: 200, y: 200 }, { x: 500, y: 200 });
      const inside = { x: 290, y: 200 };
      const outside = { x: 390, y: 200 };
      await expect.poll(() => sample(page, g, inside)).not.toEqual(await sample(page, g, { x: 100, y: 200 }));

      await clickToolButton(page, 'rectangular-selection');
      g = await geometry(page);
      await drag(page, g, { x: 250, y: 150 }, { x: 330, y: 250 });
      await waitForCommittedAnts(page, 'the tool-constraining selection');
      if (tool === 'gradient') {
        await clickToolButton(page, tool);
        await expectToolSelected(page, tool);
      } else {
        await selectTonal(page, tool);
        await expectToolSelected(page, tool);
        if (tool === 'burn') {
          await slider(page, /^Size/, '30');
          await slider(page, /^Exposure/, '60');
          await page.getByRole('combobox', { name: 'Range' }).selectOption('midtones');
        } else {
          await page.locator('#sponge-mode').selectOption('desaturate');
          await slider(page, /^Flow/, '100');
          await slider(page, /^Size/, '30');
          await slider(page, /^Hardness/, '100');
        }
      }
      await waitForCommittedAnts(page, 'the selection after switching tools');
      g = await geometry(page);
      const beforeInside = await sample(page, g, inside);
      const beforeOutside = await sample(page, g, outside);
      await drag(page, g, { x: 220, y: 200 }, { x: 430, y: 200 }, false);
      try {
        await expect
          .poll(() => sample(page, g, inside), { message: 'preview changes inside' })
          .not.toEqual(beforeInside);
        expect(await sample(page, g, outside), 'preview preserves the outside stroke path').toEqual(beforeOutside);
      } finally {
        await page.mouse.up();
      }
      await expect.poll(() => sample(page, g, inside), { message: 'commit changes inside' }).not.toEqual(beforeInside);
      const committed = await sample(page, g, inside);
      expect(await sample(page, g, outside), 'commit preserves outside').toEqual(beforeOutside);
      await page.getByTestId('undo-button').click();
      await expect.poll(() => sample(page, g, inside)).toEqual(beforeInside);
      expect(await sample(page, g, outside), 'undo preserves outside').toEqual(beforeOutside);
      await page.getByTestId('redo-button').click();
      await expect.poll(() => sample(page, g, inside)).toEqual(committed);
      expect(await sample(page, g, outside), 'redo preserves outside').toEqual(beforeOutside);
    });
  }
});
