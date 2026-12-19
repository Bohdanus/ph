/**
 * Ordinary tool commits, undos and redos must preserve the workspace document size.
 * A crop intentionally changes that frame, and undo/redo must restore each respective
 * size; opening a document must use its imported dimensions. These are measured through
 * the real UI, so a re-allocation hidden by runtime `Layer` objects still fails here.
 *
 * Written as a reproduction first (`zzz-probe-`, logged, no assertions) and kept as a
 * regression test once it had caught the defect it was built for. The measurements
 * are the assertions now; the logs stay, because a trajectory is what a future
 * failure needs to be read against.
 */
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { test } from './fixtures/extended-test';

import { type BoundingBox, documentToCanvasOffset, drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

type Size = { width: number; height: number };

async function canvasBox(page: Page): Promise<BoundingBox> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no box');
  return box;
}

type DisplayMetrics = {
  canvasBox: BoundingBox;
  canvasStyle: { width: string; height: string; objectFit: string; objectPosition: string };
  fit: { scale: number; offsetX: number; offsetY: number; viewZoom: number; panX: number; panY: number };
  fitValidation: { matches: boolean; actual: PublishedFitAlignment; expected: PublishedFitAlignment };
  containerViewport: BoundingBox;
  documentRect: { x: number; y: number; width: number; height: number };
  page: { clientWidth: number; clientHeight: number; scrollWidth: number; scrollHeight: number };
};

type PublishedFit = {
  scale: number;
  offsetX: number;
  offsetY: number;
  outerWidth: number;
  outerHeight: number;
  documentWidth: number;
  documentHeight: number;
  rectX: number;
  rectY: number;
  viewZoom: number;
  panX: number;
  panY: number;
};

type PublishedFitAlignment = Pick<
  PublishedFit,
  | 'documentWidth'
  | 'documentHeight'
  | 'rectX'
  | 'rectY'
  | 'outerWidth'
  | 'outerHeight'
  | 'scale'
  | 'offsetX'
  | 'offsetY'
>;

function cssPixel(value: number): number {
  return Math.round(value * 1000) / 1000;
}

async function publishedFit(page: Page): Promise<PublishedFit> {
  return await page.getByTestId('workspace-container').evaluate((node) => {
    const read = (name: string) => {
      const raw = node.getAttribute(name);
      if (raw === null) throw new Error(`The app has not published ${name}`);
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`The app published invalid ${name}: ${raw}`);
      return value;
    };
    return {
      scale: read('data-fit-scale'),
      offsetX: read('data-fit-offset-x'),
      offsetY: read('data-fit-offset-y'),
      outerWidth: read('data-fit-outer-width'),
      outerHeight: read('data-fit-outer-height'),
      documentWidth: read('data-fit-document-width'),
      documentHeight: read('data-fit-document-height'),
      rectX: read('data-fit-rect-x'),
      rectY: read('data-fit-rect-y'),
      viewZoom: read('data-view-effective-zoom'),
      panX: read('data-view-pan-x'),
      panY: read('data-view-pan-y'),
    };
  });
}

