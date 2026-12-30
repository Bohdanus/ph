import { expect, test, type Locator, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-1902: with Move active, arrow keys on a focused Opacity or Fill slider moved the layer instead of stepping it.
const HISTORY_ROW_TITLE = 'Click to go back to this state';

/** Row names without the marker the current row carries. */
const stepNames = async (rows: Locator) => (await rows.allTextContents()).map((text) => text.replace('👈', '').trim());

async function paintedLayerWithMoveTool(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.getByTestId('layers-new-layer-button').click();
  await clickToolButton(page, 'draw');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, 120, 140, 300, 220, { steps: 8 });
  await clickToolButton(page, 'reposition');
  return page.getByTitle(HISTORY_ROW_TITLE);
}

for (const { summary, label } of [
  { summary: 'layer-opacity-summary', label: 'Layer opacity' },
  { summary: 'layer-fill-opacity-summary', label: 'Layer fill opacity' },
]) {
  test(`arrows step the focused ${label} slider and leave the layer where it is`, async ({ page }) => {
    const historyRows = await paintedLayerWithMoveTool(page);
    const before = await stepNames(historyRows);
    await page.getByTestId(summary).click();
    const slider = page.getByRole('slider', { name: label, exact: true });
    await slider.focus();
    await expect(slider).toHaveValue('100');

    for (const [key, value] of [
      ['ArrowLeft', '99'],
      ['ArrowDown', '98'],
      ['ArrowRight', '99'],
      ['ArrowUp', '100'],
      ['Shift+ArrowLeft', '99'],
    ]) {
      await page.keyboard.press(key);
      await expect(slider, key).toHaveValue(value);
    }

    // One history step per released key, none of them a move.
    await expect(historyRows).toHaveCount(before.length + 5);
    const added = (await stepNames(historyRows)).slice(before.length);
    expect(new Set(added), 'only the slider’s own step').toEqual(
      new Set([`set ${label === 'Layer opacity' ? 'layer opacity' : 'layer fill opacity'}`])
    );

    // Losing the slider does not hand its key to a layer.
    await slider.blur();
    await page.keyboard.press('ArrowRight');
    expect(await stepNames(historyRows)).toEqual([...before, ...added]);
    await page.getByTestId('workspace-container').focus();
    await page.keyboard.press('ArrowRight');
    await expect(historyRows).toHaveCount(before.length + 6);
    const last = (await stepNames(historyRows)).at(-1);
    expect(last, 'a move is a different kind of step').not.toBe(added[0]);
  });
}
