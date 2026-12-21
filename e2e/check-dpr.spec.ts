import { expect, test, type Page } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  drawLine,
  getDarkPixelBounds,
  getWorkspaceCanvas,
  workspaceDocumentPixelMask,
  viewportClip,
  waitForCanvasRedraw,
} from './helpers/canvas-helpers';
import { toleranceFor } from './helpers/viewport-tolerance';
import { captureCanvasScreenshot } from './helpers/cdp-helpers';
import { imageBoundsToCss } from './helpers/screenshot-scale';
import { clickToolButton } from './helpers/toolbar-helpers';
import { HIDPI_PIXEL_COMPARISON_TEST_TIMEOUT_MS } from './helpers/timeouts';

const BACKING_STORE_TEST_IDS = [
  'workspace-canvas',
  'tool-overlay-canvas',
  'rect-overlay-canvas',
  'selection-ants-canvas',
] as const;

async function expectCanvasBackingStoresMatchDocument(page: Page, expectedDpr: number): Promise<void> {
  const workspace = page.getByTestId('workspace-container');
  const widthAttribute = 'data-fit-document-width';
  const heightAttribute = 'data-fit-document-height';

  await expect(workspace).toHaveAttribute(widthAttribute, /^\d+$/);
  await expect(workspace).toHaveAttribute(heightAttribute, /^\d+$/);

  const documentWidth = await workspace.getAttribute(widthAttribute);
  const documentHeight = await workspace.getAttribute(heightAttribute);
  if (documentWidth === null || documentHeight === null) {
    throw new Error('workspace document dimensions were not published');
  }
  expect(Number(documentWidth), 'document width').toBeGreaterThan(0);
  expect(Number(documentHeight), 'document height').toBeGreaterThan(0);

  const expectedWidth = String(Number(documentWidth) * expectedDpr);
  const expectedHeight = String(Number(documentHeight) * expectedDpr);

  for (const testId of BACKING_STORE_TEST_IDS) {
    const canvas = page.getByTestId(testId);
    await expect(canvas, `${testId} backing-store width`).toHaveAttribute('width', expectedWidth);
    await expect(canvas, `${testId} backing-store height`).toHaveAttribute('height', expectedHeight);
  }
}

