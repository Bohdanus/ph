import { type Page, expect, test } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas, waitForCanvasRedraw } from './helpers/canvas-helpers';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

async function openWorkspace(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('main-preset-landscape-button').click();
  await expect(getWorkspaceCanvas(page), 'the selected starter document must be visible').toBeVisible();
  await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 1920 × 1080 px');
}

async function workspacePixelSnapshot(page: Page): Promise<{ width: number; height: number; png: string }> {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    return {
      width: canvas.width,
      height: canvas.height,
      png: canvas.toDataURL('image/png'),
    };
  });
}

async function actualMagnification(page: Page): Promise<number> {
  const workspace = page.getByTestId('workspace-container');
  const zoomArea = page.getByTestId('zoom-tool-area');
  const [fitScaleAttribute, viewScaleAttribute, devicePixelRatio] = await Promise.all([
    zoomArea.getAttribute('data-workspace-fit-scale'),
    workspace.getAttribute('data-view-effective-zoom'),
    page.evaluate(() => window.devicePixelRatio),
  ]);
  const fitScale = Number(fitScaleAttribute);
  const viewScale = Number(viewScaleAttribute);
  if (!fitScaleAttribute || !viewScaleAttribute || !Number.isFinite(fitScale) || !Number.isFinite(viewScale))
    throw new Error('Zoom surface fit or workspace view scale is missing');
  return fitScale * viewScale * devicePixelRatio;
}

