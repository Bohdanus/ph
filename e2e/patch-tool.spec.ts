import { expect, test } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  drawLine,
  drawLineFromDocument,
  getWorkspaceCanvas,
  readWorkspaceDocumentSize,
} from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

test.describe('Patch Tool', () => {
  test.use({ viewport: { width: 1600, height: 1200 } });

  test('preserves an active selection, drags a donor area, and replays one raster action', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('workspace canvas has no bounding box');

    await clickToolButton(page, 'draw');
    await drawLine(page, box, 220, 180, 240, 180, { steps: 4 });
    await clickToolButton(page, 'rectangular-selection');
    await drawLine(page, box, 260, 190, 300, 225, { steps: 8 });
    await openToolFlyout(page, 'spot-healing');
    await selectFromFlyout(page, { toolName: 'patch', label: 'Patch Tool' });
    await expect(page.locator('#patch-mode')).toHaveValue('source');

    await drawLine(page, box, 280, 207, 350, 207, { steps: 8 });

    const undo = page.getByTestId('undo-button');
    const redo = page.getByTestId('redo-button');
    await expect(undo, 'Patch must commit through the history path').toBeEnabled();
    await undo.click();
    await expect(undo, 'the first undo must remove Patch, leaving the selection').toBeEnabled();
    await undo.click();
    await expect(undo, 'the second undo must remove the selection, leaving the draw stroke').toBeEnabled();
    await undo.click();
    await expect(undo).toBeDisabled();
    await expect(redo).toBeEnabled();
    await redo.click();
    await redo.click();
    await redo.click();
    await expect(undo).toBeEnabled();
  });

  test('adds no history for a click, or for a drag released where it started', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('workspace canvas has no bounding box');

    await clickToolButton(page, 'draw');
    await drawLine(page, box, 220, 180, 240, 180, { steps: 4 });
    await clickToolButton(page, 'rectangular-selection');
    await drawLine(page, box, 260, 190, 300, 225, { steps: 8 });
    await openToolFlyout(page, 'spot-healing');
    await selectFromFlyout(page, { toolName: 'patch', label: 'Patch Tool' });

    await page.mouse.click(box.x + 280, box.y + 207);
    await page.mouse.move(box.x + 280, box.y + 207);
    await page.mouse.down();
    await page.mouse.move(box.x + 350, box.y + 207, { steps: 8 });
    await page.mouse.move(box.x + 280, box.y + 207, { steps: 8 });
    await page.mouse.up();

    // Only the stroke and the selection are on the timeline.
    const undo = page.getByTestId('undo-button');
    await undo.click();
    await undo.click();
    await expect(undo).toBeDisabled();
  });

  test('releases exactly the previewed pixels, and Escape drops a drag and nothing else', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    // A white photo with one dark blemish.
    const png = await page.evaluate(() => {
      const source = document.createElement('canvas');
      source.width = 800;
      source.height = 600;
      const context = source.getContext('2d')!;
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 800, 600);
      context.fillStyle = '#000000';
      context.fillRect(220, 170, 30, 20);
      return source.toDataURL('image/png').split(',')[1];
    });
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await acceptDiscardPromptIfPresent(page);
    await (await chooser).setFiles({ name: 'blemish.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    const size = { width: 800, height: 600 };
    await expect.poll(() => readWorkspaceDocumentSize(page, 'Patch blemish')).toEqual(size);
    await page.getByTestId('layers-convert-background-button').click();
    await expect(page.getByTestId('layers-convert-background-button')).toHaveCount(0);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('workspace canvas has no bounding box');
    await clickToolButton(page, 'rectangular-selection');
    await drawLineFromDocument(page, box, 200, 150, 270, 210, { steps: 8 }, size);
    await openToolFlyout(page, 'spot-healing');
    await selectFromFlyout(page, { toolName: 'patch', label: 'Patch Tool' });

    /** The red channel at the middle of the blemish. */
    const blemish = () =>
      canvas.evaluate((node) => {
        const shown = node as HTMLCanvasElement;
        const x = Math.floor((235 * shown.width) / 800);
        const y = Math.floor((180 * shown.height) / 600);
        return shown.getContext('2d')!.getImageData(x, y, 1, 1).data[0];
      });
    const start = documentToCanvasOffset(box, 235, 180, size);
    const clean = documentToCanvasOffset(box, 435, 180, size);
    const dragToCleanArea = async () => {
      await page.mouse.move(box.x + start.x, box.y + start.y);
      await page.mouse.down();
      await page.mouse.move(box.x + clean.x, box.y + clean.y, { steps: 8 });
    };
    expect(await blemish()).toBeLessThan(40);

    await dragToCleanArea();
    // The feathered patch leaves the middle grey, not white.
    await expect.poll(blemish).toBeGreaterThan(60);
    await page.keyboard.press('Escape');
    await expect.poll(blemish).toBeLessThan(40);
    await page.mouse.up();
    expect(await blemish()).toBeLessThan(40);

    await dragToCleanArea();
    await expect.poll(blemish).toBeGreaterThan(60);
    const previewed = await canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL());
    await page.mouse.up();
    const rows = page.getByRole('listitem', { name: 'Click to go back to this state' });
    await expect(rows.filter({ hasText: 'Patch' })).toHaveCount(1);
    expect(await canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL())).toBe(previewed);

    await page.getByTestId('undo-button').click();
    await expect.poll(blemish).toBeLessThan(40);
    // The selection outlived the Escape: it is still the step under the patch.
    await expect(rows.filter({ hasText: 'Selection' })).toHaveCount(1);
  });
});