/** The rendered document bounds plus the canvas layout and page geometry around it. */
async function displayMetrics(page: Page, documentSize: Size): Promise<DisplayMetrics> {
  const canvas = getWorkspaceCanvas(page);
  const container = page.getByTestId('workspace-container');
  const box = await canvasBox(page);
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
    throw new Error(`The workspace canvas has invalid bounds: ${JSON.stringify(box)}`);
  }
  const canvasStyle = await canvas.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      width: style.width,
      height: style.height,
      objectFit: style.objectFit,
      objectPosition: style.objectPosition,
    };
  });
  if (canvasStyle.objectFit !== 'contain') {
    throw new Error(`The workspace canvas uses unexpected object-fit: ${canvasStyle.objectFit}`);
  }
  if (canvasStyle.objectPosition !== '50% 50%') {
    throw new Error(`The workspace canvas uses unexpected object-position: ${canvasStyle.objectPosition}`);
  }

  const rotationAttribute = await page.getByTestId('workspace-container').getAttribute('data-view-rotation');
  if (rotationAttribute === null) throw new Error('The workspace container has no view-rotation measurement');
  const rotation = Number(rotationAttribute);
  if (!Number.isFinite(rotation) || rotation !== 0) {
    throw new Error(`The document bounds probe requires an unrotated view, got ${rotationAttribute}`);
  }

  const containerViewport = await container.evaluate((node) => {
    if (!(node instanceof HTMLElement)) throw new Error('The workspace container is not an HTML element');
    const rect = node.getBoundingClientRect();
    const borderWidth = node.offsetWidth > 0 ? node.offsetWidth : Math.round(rect.width);
    const borderHeight = node.offsetHeight > 0 ? node.offsetHeight : Math.round(rect.height);
    return {
      x: rect.left + node.clientLeft,
      y: rect.top + node.clientTop,
      width: Math.max(0, node.clientWidth + rect.width - borderWidth),
      height: Math.max(0, node.clientHeight + rect.height - borderHeight),
    };
  });
  const expectedFit = {
    documentWidth: documentSize.width,
    documentHeight: documentSize.height,
    rectX: containerViewport.x,
    rectY: containerViewport.y,
    outerWidth: containerViewport.width,
    outerHeight: containerViewport.height,
    scale: Math.min(containerViewport.width / documentSize.width, containerViewport.height / documentSize.height),
  };
  const expectedFitWithOffsets: PublishedFitAlignment = {
    ...expectedFit,
    offsetX: (containerViewport.width - documentSize.width * expectedFit.scale) / 2,
    offsetY: (containerViewport.height - documentSize.height * expectedFit.scale) / 2,
  };
  const fitSnapshot = async (): Promise<PublishedFitAlignment> => {
    const fit = await publishedFit(page);
    return {
      documentWidth: fit.documentWidth,
      documentHeight: fit.documentHeight,
      rectX: fit.rectX,
      rectY: fit.rectY,
      outerWidth: fit.outerWidth,
      outerHeight: fit.outerHeight,
      scale: fit.scale,
      offsetX: fit.offsetX,
      offsetY: fit.offsetY,
    };
  };
  const actualFit = await fitSnapshot();
  const fitValidation = {
    matches: (Object.keys(expectedFitWithOffsets) as (keyof PublishedFitAlignment)[]).every(
      (key) => actualFit[key] === expectedFitWithOffsets[key]
    ),
    actual: actualFit,
    expected: expectedFitWithOffsets,
  };
  const fit = await publishedFit(page);
  if (fit.scale <= 0 || fit.viewZoom <= 0) {
    throw new Error(`The app published an invalid display scale: ${JSON.stringify(fit)}`);
  }
  const viewportCenterX = fit.rectX + fit.outerWidth / 2;
  const viewportCenterY = fit.rectY + fit.outerHeight / 2;
  const documentOriginX = fit.rectX + fit.offsetX;
  const documentOriginY = fit.rectY + fit.offsetY;
  // Main applies translate and scale around the workspace center; rotation is excluded above.
  const documentRect = {
    x: viewportCenterX + fit.panX + (documentOriginX - viewportCenterX) * fit.viewZoom,
    y: viewportCenterY + fit.panY + (documentOriginY - viewportCenterY) * fit.viewZoom,
    width: fit.documentWidth * fit.scale * fit.viewZoom,
    height: fit.documentHeight * fit.scale * fit.viewZoom,
  };
  const pageSize = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    clientHeight: document.documentElement.clientHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  }));
  return {
    canvasBox: {
      x: cssPixel(box.x),
      y: cssPixel(box.y),
      width: cssPixel(box.width),
      height: cssPixel(box.height),
    },
    canvasStyle,
    fit: {
      scale: cssPixel(fit.scale),
      offsetX: cssPixel(fit.offsetX),
      offsetY: cssPixel(fit.offsetY),
      viewZoom: cssPixel(fit.viewZoom),
      panX: cssPixel(fit.panX),
      panY: cssPixel(fit.panY),
    },
    fitValidation,
    containerViewport: {
      x: cssPixel(fit.rectX),
      y: cssPixel(fit.rectY),
      width: cssPixel(fit.outerWidth),
      height: cssPixel(fit.outerHeight),
    },
    documentRect: {
      x: cssPixel(documentRect.x),
      y: cssPixel(documentRect.y),
      width: cssPixel(documentRect.width),
      height: cssPixel(documentRect.height),
    },
    page: pageSize,
  };
}

/** Waits for the workspace to publish a fit aligned with its current DOM geometry. */
async function settledDisplayMetrics(page: Page, documentSize: Size): Promise<DisplayMetrics> {
  let latest: DisplayMetrics | undefined;
  await expect
    .poll(async () => {
      latest = await displayMetrics(page, documentSize);
      return latest.fitValidation;
    }, 'the app-published fit matches the current document and canvas')
    .toMatchObject({ matches: true });
  if (!latest) throw new Error('Display metrics were not read while waiting for the workspace fit');
  return latest;
}

/** Physical pixel dimensions of the workspace canvas element. */
async function backingStore(page: Page): Promise<Size> {
  return await getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    return { width: canvas.width, height: canvas.height };
  });
}

/** Logical document dimensions published by the app, independent of the display DPR. */
async function logicalDocumentSize(page: Page): Promise<Size> {
  const fit = await publishedFit(page);
  return { width: fit.documentWidth, height: fit.documentHeight };
}

async function expectBackingStoreMatchesDocument(page: Page, documentSize: Size): Promise<void> {
  const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
  await expect
    .poll(() => backingStore(page), 'workspace canvas backing store matches the document at device scale')
    .toEqual({
      width: Math.round(documentSize.width * devicePixelRatio),
      height: Math.round(documentSize.height * devicePixelRatio),
    });
}

async function readDocumentPixel(page: Page, point: { x: number; y: number }, documentSize: Size): Promise<number[]> {
  return await getWorkspaceCanvas(page).evaluate(
    (node, input) => {
      const canvas = node as HTMLCanvasElement;
      const probeWindow = window as typeof window & { __canvasGrowthPixelProbe?: HTMLCanvasElement };
      const samplingCanvas = (probeWindow.__canvasGrowthPixelProbe ??= document.createElement('canvas'));
      if (samplingCanvas.width !== canvas.width || samplingCanvas.height !== canvas.height) {
        samplingCanvas.width = canvas.width;
        samplingCanvas.height = canvas.height;
      }
      const context = samplingCanvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('The workspace canvas has no 2D context');

      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, samplingCanvas.width, samplingCanvas.height);
      context.drawImage(canvas, 0, 0);
      const scale = canvas.width / input.documentSize.width;
      if (canvas.height !== input.documentSize.height * scale) {
        throw new Error(`Unexpected workspace backing scale ${scale}`);
      }
      const x = Math.round(input.point.x * scale);
      const y = Math.round(input.point.y * scale);
      return Array.from(context.getImageData(x, y, 1, 1).data);
    },
    { point, documentSize }
  );
}

async function expectDarkDocumentPixel(page: Page, point: { x: number; y: number }, documentSize: Size): Promise<void> {
  await expect
    .poll(async () => {
      const [red = 255, green = 255, blue = 255, alpha = 0] = await readDocumentPixel(page, point, documentSize);
      return alpha > 0 && Math.max(red, green, blue) < 80;
    })
    .toBe(true);
}