test.describe('Device pixel ratio', () => {
  // The project default is an emulated `deviceScaleFactor` of 1, so a test that merely reads
  // `window.devicePixelRatio` cannot tell a 1x run from a 2x one - which is why the file
  // used to hold `expect(dpr).toBeGreaterThanOrEqual(1)`, an assertion no page this suite
  // can load can fail. For POINTER MAPPING the app reads layout pixels only and never consults
  // `devicePixelRatio` (pinned at the unit level in
  // `src/hooks/__tests__/usePointerPosition.test.ts:856-869`), so drawing still needs to be
  // checked at ratio 2.
  //
  // "for POINTER MAPPING" is load-bearing, and it was written here to stop the sentence from
  // being read as "the app never touches a device-pixel count". It stopped being true when the
  // three option-bar thumbnails began multiplying their backing store by the ratio
  // (`src/hooks/useDevicePixelRatio.ts`). This spec also pins backing-store dimensions directly:
  // `imageBoundsToCss` remains scale-agnostic by construction, so screenshot mapping alone cannot
  // detect that regression. The lack of a dedicated HiDPI project is recorded in
  // `e2e/OPEN_PROBLEMS.md`.
  test.use({ deviceScaleFactor: 2 });

  test('canvas backing stores match document pixels and drawing maps CSS pixels at ratio 2', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    // The precondition, and the reason the rest of this test is not vacuous: if the override
    // above were ever dropped, the page would report 1, every assertion below would still
    // pass, and the file would be the permanently-green test it was.
    // Read the page property directly to prove the `test.use` override above took effect.
    // The screenshot helper separately pins how that context scale affects captured pixels;
    // this assertion only verifies the device emulation setting itself.
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    expect(dpr).toBe(2);
    await expectCanvasBackingStoresMatchDocument(page, dpr);

    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('canvas not found');

    const start = { x: box.x + box.width * 0.25, y: box.y + box.height * 0.35 };
    const end = { x: box.x + box.width * 0.65, y: start.y };

    await clickToolButton(page, 'draw');
    await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 20 });
    // This line sits outside the shared redraw clip, so it samples its own band.
    await waitForCanvasRedraw(page, box, {
      clip: viewportClip({ x: start.x - 20, y: start.y - 20, width: end.x - start.x + 40, height: 40 }),
    });

    // `imageBoundsToCss` derives the scale from the decoded image against the element's CSS
    // box, never from `devicePixelRatio`, so a 2x capture is read the same way as a 1x one
    // (see e2e/helpers/screenshot-scale.ts).
    const screenshot = await captureCanvasScreenshot(page, box, testInfo, 'dpr-2-line');
    const bounds = await getDarkPixelBounds(
      screenshot,
      await workspaceDocumentPixelMask(
        page,
        box,
        viewportClip({ x: box.x, y: box.y, width: box.width, height: box.height })
      )
    );
    if (!bounds) throw new Error('line not found on screenshot');
    const line = imageBoundsToCss({ width: bounds.imageWidth, height: bounds.imageHeight }, box, bounds);

    expect(Math.abs(line.left - start.x), 'line start far from cursor').toBeLessThan(toleranceFor(box));
    expect(Math.abs(line.right - end.x), 'line end far from cursor').toBeLessThan(toleranceFor(box));
    expect(Math.abs((line.top + line.bottom) / 2 - start.y), 'line shifted in Y').toBeLessThan(toleranceFor(box));
  });

  test('committing a Draw stroke preserves the live HiDPI preview pixels', async ({ page }) => {
    // The assertion compares both full-size backing stores at every device pixel.
    test.setTimeout(HIDPI_PIXEL_COMPARISON_TEST_TIMEOUT_MS);
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
    await expectCanvasBackingStoresMatchDocument(page, 2);

    const workspace = getWorkspaceCanvas(page);
    const openingBox = await workspace.boundingBox();
    if (!openingBox) throw new Error('canvas not found before crop');

    // Crop to a nonzero document origin before drawing. The current public Crop UI rounds
    // committed edges to whole document pixels; the fractional-origin conversion contract is
    // pinned separately at DrawToolArea level, where such a frame can be represented directly.
    await clickToolButton(page, 'crop');
    const cropFrom = documentToCanvasOffset(openingBox, 40, 30, { width: 800, height: 600 });
    const cropTo = documentToCanvasOffset(openingBox, 740, 550, { width: 800, height: 600 });
    await page.mouse.move(openingBox.x + cropFrom.x, openingBox.y + cropFrom.y);
    await page.mouse.down();
    await page.mouse.move(openingBox.x + cropTo.x, openingBox.y + cropTo.y, { steps: 8 });
    await page.mouse.up();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', '700');
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-height', '520');
    await expectCanvasBackingStoresMatchDocument(page, 2);

    const box = await workspace.boundingBox();
    if (!box) throw new Error('canvas not found after crop');
    const initialCursor = await workspace.getAttribute('data-presentation-paint-cursor');

    await clickToolButton(page, 'draw');
    const frameOrigin = { x: 40, y: 30 };
    const startOffset = documentToCanvasOffset(
      box,
      frameOrigin.x + 150,
      frameOrigin.y + 120,
      { width: 700, height: 520 },
      frameOrigin
    );
    const endOffset = documentToCanvasOffset(
      box,
      frameOrigin.x + 500,
      frameOrigin.y + 360,
      { width: 700, height: 520 },
      frameOrigin
    );
    const start = { x: box.x + startOffset.x, y: box.y + startOffset.y };
    const end = { x: box.x + endOffset.x, y: box.y + endOffset.y };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 3 });
    // DrawToolArea coalesces pointer moves through requestAnimationFrame; wait for its
    // final queued preview frame before saving the pixels that will be compared to commit.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })
    );
    const previewClip = await page.evaluate(
      ({ strokeStart, strokeEnd }) => {
        const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="tool-overlay-canvas"]');
        if (!overlay) throw new Error('Tool overlay canvas is missing');
        const rect = overlay.getBoundingClientRect();
        const style = getComputedStyle(overlay);
        if (style.objectFit !== 'contain' || style.objectPosition !== '50% 50%') {
          throw new Error(`Unexpected tool overlay fitting: ${style.objectFit} ${style.objectPosition}`);
        }
        if (overlay.width === 0 || overlay.height === 0) throw new Error('Tool overlay backing store is empty');

        // The canvas element fills the workspace box, while object-fit centers its document-sized
        // backing store inside that box. Convert the pointer's viewport CSS coordinates through
        // that rendered content rectangle instead of assuming one CSS pixel maps to one DPR pixel.
        const fitScale = Math.min(rect.width / overlay.width, rect.height / overlay.height);
        const contentWidth = overlay.width * fitScale;
        const contentHeight = overlay.height * fitScale;
        const contentLeft = rect.left + (rect.width - contentWidth) / 2;
        const contentTop = rect.top + (rect.height - contentHeight) / 2;
        const scaleX = contentWidth / overlay.width;
        const scaleY = contentHeight / overlay.height;
        const padding = 12;
        return {
          left: Math.max(0, Math.floor((Math.min(strokeStart.x, strokeEnd.x) - padding - contentLeft) / scaleX)),
          top: Math.max(0, Math.floor((Math.min(strokeStart.y, strokeEnd.y) - padding - contentTop) / scaleY)),
          right: Math.min(
            overlay.width,
            Math.ceil((Math.max(strokeStart.x, strokeEnd.x) + padding - contentLeft) / scaleX)
          ),
          bottom: Math.min(
            overlay.height,
            Math.ceil((Math.max(strokeStart.y, strokeEnd.y) + padding - contentTop) / scaleY)
          ),
        };
      },
      { strokeStart: start, strokeEnd: end }
    );
    await expect
      .poll(() =>
        page.evaluate((clip) => {
          const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="tool-overlay-canvas"]');
          const context = overlay?.getContext('2d');
          if (!overlay || !context) return false;
          const pixels = context.getImageData(clip.left, clip.top, clip.right - clip.left, clip.bottom - clip.top).data;
          for (let index = 3; index < pixels.length; index += 4) {
            if (pixels[index] !== 0) return true;
          }
          return false;
        }, previewClip)
      )
      .toBe(true);

    await page.evaluate(() => {
      const workspaceCanvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
      const overlayCanvas = document.querySelector<HTMLCanvasElement>('[data-testid="tool-overlay-canvas"]');
      if (!workspaceCanvas || !overlayCanvas) throw new Error('Workspace canvas stack is incomplete');
      if (workspaceCanvas.width !== overlayCanvas.width || workspaceCanvas.height !== overlayCanvas.height) {
        throw new Error('Workspace and tool overlay backing stores differ');
      }

      const baselineContext = workspaceCanvas.getContext('2d');
      const overlayContext = overlayCanvas.getContext('2d');
      if (!baselineContext || !overlayContext) throw new Error('Workspace pixel contexts are incomplete');
      const snapshot = document.createElement('canvas');
      snapshot.width = workspaceCanvas.width;
      snapshot.height = workspaceCanvas.height;
      const context = snapshot.getContext('2d');
      if (!context) throw new Error('Could not create the Draw preview snapshot');
      context.drawImage(workspaceCanvas, 0, 0);
      context.drawImage(overlayCanvas, 0, 0);
      const windowWithPixels = window as Window & {
        __drawPreviewPixels?: Uint8ClampedArray;
        __drawPreviewBaselinePixels?: Uint8ClampedArray;
        __drawPreviewOverlayPixels?: Uint8ClampedArray;
        __drawPreviewSize?: { width: number; height: number };
      };
      windowWithPixels.__drawPreviewPixels = context.getImageData(0, 0, snapshot.width, snapshot.height).data;
      windowWithPixels.__drawPreviewSize = { width: snapshot.width, height: snapshot.height };
      windowWithPixels.__drawPreviewBaselinePixels = baselineContext.getImageData(
        0,
        0,
        workspaceCanvas.width,
        workspaceCanvas.height
      ).data;
      windowWithPixels.__drawPreviewOverlayPixels = overlayContext.getImageData(
        0,
        0,
        overlayCanvas.width,
        overlayCanvas.height
      ).data;
    });

    await page.mouse.up();
    // Wait for the cursor to change (first render after commit dispatch)
    await expect.poll(() => workspace.getAttribute('data-presentation-paint-cursor')).not.toBe(initialCursor);
    await expect.poll(() => workspace.getAttribute('data-presentation-paint-source')).toMatch(/^(legacy|durable)$/);

    const comparison = await page.evaluate(() => {
      const windowWithPixels = window as Window & {
        __drawPreviewPixels?: Uint8ClampedArray;
        __drawPreviewBaselinePixels?: Uint8ClampedArray;
        __drawPreviewOverlayPixels?: Uint8ClampedArray;
        __drawPreviewSize?: { width: number; height: number };
      };
      const preview = windowWithPixels.__drawPreviewPixels;
      const baselinePixels = windowWithPixels.__drawPreviewBaselinePixels;
      const overlayPixels = windowWithPixels.__drawPreviewOverlayPixels;
      const previewSize = windowWithPixels.__drawPreviewSize;
      const workspaceCanvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
      const overlayCanvas = document.querySelector<HTMLCanvasElement>('[data-testid="tool-overlay-canvas"]');
      if (!preview || !baselinePixels || !overlayPixels || !workspaceCanvas || !overlayCanvas) {
        throw new Error('Draw pixel comparison inputs are missing');
      }
      if (!previewSize) throw new Error('Draw preview dimensions are missing');
      const dimensions = {
        preview: previewSize,
        workspace: { width: workspaceCanvas.width, height: workspaceCanvas.height },
        overlay: { width: overlayCanvas.width, height: overlayCanvas.height },
      };
      if (
        dimensions.workspace.width !== previewSize.width ||
        dimensions.workspace.height !== previewSize.height ||
        dimensions.overlay.width !== previewSize.width ||
        dimensions.overlay.height !== previewSize.height
      ) {
        throw new Error('Draw backing dimensions changed since preview: ' + JSON.stringify(dimensions));
      }
      const expectedPixelBytes = previewSize.width * previewSize.height * 4;
      const inputLengths = {
        preview: preview.length,
        baseline: baselinePixels.length,
        overlay: overlayPixels.length,
      };
      if (Object.values(inputLengths).some((length) => length !== expectedPixelBytes)) {
        throw new Error(
          'Draw preview pixel buffers have unexpected lengths: expected=' +
            expectedPixelBytes +
            ', actual=' +
            JSON.stringify(inputLengths)
        );
      }
      const context = workspaceCanvas.getContext('2d');
      if (!context) throw new Error('Workspace canvas has no 2D context');
      const committed = context.getImageData(0, 0, workspaceCanvas.width, workspaceCanvas.height).data;
      if (committed.length !== expectedPixelBytes) {
        throw new Error(
          'Committed Draw pixel buffer has unexpected length: expected=' +
            expectedPixelBytes +
            ', actual=' +
            committed.length
        );
      }
      let differingPixels = 0;
      let maxChannelDelta = 0;
      const differingSamples: Array<{
        x: number;
        y: number;
        baseline: number[];
        overlay: number[];
        preview: number[];
        committed: number[];
      }> = [];
      let left = workspaceCanvas.width;
      let top = workspaceCanvas.height;
      let right = -1;
      let bottom = -1;
      for (let offset = 0; offset < committed.length; offset += 4) {
        // Compare premultiplied RGB without rounding so one-byte differences at antialiased
        // edges remain visible. Alpha is checked separately below.
        const previewAlpha = preview[offset + 3]!;
        const committedAlpha = committed[offset + 3]!;
        let differs = false;
        for (let channel = 0; channel < 3; channel += 1) {
          // Only RGB, alpha handled separately
          const previewPremultiplied = (preview[offset + channel]! * previewAlpha) / 255;
          const committedPremultiplied = (committed[offset + channel]! * committedAlpha) / 255;
          const delta = Math.abs(committedPremultiplied - previewPremultiplied);
          maxChannelDelta = Math.max(maxChannelDelta, delta);
          if (delta !== 0) differs = true;
        }
        // Also compare alpha channel directly
        const alphaDelta = Math.abs(committedAlpha - previewAlpha);
        maxChannelDelta = Math.max(maxChannelDelta, alphaDelta);
        if (alphaDelta !== 0) differs = true;
        if (differs) {
          differingPixels += 1;
          const pixel = offset / 4;
          const x = pixel % workspaceCanvas.width;
          const y = Math.floor(pixel / workspaceCanvas.width);
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
          if (differingSamples.length < 16) {
            differingSamples.push({
              x,
              y,
              baseline: Array.from(baselinePixels.slice(offset, offset + 4)),
              overlay: Array.from(overlayPixels.slice(offset, offset + 4)),
              preview: Array.from(preview.slice(offset, offset + 4)),
              committed: Array.from(committed.slice(offset, offset + 4)),
            });
          }
        }
      }
      return {
        differingPixels,
        maxChannelDelta,
        differingSamples,
        bounds: differingPixels === 0 ? null : { left, top, right, bottom },
        presentationSource: workspaceCanvas.dataset.presentationPaintSource,
      };
    });

    const diagnostic =
      'commit should render the same device pixels as the live preview; presentation source: ' +
      comparison.presentationSource +
      '; comparison: ' +
      JSON.stringify(comparison);
    expect(comparison.differingPixels, diagnostic).toBe(0);
  });
});

test.describe('Canvas backing store at 1x', () => {
  test.use({ deviceScaleFactor: 1 });

  test('all canvas backing stores stay at document resolution', async ({ page }) => {
    await page.goto('/');
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    expect(dpr).toBe(1);
    await expectCanvasBackingStoresMatchDocument(page, dpr);
  });
});