test.describe('Zoom marquee', () => {
  test.use({ initialEntry: 'start-page' });

  test('moves and commits the Zoom marquee with Space while preserving view preferences', async ({ page }) => {
    await openWorkspace(page);

    await clickToolButton(page, 'brush');
    await expectToolSelected(page, 'brush');
    const canvas = getWorkspaceCanvas(page);
    const canvasBox = await canvas.boundingBox();
    expect(canvasBox, 'the starter canvas must be measurable for a sample stroke').not.toBeNull();
    if (!canvasBox) throw new Error('Starter canvas has no bounding box');
    const baselinePixels = await workspacePixelSnapshot(page);
    await drawLine(page, canvasBox, 150, 150, 350, 150);
    await waitForCanvasRedraw(page, canvasBox);
    const committedStrokePixels = await workspacePixelSnapshot(page);
    expect(committedStrokePixels.width).toBeGreaterThan(0);
    expect(committedStrokePixels.height).toBeGreaterThan(0);
    expect(committedStrokePixels.png).not.toBe(baselinePixels.png);
    await expect(page.getByTestId('undo-button')).toBeEnabled();
    await expect(page.getByTestId('redo-button')).toBeDisabled();

    await clickToolButton(page, 'zoom');
    await page.getByRole('button', { name: '100%', exact: true }).click();
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(1, 2);
    const startingMagnification = await actualMagnification(page);
    const workspaceContainer = page.getByTestId('workspace-container');
    const readViewTransform = () =>
      workspaceContainer.evaluate((element) => ({
        panX: element.getAttribute('data-view-pan-x'),
        panY: element.getAttribute('data-view-pan-y'),
        scale: element.getAttribute('data-view-effective-zoom'),
        rotation: element.getAttribute('data-view-rotation'),
      }));
    const viewBeforeMarquee = await readViewTransform();

    const scrubbyZoom = page.getByRole('checkbox', { name: 'Scrubby Zoom' });
    await scrubbyZoom.uncheck();
    await expect(scrubbyZoom).not.toBeChecked();

    const area = page.getByTestId('zoom-tool-area');
    const areaBox = await area.boundingBox();
    expect(areaBox, 'the Zoom tool gesture surface must be measurable').not.toBeNull();
    if (!areaBox) throw new Error('Zoom tool gesture surface has no bounding box');

    const startX = Math.round(areaBox.x + areaBox.width * 0.25);
    const startY = Math.round(areaBox.y + areaBox.height * 0.25);
    const availableWidth = areaBox.width * 0.71;
    const availableHeight = areaBox.height * 0.71;
    const initialWidth = Math.round(Math.min(120, availableWidth * 0.56));
    const initialHeight = Math.round(Math.min(90, availableHeight * 0.56));
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + initialWidth, startY + initialHeight, { steps: 8 });

    const marquee = page.getByTestId('zoom-marquee');
    await expect(marquee).toBeVisible();
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(1, 2);
    await expect.poll(readViewTransform).toEqual(viewBeforeMarquee);

    const beforeSpace = await marquee.boundingBox();
    expect(beforeSpace, 'the active Zoom marquee must be measurable').not.toBeNull();
    if (!beforeSpace) throw new Error('Zoom marquee has no bounding box');
    expect(beforeSpace.width).toBeGreaterThanOrEqual(4);
    expect(beforeSpace.height).toBeGreaterThanOrEqual(4);

    const spaceMoveX = Math.round(Math.min(32, availableWidth * 0.12));
    const spaceMoveY = Math.round(Math.min(24, availableHeight * 0.12));
    await page.keyboard.down('Space');
    await page.mouse.move(startX + initialWidth + spaceMoveX, startY + initialHeight + spaceMoveY);
    await expect
      .poll(async () => {
        const box = await marquee.boundingBox();
        return box ? Math.abs(box.x - beforeSpace.x - spaceMoveX) : Number.POSITIVE_INFINITY;
      })
      .toBeLessThan(2);

    const duringSpace = await marquee.boundingBox();
    expect(duringSpace, 'the moved Zoom marquee must remain measurable').not.toBeNull();
    if (!duringSpace) throw new Error('Moved Zoom marquee has no bounding box');
    expect(Math.abs(duringSpace.y - beforeSpace.y - spaceMoveY)).toBeLessThan(2);
    expect(Math.abs(duringSpace.width - beforeSpace.width)).toBeLessThan(2);
    expect(Math.abs(duringSpace.height - beforeSpace.height)).toBeLessThan(2);
    await expect.poll(readViewTransform).toEqual(viewBeforeMarquee);

    const resizeX = Math.round(Math.min(45, availableWidth * 0.18));
    const resizeY = Math.round(Math.min(35, availableHeight * 0.18));
    await page.keyboard.up('Space');
    await page.mouse.move(startX + initialWidth + spaceMoveX + resizeX, startY + initialHeight + spaceMoveY + resizeY);
    await expect
      .poll(async () => {
        const box = await marquee.boundingBox();
        return box ? Math.abs(box.width - duringSpace.width - resizeX) : Number.POSITIVE_INFINITY;
      })
      .toBeLessThan(2);

    const finalMarquee = await marquee.boundingBox();
    expect(finalMarquee, 'the resized Zoom marquee must be measurable').not.toBeNull();
    if (!finalMarquee) throw new Error('Resized Zoom marquee has no bounding box');
    expect(finalMarquee.width).toBeGreaterThanOrEqual(4);
    expect(finalMarquee.height).toBeGreaterThanOrEqual(4);
    expect(Math.abs(finalMarquee.x - duringSpace.x)).toBeLessThan(2);
    expect(Math.abs(finalMarquee.y - duringSpace.y)).toBeLessThan(2);
    expect(Math.abs(finalMarquee.height - duringSpace.height - resizeY)).toBeLessThan(2);
    await expect.poll(readViewTransform).toEqual(viewBeforeMarquee);
    expect(await workspacePixelSnapshot(page), 'a live zoom marquee must not mutate document pixels').toEqual(
      committedStrokePixels
    );

    const beforeView = await workspaceContainer.evaluate((element) => ({
      panX: Number(element.getAttribute('data-view-pan-x')),
      panY: Number(element.getAttribute('data-view-pan-y')),
      scale: Number(element.getAttribute('data-view-effective-zoom')),
      rotation: Number(element.getAttribute('data-view-rotation')),
    }));
    expect(beforeView.rotation).toBeCloseTo(0, 3);
    const fitScale = Number(await area.getAttribute('data-workspace-fit-scale'));
    expect(Number.isFinite(fitScale) && fitScale > 0, 'the Zoom surface must expose its live fit scale').toBe(true);
    const beforeViewport = await area.evaluate((element) => {
      const viewportElement = element as HTMLElement;
      const rect = viewportElement.getBoundingClientRect();
      return {
        x: rect.left + viewportElement.clientLeft,
        y: rect.top + viewportElement.clientTop,
        width: viewportElement.clientWidth + rect.width - viewportElement.offsetWidth,
        height: viewportElement.clientHeight + rect.height - viewportElement.offsetHeight,
      };
    });
    const expectedMagnification =
      startingMagnification *
      Math.min(beforeViewport.width / finalMarquee.width, beforeViewport.height / finalMarquee.height);
    const centerX = beforeViewport.x + beforeViewport.width / 2;
    const centerY = beforeViewport.y + beforeViewport.height / 2;
    const marqueeCenterX = finalMarquee.x + finalMarquee.width / 2;
    const marqueeCenterY = finalMarquee.y + finalMarquee.height / 2;
    const beforeCssScale = fitScale * beforeView.scale;
    const selectedPointX = (marqueeCenterX - centerX - beforeView.panX) / beforeCssScale;
    const selectedPointY = (marqueeCenterY - centerY - beforeView.panY) / beforeCssScale;

    await page.mouse.up();
    await expect(marquee).toHaveCount(0);
    await expectToolSelected(page, 'zoom');
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(expectedMagnification, 1);
    await expect(scrubbyZoom).not.toBeChecked();
    const afterView = await workspaceContainer.evaluate((element) => ({
      panX: Number(element.getAttribute('data-view-pan-x')),
      panY: Number(element.getAttribute('data-view-pan-y')),
      scale: Number(element.getAttribute('data-view-effective-zoom')),
    }));
    const afterFitScale = Number(await area.getAttribute('data-workspace-fit-scale'));
    const afterViewport = await area.evaluate((element) => {
      const viewportElement = element as HTMLElement;
      const rect = viewportElement.getBoundingClientRect();
      return {
        x: rect.left + viewportElement.clientLeft,
        y: rect.top + viewportElement.clientTop,
        width: viewportElement.clientWidth + rect.width - viewportElement.offsetWidth,
        height: viewportElement.clientHeight + rect.height - viewportElement.offsetHeight,
      };
    });
    const afterCenterX = afterViewport.x + afterViewport.width / 2;
    const afterCenterY = afterViewport.y + afterViewport.height / 2;
    expect(
      Number.isFinite(afterFitScale) && afterFitScale > 0,
      'the Zoom surface must retain a positive fit scale'
    ).toBe(true);
    const centeredPointX = afterCenterX + afterView.panX + afterFitScale * afterView.scale * selectedPointX;
    const centeredPointY = afterCenterY + afterView.panY + afterFitScale * afterView.scale * selectedPointY;
    expect(Math.abs(centeredPointX - afterCenterX)).toBeLessThan(2);
    expect(Math.abs(centeredPointY - afterCenterY)).toBeLessThan(2);
    // View gestures and the Pixel Grid are presentation state: they preserve document pixels and add no history entry.
    expect(await workspacePixelSnapshot(page)).toEqual(committedStrokePixels);
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    const pixelGrid = page.getByRole('checkbox', { name: 'Pixel Grid' });
    const overlay = page.getByTestId('pixel-grid-overlay');
    const preset = page.getByRole('combobox', { name: 'Zoom preset' });
    await preset.selectOption({ label: '600%' });
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid, 'Pixel Grid is enabled by default above 500%').toBeChecked();
    await expect(overlay, 'the default Pixel Grid is visible above 500%').toBeVisible();

    await pixelGrid.uncheck();
    await expect(pixelGrid).not.toBeChecked();
    await expect(overlay).not.toBeVisible();
    await pixelGrid.check();
    await expect(overlay).toBeVisible();
    await pixelGrid.uncheck();
    await expect(overlay).not.toBeVisible();
    await page.getByRole('button', { name: 'Fit On Screen', exact: true }).click();
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-view-effective-zoom', '1');
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid).not.toBeChecked();
    await expect(overlay).not.toBeVisible();

    await preset.selectOption({ label: '600%' });
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(pixelGrid).not.toBeChecked();
    await expect(overlay).not.toBeVisible();
    await pixelGrid.check();
    await expect(overlay).toBeVisible();
    await page.getByRole('button', { name: 'Fit On Screen', exact: true }).click();
    await expect(pixelGrid).toBeChecked();
    await expect(overlay).not.toBeVisible();
    await preset.selectOption({ label: '600%' });
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(overlay).toBeVisible();
    expect(await workspacePixelSnapshot(page)).toEqual(committedStrokePixels);

    const viewBeforeHistory = await readViewTransform();
    await page.getByTestId('undo-button').click();
    await expect(page.getByTestId('redo-button')).toBeEnabled();
    await expect.poll(async () => (await workspacePixelSnapshot(page)).png).toBe(baselinePixels.png);
    await expect.poll(readViewTransform).toEqual(viewBeforeHistory);
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid).toBeChecked();
    await expect(overlay).toBeVisible();
    await page.getByTestId('redo-button').click();
    await expect.poll(async () => (await workspacePixelSnapshot(page)).png).toBe(committedStrokePixels.png);
    await expect.poll(readViewTransform).toEqual(viewBeforeHistory);
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid).toBeChecked();
    await expect(overlay).toBeVisible();
  });

  test('applies the app-specific 1.25x click step from a small preset without creating a marquee or history entry', async ({
    page,
  }) => {
    await openWorkspace(page);
    await clickToolButton(page, 'zoom');

    const preset = page.getByRole('combobox', { name: 'Zoom preset' });
    const area = page.getByTestId('zoom-tool-area');
    await preset.selectOption({ label: '12.5%' });
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(0.125, 3);

    const areaBox = await area.boundingBox();
    expect(areaBox, 'the Zoom tool gesture surface must be measurable').not.toBeNull();
    if (!areaBox) throw new Error('Zoom tool gesture surface has no bounding box');
    const workspaceContainer = page.getByTestId('workspace-container');
    const beforeView = await workspaceContainer.evaluate((element) => ({
      panX: Number(element.getAttribute('data-view-pan-x')),
      panY: Number(element.getAttribute('data-view-pan-y')),
      scale: Number(element.getAttribute('data-view-effective-zoom')),
    }));
    const beforeViewport = await workspaceContainer.evaluate((element) => {
      const viewportElement = element as HTMLElement;
      const rect = viewportElement.getBoundingClientRect();
      return {
        x: rect.left + viewportElement.clientLeft,
        y: rect.top + viewportElement.clientTop,
        width: viewportElement.clientWidth + rect.width - viewportElement.offsetWidth,
        height: viewportElement.clientHeight + rect.height - viewportElement.offsetHeight,
      };
    });
    const fitScale = Number(await area.getAttribute('data-workspace-fit-scale'));
    expect(Number.isFinite(fitScale) && fitScale > 0, 'the Zoom surface must expose its live fit scale').toBe(true);
    const clickX = Math.round(areaBox.x + areaBox.width * 0.35);
    const clickY = Math.round(areaBox.y + areaBox.height * 0.4);
    const beforeCenterX = beforeViewport.x + beforeViewport.width / 2;
    const beforeCenterY = beforeViewport.y + beforeViewport.height / 2;
    const beforeCssScale = fitScale * beforeView.scale;
    const clickedPointX = (clickX - beforeCenterX - beforeView.panX) / beforeCssScale;
    const clickedPointY = (clickY - beforeCenterY - beforeView.panY) / beforeCssScale;
    await page.mouse.click(clickX, clickY);

    await expect(page.getByTestId('zoom-marquee')).toHaveCount(0);
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(0.15625, 3);
    await expect(page.locator('label[for="view-zoom-slider"]')).toHaveText('Zoom 16%');
    const afterView = await workspaceContainer.evaluate((element) => ({
      panX: Number(element.getAttribute('data-view-pan-x')),
      panY: Number(element.getAttribute('data-view-pan-y')),
      scale: Number(element.getAttribute('data-view-effective-zoom')),
    }));
    const afterFitScale = Number(await area.getAttribute('data-workspace-fit-scale'));
    const afterViewport = await workspaceContainer.evaluate((element) => {
      const viewportElement = element as HTMLElement;
      const rect = viewportElement.getBoundingClientRect();
      return {
        x: rect.left + viewportElement.clientLeft,
        y: rect.top + viewportElement.clientTop,
        width: viewportElement.clientWidth + rect.width - viewportElement.offsetWidth,
        height: viewportElement.clientHeight + rect.height - viewportElement.offsetHeight,
      };
    });
    const afterCenterX = afterViewport.x + afterViewport.width / 2;
    const afterCenterY = afterViewport.y + afterViewport.height / 2;
    const clickedPointAfterZoomX = afterCenterX + afterView.panX + afterFitScale * afterView.scale * clickedPointX;
    const clickedPointAfterZoomY = afterCenterY + afterView.panY + afterFitScale * afterView.scale * clickedPointY;
    expect(Math.abs(clickedPointAfterZoomX - clickX)).toBeLessThan(2);
    expect(Math.abs(clickedPointAfterZoomY - clickY)).toBeLessThan(2);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('keeps Zoom preferences when switching between Zoom and Hand tools', async ({ page }) => {
    await openWorkspace(page);
    await clickToolButton(page, 'zoom');

    const scrubbyZoom = page.getByRole('checkbox', { name: 'Scrubby Zoom' });
    const pixelGrid = page.getByRole('checkbox', { name: 'Pixel Grid' });
    const overlay = page.getByTestId('pixel-grid-overlay');
    const preset = page.getByRole('combobox', { name: 'Zoom preset' });
    await preset.selectOption({ label: '600%' });
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(overlay).toBeVisible();

    await scrubbyZoom.uncheck();
    await pixelGrid.uncheck();
    await expect(overlay).not.toBeVisible();

    await clickToolButton(page, 'hand');
    await expectToolSelected(page, 'hand');
    await clickToolButton(page, 'zoom');
    await expectToolSelected(page, 'zoom');
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid).not.toBeChecked();
    await expect(overlay).not.toBeVisible();

    await pixelGrid.check();
    await expect(overlay).toBeVisible();
    await clickToolButton(page, 'hand');
    await expectToolSelected(page, 'hand');
    await clickToolButton(page, 'zoom');
    await expectToolSelected(page, 'zoom');
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(6, 2);
    await expect(scrubbyZoom).not.toBeChecked();
    await expect(pixelGrid).toBeChecked();
    await expect(overlay).toBeVisible();
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('caps a tight zoom marquee at the 3200% maximum', async ({ page }) => {
    await openWorkspace(page);
    await clickToolButton(page, 'zoom');
    await page.getByRole('button', { name: '100%', exact: true }).click();
    await expect.poll(() => actualMagnification(page)).toBeCloseTo(1, 2);

    const scrubbyZoom = page.getByRole('checkbox', { name: 'Scrubby Zoom' });
    await scrubbyZoom.uncheck();
    const area = page.getByTestId('zoom-tool-area');
    const areaBox = await area.boundingBox();
    expect(areaBox, 'the Zoom tool gesture surface must be measurable').not.toBeNull();
    if (!areaBox) throw new Error('Zoom tool gesture surface has no bounding box');

    const startX = Math.round(areaBox.x + areaBox.width * 0.25);
    const startY = Math.round(areaBox.y + areaBox.height * 0.25);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 8, startY + 8, { steps: 4 });
    await expect(page.getByTestId('zoom-marquee')).toBeVisible();
    await page.mouse.up();

    await expect.poll(() => actualMagnification(page)).toBeCloseTo(32, 2);
    await expect(page.locator('label[for="view-zoom-slider"]')).toHaveText('Zoom 3200%');
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });
});