/** The Footer's `totalSize` readout, excluding the independent development status seam. */
async function footerDimensions(page: Page): Promise<string> {
  const text = await page.getByTestId('footer-dimensions').textContent();
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Uses the Crop tool to drag a rectangle in document coordinates (which can extend beyond
 * document bounds), then commits with Enter. The document coordinates are mapped to canvas
 * coordinates via containFit, allowing the crop tool to receive coordinates outside the frame.
 * Returns the document size after the crop.
 */
async function cropInDocument(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  initialDocumentSize: Size = { width: 800, height: 600 },
  documentFrame: { x: number; y: number } = { x: 0, y: 0 }
): Promise<Size> {
  await clickToolButton(page, 'crop');
  await expect(page.locator('#aspect-ratio')).toBeVisible();

  const box = await canvasBox(page);
  const start = documentToCanvasOffset(box, from.x, from.y, initialDocumentSize, documentFrame);
  const end = documentToCanvasOffset(box, to.x, to.y, initialDocumentSize, documentFrame);
  await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 10 });
  await page.keyboard.press('Enter');
  await expect
    .poll(() => logicalDocumentSize(page), 'the crop changes the document frame')
    .not.toEqual(initialDocumentSize);
  return await logicalDocumentSize(page);
}

/** Draws at local pixel coordinates in the current document frame, including after a crop. */
async function dragInDocument(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  // `documentToCanvasOffset` defaults to the SEEDED 800x600 document, so any probe on a
  // document of another size has to pass that size or the gesture lands on the wrong pixels.
  documentSize: Size = { width: 800, height: 600 }
) {
  const box = await canvasBox(page);
  const start = documentToCanvasOffset(box, from.x, from.y, documentSize);
  const end = documentToCanvasOffset(box, to.x, to.y, documentSize);
  await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 10 });
}

test.describe('document size across many tool commits', () => {
  test('10 rectangle commits, then 10 undos and 10 redos, never move the document size', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    // The app boots with one bedrock background layer, so the row count starts at 1 and
    // each shape commit adds one.
    const baselineRows = await page.getByTestId('layer-row').count();
    console.log(
      `[PW-PROBE] baseline document=${JSON.stringify(baseline)} backingStore=${JSON.stringify(baselineBackingStore)} footer="${baselineFooter}" layerRows=${baselineRows}`
    );

    const rows: Array<{ step: string; backingStore: Size; footer: string; layerRows: number }> = [];

    for (let i = 0; i < 10; i += 1) {
      // A 5x2 grid that fits inside 800x600: max corner is (740, 490). A drag that leaves
      // the document is dropped by the app and would read as a failed commit.
      const from = { x: 20 + (i % 5) * 150, y: 20 + Math.floor(i / 5) * 270 };
      const to = { x: from.x + 120, y: from.y + 200 };
      await dragInDocument(page, from, to);
      // The commit is proved by the layer row count, NOT by dragShape's screenshot wait
      // (that clip sees the tool overlay, so it proves the drag and not the commit).
      const expectedRows = baselineRows + 1 + i;
      await expect(page.getByTestId('layer-row'), `commit ${i + 1} did not add a layer`).toHaveCount(expectedRows);
      const size = await backingStore(page);
      const footer = await footerDimensions(page);
      rows.push({ step: `commit-${i + 1}`, backingStore: size, footer, layerRows: expectedRows });
      console.log(
        `[PW-PROBE] commit-${i + 1} backingStore=${JSON.stringify(size)} footer="${footer}" rows=${expectedRows}`
      );
      expect(size, `backing store moved after commit ${i + 1}`).toEqual(baselineBackingStore);
      expect(footer, `footer totalSize moved after commit ${i + 1}`).toBe(baselineFooter);
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after commit ${i + 1}`)
        .toEqual(baselineDisplay);
    }

    for (let k = 0; k < 10; k += 1) {
      await page.keyboard.press('ControlOrMeta+z');
      const expectedRows = baselineRows + 9 - k;
      await expect(page.getByTestId('layer-row'), `undo ${k + 1} did not remove a layer`).toHaveCount(expectedRows);
      const size = await backingStore(page);
      const footer = await footerDimensions(page);
      console.log(
        `[PW-PROBE] undo-${k + 1} backingStore=${JSON.stringify(size)} footer="${footer}" rows=${expectedRows}`
      );
      expect(size, `backing store moved after undo ${k + 1}`).toEqual(baselineBackingStore);
      expect(footer, `footer totalSize moved after undo ${k + 1}`).toBe(baselineFooter);
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after undo ${k + 1}`)
        .toEqual(baselineDisplay);
    }

    for (let k = 0; k < 10; k += 1) {
      await page.keyboard.press('ControlOrMeta+Shift+z');
      const expectedRows = baselineRows + 1 + k;
      await expect(page.getByTestId('layer-row'), `redo ${k + 1} did not restore a layer`).toHaveCount(expectedRows);
      const size = await backingStore(page);
      const footer = await footerDimensions(page);
      console.log(
        `[PW-PROBE] redo-${k + 1} backingStore=${JSON.stringify(size)} footer="${footer}" rows=${expectedRows}`
      );
      expect(size, `backing store moved after redo ${k + 1}`).toEqual(baselineBackingStore);
      expect(footer, `footer totalSize moved after redo ${k + 1}`).toBe(baselineFooter);
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after redo ${k + 1}`)
        .toEqual(baselineDisplay);
    }

    console.log(`[PW-PROBE-SUMMARY] ${JSON.stringify({ baseline, baselineBackingStore, rows: rows.length })}`);
  });

  test('12 Draw commits never expand the workspace row', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await clickToolButton(page, 'draw');

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    const baselineRows = await page.getByTestId('layer-row').count();

    for (let i = 0; i < 12; i += 1) {
      const from = { x: 80 + (i % 4) * 180, y: 80 + Math.floor(i / 4) * 120 };
      const to = { x: from.x + 80, y: from.y + 12 };
      await dragInDocument(page, from, to);
      await expect(page.getByTestId('layer-row'), `Draw commit ${i + 1}`).toHaveCount(baselineRows + 1 + i);
      await expect
        .poll(() => backingStore(page), `backing store after Draw commit ${i + 1}`)
        .toEqual(baselineBackingStore);
      await expect.poll(() => footerDimensions(page), `Footer after Draw commit ${i + 1}`).toBe(baselineFooter);
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after Draw commit ${i + 1}`)
        .toEqual(baselineDisplay);
    }
  });

  test('a crop, then more shape commits, then undo/redo', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    const baselineRows = await page.getByTestId('layer-row').count();
    console.log(
      `[PW-CROP] baseline document=${JSON.stringify(baseline)} backingStore=${JSON.stringify(baselineBackingStore)} footer="${baselineFooter}" display=${JSON.stringify(baselineDisplay)}`
    );

    // The Crop tool commits with Enter (`src/components/Main/CropToolArea.tsx:53`); its bar
    // publishes `#aspect-ratio` (`src/components/ToolbarsRight/Crop/Crop.tsx:62`).
    await clickToolButton(page, 'crop');
    await expect(page.locator('#aspect-ratio')).toBeVisible();

    const box = await canvasBox(page);
    const start = documentToCanvasOffset(box, 120, 100);
    const end = documentToCanvasOffset(box, 520, 420);
    await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 10 });
    await page.keyboard.press('Enter');
    await expect.poll(() => logicalDocumentSize(page), 'the crop changes the document frame').not.toEqual(baseline);
    const afterCrop = await logicalDocumentSize(page);
    expect(afterCrop.width).toBeGreaterThan(0);
    expect(afterCrop.height).toBeGreaterThan(0);
    expect(afterCrop.width).toBeLessThan(baseline.width);
    expect(afterCrop.height).toBeLessThan(baseline.height);
    await expectBackingStoreMatchesDocument(page, afterCrop);
    const afterCropBackingStore = await backingStore(page);

    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const cropFooter = await footerDimensions(page);
    const cropDisplay = await settledDisplayMetrics(page, afterCrop);
    expect(cropFooter).toContain(`${afterCrop.width} × ${afterCrop.height} px`);
    expect(await page.getByTestId('layer-row').count()).toBe(baselineRows);
    console.log(
      `[PW-CROP] after-crop document=${JSON.stringify(afterCrop)} backingStore=${JSON.stringify(afterCropBackingStore)} footer="${cropFooter}" display=${JSON.stringify(cropDisplay)}`
    );

    for (let i = 0; i < 5; i += 1) {
      const from = { x: 20 + i * 60, y: 20 };
      const to = { x: from.x + 50, y: 70 };
      await dragInDocument(page, from, to, afterCrop);
      await expect(page.getByTestId('layer-row'), `post-crop commit ${i + 1}`).toHaveCount(baselineRows + 1 + i);
      const size = await backingStore(page);
      expect(size, `backing store moved after post-crop commit ${i + 1}`).toEqual(afterCropBackingStore);
      expect(await footerDimensions(page), `footer moved after post-crop commit ${i + 1}`).toBe(cropFooter);
      await expect
        .poll(() => displayMetrics(page, afterCrop), `display geometry after post-crop commit ${i + 1}`)
        .toEqual(cropDisplay);
    }

    for (let k = 0; k < 5; k += 1) {
      await page.keyboard.press('ControlOrMeta+z');
      const expectedRows = baselineRows + 4 - k;
      await expect(page.getByTestId('layer-row'), `crop-flow undo ${k + 1}`).toHaveCount(expectedRows);
      expect(await backingStore(page), `backing store moved after post-crop undo ${k + 1}`).toEqual(
        afterCropBackingStore
      );
      expect(await footerDimensions(page), `footer moved after post-crop undo ${k + 1}`).toBe(cropFooter);
      await expect
        .poll(() => displayMetrics(page, afterCrop), `display geometry after post-crop undo ${k + 1}`)
        .toEqual(cropDisplay);
    }

    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('layer-row'), 'undoing the crop leaves the original layer stack').toHaveCount(
      baselineRows
    );
    await expect
      .poll(() => logicalDocumentSize(page), 'undoing the crop restores the original document size')
      .toEqual(baseline);
    await expect
      .poll(() => backingStore(page), 'undoing the crop restores the original backing store')
      .toEqual(baselineBackingStore);
    await expect
      .poll(() => footerDimensions(page), 'undoing the crop restores the original Footer size')
      .toBe(baselineFooter);
    await expect
      .poll(() => displayMetrics(page, baseline), 'undoing the crop restores the original display')
      .toEqual(baselineDisplay);

    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(page.getByTestId('layer-row'), 'redoing the crop preserves the original layer stack').toHaveCount(
      baselineRows
    );
    await expect
      .poll(() => logicalDocumentSize(page), 'redoing the crop restores the cropped document size')
      .toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'redoing the crop restores the cropped backing store')
      .toEqual(afterCropBackingStore);
    await expect
      .poll(() => footerDimensions(page), 'redoing the crop restores the cropped Footer size')
      .toBe(cropFooter);
    await expect
      .poll(() => displayMetrics(page, afterCrop), 'redoing the crop restores the cropped display')
      .toEqual(cropDisplay);

    for (let k = 0; k < 5; k += 1) {
      await page.keyboard.press('ControlOrMeta+Shift+z');
      const expectedRows = baselineRows + 1 + k;
      await expect(page.getByTestId('layer-row'), `crop-flow redo ${k + 1}`).toHaveCount(expectedRows);
      expect(await backingStore(page), `backing store moved after post-crop redo ${k + 1}`).toEqual(
        afterCropBackingStore
      );
      expect(await footerDimensions(page), `footer moved after post-crop redo ${k + 1}`).toBe(cropFooter);
      await expect
        .poll(() => displayMetrics(page, afterCrop), `display geometry after post-crop redo ${k + 1}`)
        .toEqual(cropDisplay);
    }
  });
});

test.describe('an opened image, then committed tools, then undo/redo', () => {
  test('a 64x64 opened document survives shape commits and navigation', async ({ page }, testInfo) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    // The untouched starter is clean, so File > Open should reach the picker without a
    // discard prompt. This test's baseline is the OPENED 64x64 document; a declined guard
    // would leave the poll below measuring the starter's 800x600 canvas.
    await expectNoDiscardPrompt(page);
    const fileChooser = await chooser;
    await fileChooser.setFiles(path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'));

    // The import is committed asynchronously, so the size is POLLED rather than read once:
    // a single read taken right after setFiles still sees the seeded 800x600.
    await expect
      .poll(() => logicalDocumentSize(page), 'the opened 64x64 document replaces the seeded one')
      .toEqual({ width: 64, height: 64 });
    await expect(page.getByTestId('layer-row')).toHaveCount(1);
    const baselineRows = await page.getByTestId('layer-row').count();
    const baseline = await logicalDocumentSize(page);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    await expectBackingStoreMatchesDocument(page, baseline);
    console.log(
      `[PW-OPEN] after-open document=${JSON.stringify(baseline)} backingStore=${JSON.stringify(baselineBackingStore)} footer="${baselineFooter}" layerRows=${baselineRows}`
    );
    expect(baseline, 'the fixture is a 64x64 png').toEqual({ width: 64, height: 64 });

    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    expect(await backingStore(page)).toEqual(baselineBackingStore);
    expect(await footerDimensions(page)).toBe(baselineFooter);

    for (let i = 0; i < 5; i += 1) {
      const from = { x: 3 + i * 11, y: 3 };
      const to = { x: from.x + 9, y: 13 };
      await dragInDocument(page, from, to, baseline);
      await expect(page.getByTestId('layer-row'), `opened-doc commit ${i + 1}`).toHaveCount(baselineRows + 1 + i);
      const size = await backingStore(page);
      console.log(
        `[PW-OPEN] commit-${i + 1} backingStore=${JSON.stringify(size)} footer="${await footerDimensions(page)}"`
      );
      expect(size, `backing store moved after commit ${i + 1} on the opened document`).toEqual(baselineBackingStore);
      expect(await footerDimensions(page), `footer moved after commit ${i + 1} on the opened document`).toBe(
        baselineFooter
      );
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after opened-doc commit ${i + 1}`)
        .toEqual(baselineDisplay);
    }

    for (let k = 0; k < 5; k += 1) {
      await page.keyboard.press('ControlOrMeta+z');
      const expectedRows = baselineRows + 4 - k;
      await expect(page.getByTestId('layer-row'), `opened-doc undo ${k + 1}`).toHaveCount(expectedRows);
      const size = await backingStore(page);
      console.log(
        `[PW-OPEN] undo-${k + 1} backingStore=${JSON.stringify(size)} footer="${await footerDimensions(page)}"`
      );
      expect(size, `backing store moved after undo ${k + 1} on the opened document`).toEqual(baselineBackingStore);
      expect(await footerDimensions(page), `footer moved after undo ${k + 1} on the opened document`).toBe(
        baselineFooter
      );
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after opened-doc undo ${k + 1}`)
        .toEqual(baselineDisplay);
    }

    for (let k = 0; k < 5; k += 1) {
      await page.keyboard.press('ControlOrMeta+Shift+z');
      const expectedRows = baselineRows + 1 + k;
      await expect(page.getByTestId('layer-row'), `opened-doc redo ${k + 1}`).toHaveCount(expectedRows);
      const size = await backingStore(page);
      console.log(
        `[PW-OPEN] redo-${k + 1} backingStore=${JSON.stringify(size)} footer="${await footerDimensions(page)}"`
      );
      expect(size, `backing store moved after redo ${k + 1} on the opened document`).toEqual(baselineBackingStore);
      expect(await footerDimensions(page), `footer moved after redo ${k + 1} on the opened document`).toBe(
        baselineFooter
      );
      await expect
        .poll(() => displayMetrics(page, baseline), `display geometry after opened-doc redo ${k + 1}`)
        .toEqual(baselineDisplay);
    }
  });
});

test.describe('tablet transparent blank-layer pixels', () => {
  test.use({ viewport: { width: 744, height: 1133 }, deviceScaleFactor: 2, hasTouch: true });

  test('adding transparent layers preserves existing pixels through undo and redo', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible({ timeout: 15_000 });

    const documentSize = { width: 800, height: 600 };
    await expect.poll(() => page.evaluate(() => window.devicePixelRatio), 'the tablet context uses DPR 2').toBe(2);
    await expect
      .poll(() => logicalDocumentSize(page), 'the logical tablet document remains 800 by 600')
      .toEqual(documentSize);
    await expectBackingStoreMatchesDocument(page, documentSize);
    const baseline = await backingStore(page);
    await expectBackingStoreMatchesDocument(page, documentSize);
    const baseRows = await page.getByTestId('layer-row').count();
    await page.getByTestId('mobile-bottom-bar').getByRole('button', { name: 'Draw Tool' }).tap();
    await dragInDocument(page, { x: 280, y: 300 }, { x: 520, y: 300 }, documentSize);
    await page.mouse.move(0, 0);
    const rowsWithStroke = baseRows + 1;
    await expect(page.getByTestId('layer-row'), 'the reference stroke is committed first').toHaveCount(rowsWithStroke);

    const samplePoint = { x: 400, y: 300 };
    await expectDarkDocumentPixel(page, samplePoint, documentSize);
    const referencePixel = await readDocumentPixel(page, samplePoint, documentSize);
    expect(referencePixel[3]).toBe(255);
    expect(Math.max(referencePixel[0], referencePixel[1], referencePixel[2])).toBeLessThan(80);

    await page.getByTestId('mobile-layers-toggle-button').tap();
    await expect(page.getByTestId('mobile-layers-drawer')).toBeVisible();

    for (let i = 0; i < 3; i += 1) {
      await page.getByTestId('mobile-add-layer-button').tap();
      await expect(page.getByTestId('layer-row'), `transparent layer ${i + 1}`).toHaveCount(rowsWithStroke + 1 + i);
      await expect
        .poll(() => logicalDocumentSize(page), 'logical document after transparent layer')
        .toEqual(documentSize);
      await page.getByRole('button', { name: 'Close layers drawer' }).tap();
      await expect(page.getByTestId('mobile-layers-drawer')).toBeHidden();
      await expect.poll(() => readDocumentPixel(page, samplePoint, documentSize)).toEqual(referencePixel);
      const size = await backingStore(page);
      expect(size, `backing store moved after transparent layer ${i + 1}`).toEqual(baseline);

      if (i < 2) {
        await page.getByTestId('mobile-layers-toggle-button').tap();
        await expect(page.getByTestId('mobile-layers-drawer')).toBeVisible();
      }
    }

    for (let k = 0; k < 3; k += 1) {
      await page.getByTestId('mobile-undo-button').tap();
      const expectedRows = rowsWithStroke + 2 - k;
      await expect(page.getByTestId('layer-row'), `tablet undo ${k + 1}`).toHaveCount(expectedRows);
      await expect.poll(() => logicalDocumentSize(page), 'logical document after tablet undo').toEqual(documentSize);
      await expect.poll(() => readDocumentPixel(page, samplePoint, documentSize)).toEqual(referencePixel);
      const size = await backingStore(page);
      expect(size, `backing store moved after tablet undo ${k + 1}`).toEqual(baseline);
    }

    for (let k = 0; k < 3; k += 1) {
      await page.getByTestId('mobile-redo-button').tap();
      const expectedRows = rowsWithStroke + 1 + k;
      await expect(page.getByTestId('layer-row'), `tablet redo ${k + 1}`).toHaveCount(expectedRows);
      await expect.poll(() => logicalDocumentSize(page), 'logical document after tablet redo').toEqual(documentSize);
      await expect.poll(() => readDocumentPixel(page, samplePoint, documentSize)).toEqual(referencePixel);
      const size = await backingStore(page);
      expect(size, `backing store moved after tablet redo ${k + 1}`).toEqual(baseline);
    }
  });
});

test.describe('crop growth and negative document origin', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('crop past the right edge grows the frame, later commits preserve it', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    const baselineRows = await page.getByTestId('layer-row').count();

    // Keep 50px from the left while including 100px beyond the right edge, growing the frame by 50px.
    const afterCrop = await cropInDocument(page, { x: 50, y: 100 }, { x: 900, y: 500 });
    expect(afterCrop).toEqual({ width: 850, height: 400 });
    await expectBackingStoreMatchesDocument(page, afterCrop);
    const afterCropBackingStore = await backingStore(page);

    // A commit after a growth must not re-derive the frame from the layer, which would silently
    // snap the document back to the layer's own size.
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const cropFooter = await footerDimensions(page);
    const cropDisplay = await settledDisplayMetrics(page, afterCrop);
    expect(cropFooter).toContain(`${afterCrop.width} × ${afterCrop.height} px`);
    expect(await page.getByTestId('layer-row').count()).toBe(baselineRows);

    for (let i = 0; i < 5; i += 1) {
      const from = { x: 80 + i * 60, y: 20 };
      const to = { x: from.x + 50, y: 70 };
      await dragInDocument(page, from, to, afterCrop);
      await expect(page.getByTestId('layer-row'), `post-crop commit ${i + 1}`).toHaveCount(baselineRows + 1 + i);
      if (i === 0) {
        await expectDarkDocumentPixel(page, { x: from.x + 25, y: from.y + 1 }, afterCrop);
      }
      const size = await backingStore(page);
      expect(size, `backing store moved after post-crop commit ${i + 1}`).toEqual(afterCropBackingStore);
      expect(await footerDimensions(page), `footer moved after post-crop commit ${i + 1}`).toBe(cropFooter);
      await expect
        .poll(() => displayMetrics(page, afterCrop), `display geometry after post-crop commit ${i + 1}`)
        .toEqual(cropDisplay);
    }

    // Undo the last post-crop commit (not the crop itself - need 6 undos to undo crop + 5 commits)
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('layer-row'), 'undoing last post-crop commit').toHaveCount(baselineRows + 4);
    // Document size should still be the cropped size (crop not undone yet)
    await expect.poll(() => logicalDocumentSize(page), 'undoing last commit keeps cropped size').toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'undoing last commit keeps cropped backing store')
      .toEqual(afterCropBackingStore);
    await expect.poll(() => footerDimensions(page), 'footer stays at cropped size').toBe(cropFooter);
    await expect.poll(() => displayMetrics(page, afterCrop), 'display stays at cropped size').toEqual(cropDisplay);

    // Undo 5 more times to undo all post-crop commits and the crop
    for (let i = 0; i < 5; i += 1) {
      await page.keyboard.press('ControlOrMeta+z');
    }
    await expect(page.getByTestId('layer-row'), 'undoing crop + all commits restores original layer stack').toHaveCount(
      baselineRows
    );
    await expect
      .poll(() => logicalDocumentSize(page), 'undoing crop restores the original document size')
      .toEqual(baseline);
    await expect
      .poll(() => backingStore(page), 'undoing crop restores the original backing store')
      .toEqual(baselineBackingStore);
    await expect
      .poll(() => footerDimensions(page), 'undoing crop restores the original Footer size')
      .toBe(baselineFooter);
    await expect
      .poll(() => displayMetrics(page, baseline), 'undoing crop restores the original display')
      .toEqual(baselineDisplay);

    // Redo 6 times to redo crop + 5 commits
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ControlOrMeta+Shift+z');
    }
    await expect(page.getByTestId('layer-row'), 'redoing crop + all commits').toHaveCount(6);
    await expect
      .poll(() => logicalDocumentSize(page), 'redoing crop restores the grown document size')
      .toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'redoing crop restores the grown backing store')
      .toEqual(afterCropBackingStore);
    await expect.poll(() => footerDimensions(page), 'redoing crop restores the grown Footer size').toBe(cropFooter);
    await expect
      .poll(() => displayMetrics(page, afterCrop), 'redoing crop restores the grown display')
      .toEqual(cropDisplay);
  });

  test('crop extending past the left and top edges commits a negative-origin frame', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    const baselineRows = await page.getByTestId('layer-row').count();

    // The released rectangle spans from (-120,-80) through (500,400), so its extent proves the
    // committed origin is negative on both axes.
    const afterCrop = await cropInDocument(page, { x: 500, y: 400 }, { x: -120, y: -80 });
    expect(afterCrop).toEqual({ width: 620, height: 480 });
    await expectBackingStoreMatchesDocument(page, afterCrop);
    const afterCropBackingStore = await backingStore(page);

    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const cropFooter = await footerDimensions(page);
    const cropDisplay = await settledDisplayMetrics(page, afterCrop);
    expect(await page.getByTestId('layer-row').count()).toBe(baselineRows);

    for (let i = 0; i < 5; i += 1) {
      const from = { x: 20 + i * 60, y: 20 };
      const to = { x: from.x + 50, y: 70 };
      await dragInDocument(page, from, to, afterCrop);
      await expect(page.getByTestId('layer-row'), `post-crop commit ${i + 1}`).toHaveCount(baselineRows + 1 + i);
      if (i === 0) {
        await expectDarkDocumentPixel(page, { x: from.x + 25, y: from.y + 1 }, afterCrop);
      }
      const size = await backingStore(page);
      expect(size, `backing store moved after post-crop commit ${i + 1}`).toEqual(afterCropBackingStore);
      expect(await footerDimensions(page), `footer moved after post-crop commit ${i + 1}`).toBe(cropFooter);
      await expect
        .poll(() => displayMetrics(page, afterCrop), `display geometry after post-crop commit ${i + 1}`)
        .toEqual(cropDisplay);
    }

    // Undo the last post-crop commit (not the crop itself - need 6 undos to undo crop + 5 commits)
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('layer-row'), 'undoing last post-crop commit').toHaveCount(baselineRows + 4);
    // Document size should still be the cropped size (crop not undone yet)
    await expect.poll(() => logicalDocumentSize(page), 'undoing last commit keeps cropped size').toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'undoing last commit keeps cropped backing store')
      .toEqual(afterCropBackingStore);
    await expect.poll(() => footerDimensions(page), 'footer stays at cropped size').toBe(cropFooter);
    await expect.poll(() => displayMetrics(page, afterCrop), 'display stays at cropped size').toEqual(cropDisplay);

    // Undo 5 more times to undo all post-crop commits and the crop
    for (let i = 0; i < 5; i += 1) {
      await page.keyboard.press('ControlOrMeta+z');
    }
    await expect(page.getByTestId('layer-row'), 'undoing crop + all commits restores original layer stack').toHaveCount(
      baselineRows
    );
    await expect
      .poll(() => logicalDocumentSize(page), 'undoing crop restores the original document size')
      .toEqual(baseline);
    await expect
      .poll(() => backingStore(page), 'undoing crop restores the original backing store')
      .toEqual(baselineBackingStore);
    await expect
      .poll(() => footerDimensions(page), 'undoing crop restores the original Footer size')
      .toBe(baselineFooter);
    await expect
      .poll(() => displayMetrics(page, baseline), 'undoing crop restores the original display')
      .toEqual(baselineDisplay);

    // Redo 6 times to redo crop + 5 commits
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ControlOrMeta+Shift+z');
    }
    await expect(page.getByTestId('layer-row'), 'redoing crop + all commits').toHaveCount(baselineRows + 5);
    await expect
      .poll(() => logicalDocumentSize(page), 'redoing crop restores the cropped document size')
      .toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'redoing crop restores the cropped backing store')
      .toEqual(afterCropBackingStore);
    await expect.poll(() => footerDimensions(page), 'redoing crop restores the cropped Footer size').toBe(cropFooter);
    await expect
      .poll(() => displayMetrics(page, afterCrop), 'redoing crop restores the cropped display')
      .toEqual(cropDisplay);
  });

  test('a paste after a negative-origin crop lands in the centre of the visible frame (PEWORK-1072)', async ({
    page,
  }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const baselineRows = await page.getByTestId('layer-row').count();

    // The same frame class as the test above: (-120, -80, 620, 480).
    const afterCrop = await cropInDocument(page, { x: 500, y: 400 }, { x: -120, y: -80 });
    expect(afterCrop).toEqual({ width: 620, height: 480 });
    await expectBackingStoreMatchesDocument(page, afterCrop);

    // A synthetic 40x20 opaque green PNG through a page-local clipboard double (no permission
    // grant, the host clipboard is untouched), the way `smudge-uat.spec.ts` pastes.
    await page.evaluate(async () => {
      const source = document.createElement('canvas');
      source.width = 40;
      source.height = 20;
      const context = source.getContext('2d');
      if (!context) throw new Error('Missing source context');
      context.fillStyle = 'rgb(0, 200, 0)';
      context.fillRect(0, 0, 40, 20);
      const blob = await new Promise<Blob>((resolve, reject) => {
        source.toBlob((value) => (value ? resolve(value) : reject(new Error('Missing clipboard PNG'))), 'image/png');
      });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { read: async () => [{ types: ['image/png'], getType: async () => blob }] },
      });
    });
    await page.keyboard.press('ControlOrMeta+v');
    await expect(page.getByTestId('layer-row'), 'the paste adds one layer').toHaveCount(baselineRows + 1);

    // Canvas-space oracle: round((620 - 40) / 2) = 290, round((480 - 20) / 2) = 230, so the block
    // covers canvas x 290..329, y 230..249. The defect stored (290, 230) as DOCUMENT space, which
    // the renderer drew at canvas (410, 310).
    const GREEN = [0, 200, 0, 255];
    const WHITE = [255, 255, 255, 255];
    const inside = [
      { x: 290, y: 230 },
      { x: 329, y: 230 },
      { x: 290, y: 249 },
      { x: 329, y: 249 },
      { x: 310, y: 240 },
    ];
    const outside = [
      { x: 289, y: 240 },
      { x: 330, y: 240 },
      { x: 310, y: 229 },
      { x: 310, y: 250 },
      { x: 420, y: 320 },
    ];
    const placement = async () => {
      const rows: string[] = [];
      for (const point of inside) rows.push(`in ${JSON.stringify(await readDocumentPixel(page, point, afterCrop))}`);
      for (const point of outside) rows.push(`out ${JSON.stringify(await readDocumentPixel(page, point, afterCrop))}`);
      return rows;
    };
    const expected = [
      ...inside.map(() => `in ${JSON.stringify(GREEN)}`),
      ...outside.map(() => `out ${JSON.stringify(WHITE)}`),
    ];
    await expect.poll(placement, 'the 40x20 block sits exactly at canvas (290, 230)').toEqual(expected);

    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('layer-row'), 'undo removes the paste').toHaveCount(baselineRows);
    await expect
      .poll(() => readDocumentPixel(page, { x: 310, y: 240 }, afterCrop), 'undo clears the block')
      .toEqual(WHITE);
    await expect.poll(() => logicalDocumentSize(page), 'undo of the paste keeps the crop').toEqual(afterCrop);

    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(page.getByTestId('layer-row'), 'redo restores the paste').toHaveCount(baselineRows + 1);
    await expect.poll(placement, 'redo restores the block at the same canvas place').toEqual(expected);
  });

  test('undo/redo across crop', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });

    const baseline = await logicalDocumentSize(page);
    await expectBackingStoreMatchesDocument(page, baseline);
    const baselineBackingStore = await backingStore(page);
    const baselineFooter = await footerDimensions(page);
    expect(baselineFooter).toContain(`${baseline.width} × ${baseline.height} px`);
    const baselineDisplay = await settledDisplayMetrics(page, baseline);
    const baselineRows = await page.getByTestId('layer-row').count();

    // Growth crop: keep 50px from the left while including 100px beyond the right edge.
    const afterCrop = await cropInDocument(page, { x: 50, y: 100 }, { x: 900, y: 500 });
    expect(afterCrop).toEqual({ width: 850, height: 400 });
    await expectBackingStoreMatchesDocument(page, afterCrop);
    const afterCropBackingStore = await backingStore(page);
    const cropDisplay = await settledDisplayMetrics(page, afterCrop);
    const cropFooter = await footerDimensions(page);
    expect(cropFooter).toContain(`${afterCrop.width} × ${afterCrop.height} px`);

    // Verify layer count after crop (crop doesn't add a layer)
    await expect(page.getByTestId('layer-row'), 'crop does not add a layer').toHaveCount(baselineRows);

    // Undo the crop
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByTestId('layer-row'), 'undoing crop restores original layer stack').toHaveCount(baselineRows);
    await expect
      .poll(() => logicalDocumentSize(page), 'undoing crop restores the original document size')
      .toEqual(baseline);
    await expect
      .poll(() => backingStore(page), 'undoing crop restores the original backing store')
      .toEqual(baselineBackingStore);
    await expect
      .poll(() => footerDimensions(page), 'undoing crop restores the original Footer size')
      .toBe(baselineFooter);
    await expect
      .poll(() => displayMetrics(page, baseline), 'undoing crop restores the original display')
      .toEqual(baselineDisplay);

    // Redo the crop
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(page.getByTestId('layer-row'), 'redoing crop preserves layer stack').toHaveCount(baselineRows);
    await expect
      .poll(() => logicalDocumentSize(page), 'redoing crop restores the grown document size')
      .toEqual(afterCrop);
    await expect
      .poll(() => backingStore(page), 'redoing crop restores the grown backing store')
      .toEqual(afterCropBackingStore);
    await expect.poll(() => footerDimensions(page), 'redoing crop restores the grown Footer size').toBe(cropFooter);
    await expect
      .poll(() => displayMetrics(page, afterCrop), 'redoing crop restores the grown display')
      .toEqual(cropDisplay);
  });
});
