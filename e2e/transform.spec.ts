import { expect, test } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  drawLineFromDocument,
  DEFAULT_DOCUMENT_SIZE,
  documentToCanvasOffset,
  getColorAtPoint,
  getDarkPixelBounds,
  loadImageData,
  takeLineScreenshot,
  viewportClip,
  WHOLE_CAPTURE,
  workspaceDocumentPixelMask,
  waitForCanvasRedraw,
  type BoundingBox,
  type ViewportClip,
} from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * Browser coverage for the transform tool, and specifically for the geometry the
 * transform rewrite owns: the raster CTM order, and the trapezoid path that warps a
 * layer through a homography instead of an affine approximation.
 *
 * Both are invisible to the app's unit tests in a way that matters here. The unit
 * tests assert the maths - `solveHomography` maps four corners, `getTrapezoidQuad`
 * places them - and a homography can satisfy every one of those while the browser
 * draws the wrong thing, because the raster step in between is a `setTransform` plus
 * a `drawImage` on an `OffscreenCanvas` and nothing in the app's test setup runs a
 * real 2D context. Only a browser composes the two halves into pixels.
 *
 * The assertions are geometric and scale-free: bounding boxes compared to each other,
 * never to absolute pixel counts, because the same suite has to pass across context
 * device scales. Screenshot dimensions are measured from the decoded image rather than
 * assumed from the host.
 */

/** [DOCUMENT] endpoints of each horizontal bar. */
const BAR_START_X = 150;
const BAR_END_X = 350;
/**
 * Fractions of the document height for the two bars.
 *
 * They have to be far apart, because a taper is invisible on a band that spans a small
 * part of the layer: the row scale varies linearly with depth, so two bars 5% apart
 * differ by a couple of percent and read as a uniform squash. 0.25 and 0.8 put the row
 * scales at 0.79 and 0.32 of the original width, which no squash can produce.
 */
const TOP_BAR_Y_RATIO = 0.25;
const BOTTOM_BAR_Y_RATIO = 0.8;
/** A 0.5px brush antialiases to mid-grey everywhere; a 24px one has an opaque interior for the dark-pixel predicates to find. */
const BRUSH_SIZE = 24;

/** Taper applied by the specs, the slider's maximum: the bottom row keeps 15% of the top row's width. */
const TAPER = 85;

interface Bands {
  readonly top: ViewportClip;
  readonly bottom: ViewportClip;
}

type DarkBounds = NonNullable<Awaited<ReturnType<typeof getDarkPixelBounds>>>;

/** Horizontal centre of a dark-pixel box as a fraction of the capture, so it is scale-free. */
const centreX = (bounds: DarkBounds): number => (bounds.left + bounds.right) / 2 / bounds.imageWidth;
/** Vertical centre of a dark-pixel box as a fraction of the capture. */
const centreY = (bounds: DarkBounds): number => (bounds.top + bounds.bottom) / 2 / bounds.imageHeight;

/**
 * Clip bands around the two bars, in PAGE coordinates.
 *
 * Absolute, not box-relative: `buildClip` REPLACES the default clip with whatever the
 * caller passes rather than offsetting it, so a box-relative band silently samples the
 * wrong rectangle. `takeLineScreenshot` is the only reason the box argument exists - it
 * builds the default clip from it.
 *
 * The two bars have to be measured separately: a bounding box over the whole canvas
 * cannot tell a taper from a uniform squash, because both narrow the silhouette and
 * only the per-band widths differ. A square shape would too, but it would be measuring
 * a drawn rectangle rather than the transform.
 */
function bands(box: BoundingBox): Bands {
  const band = (yRatio: number): ViewportClip => {
    const documentY = Math.round(DEFAULT_DOCUMENT_SIZE.height * yRatio);
    const start = documentToCanvasOffset(box, BAR_START_X, documentY, DEFAULT_DOCUMENT_SIZE);
    const end = documentToCanvasOffset(box, BAR_END_X, documentY, DEFAULT_DOCUMENT_SIZE);
    const margin = 40;
    return viewportClip({
      x: box.x + start.x - margin,
      y: box.y + start.y - margin,
      width: end.x - start.x + margin * 2,
      height: 90,
    });
  };
  return { top: band(TOP_BAR_Y_RATIO), bottom: band(BOTTOM_BAR_Y_RATIO) };
}

/** Draws a [DOCUMENT]-space bar through the canvas's measured contain fit. */
async function drawDocumentBar(page: Parameters<typeof drawLineFromDocument>[0], box: BoundingBox, y: number) {
  await drawLineFromDocument(page, box, BAR_START_X, y, BAR_END_X, y, {}, DEFAULT_DOCUMENT_SIZE);
}

/**
 * Selects the transform tool through `Edit ▸ Free Transform`.
 *
 * Two clicks, and both are necessary: the `Edit` host is a button that opens a menu, and
 * `Free Transform` is the only item inside it. `transform` has no rail tile and no
 * `tools-menu-transform-button` — Photoshop has no such tool, and this app's Tools rail and
 * Tools menu now agree with it — so the header menu is the only surface that selects it.
 */
async function openTransformTool(page: Parameters<typeof clickToolButton>[0]): Promise<void> {
  await page.getByTestId('header-edit-menu-button').click();
  await page.getByTestId('edit-menu-free-transform-button').click();
  // The toolbox swaps in with the tool; its sliders are what the specs drive next.
  await expect(page.locator('#trapezoid-slider')).toBeVisible();
  await expect(page.locator('#rotate-slider')).toBeVisible();
}

test.describe('Transform tool', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });
  // The canvas is laid out to a fixed aspect ratio and overflows the default 1280x720
  // viewport: the workspace canvas box is 974x840 starting at y=100, so its bottom 220
  // pixels sit below the fold. A bar drawn low on the layer would then be outside every
  // screenshot clip in this file, and the assertions below would report "no ink" for a
  // transform that worked. A viewport tall enough to hold the whole canvas removes the
  // ambiguity instead of leaving it to be rediscovered as a flaky failure.
  test.use({ viewport: { width: 1600, height: 1200 } });

  test('resizeX slider scales layer horizontally', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox).not.toBeNull();
    const box = canvasBox!;
    const wholeCanvas = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'resize-x-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before).not.toBeNull();

    await openTransformTool(page);
    await page.locator('#resize-x-slider').fill('150');
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const after = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'resize-x-after', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(after).not.toBeNull();
    expect(after!.width / before!.width).toBeGreaterThan(1.3);
    const heightRatio = after!.height / before!.height;
    expect(heightRatio).toBeGreaterThan(0.9);
    expect(heightRatio).toBeLessThan(1.1);
  });

  test('resizeY slider scales layer vertically', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox).not.toBeNull();
    const box = canvasBox!;
    const wholeCanvas = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'resize-y-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before).not.toBeNull();

    await openTransformTool(page);
    await page.locator('#resize-y-slider').fill('150');
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const after = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'resize-y-after', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(after).not.toBeNull();
    expect(after!.height / before!.height).toBeGreaterThan(1.3);
    const widthRatio = after!.width / before!.width;
    expect(widthRatio).toBeGreaterThan(0.9);
    expect(widthRatio).toBeLessThan(1.1);
  });

  test('skewX slider slants layer horizontally', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox).not.toBeNull();
    const box = canvasBox!;
    const wholeCanvas = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawLineFromDocument(page, box, 250, 150, 250, 350, {}, DEFAULT_DOCUMENT_SIZE);
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'skew-x-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before).not.toBeNull();

    await openTransformTool(page);
    await page.locator('#skew-x-slider').fill('30');
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const after = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'skew-x-after', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(after).not.toBeNull();
    expect(after!.width / before!.width).toBeGreaterThan(1.3);
    const heightRatio = after!.height / before!.height;
    expect(heightRatio).toBeGreaterThan(0.9);
    expect(heightRatio).toBeLessThan(1.1);
  });

  test('skewY slider slants layer vertically', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox).not.toBeNull();
    const box = canvasBox!;
    const wholeCanvas = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'skew-y-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before).not.toBeNull();

    await openTransformTool(page);
    await page.locator('#skew-y-slider').fill('30');
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const after = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'skew-y-after', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(after).not.toBeNull();
    expect(after!.height / before!.height).toBeGreaterThan(1.3);
    const widthRatio = after!.width / before!.width;
    expect(widthRatio).toBeGreaterThan(0.9);
    expect(widthRatio).toBeLessThan(1.1);
  });

  test('rotates a drawn layer 90 degrees and keeps the rotation after the commit', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox, 'workspace canvas should have visible coordinates').not.toBeNull();
    const box = canvasBox!;
    // Full canvas clip: a 90 degree rotation moves the bar to a different band, so
    // measuring a fixed band would read the rotation as "the ink disappeared".
    const wholeCanvas = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'rotate-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before, 'the drawn bar should be dark enough for the dark-pixel bounds').not.toBeNull();
    expect(before!.width / before!.height, 'a horizontal bar is wider than it is tall').toBeGreaterThan(3);

    await openTransformTool(page);
    // `title` rather than the accessible name: the button's text content is "+90°", and
    // content outranks `title` for the accessible name, so a role+name lookup for
    // "Rotate 90° Right" times out on a selector that reads like it should work.
    await page.getByTitle('Rotate 90° Right').click();
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const rotated = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'rotate-preview', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(rotated, 'the rotated bar should still be dark').not.toBeNull();
    expect(
      rotated!.height / rotated!.width,
      'a 90 degree rotation makes the bar taller than it is wide'
    ).toBeGreaterThan(3);
    // Dimension swap, not merely a change of orientation: a rotation preserves the
    // silhouette, so the long axis keeps its length. Catches a transform that scales
    // or clips on the way through the CTM.
    expect(rotated!.height / before!.width).toBeGreaterThan(0.8);
    expect(rotated!.height / before!.width).toBeLessThan(1.25);

    // And it must not move: a rotation is about the layer, so the ink's bounding-box
    // centre is invariant. The raster step is where this is easiest to get wrong - the
    // draw matrix carries its own translation, and a layer whose bounds are recomputed
    // from the same transform can end up shifted by one of the two. Expressed as a
    // fraction of the image so it survives a 2x display.
    expect(Math.abs(centreX(rotated!) - centreX(before!)), 'a rotation must not move the layer sideways').toBeLessThan(
      0.03
    );
    expect(
      Math.abs(centreY(rotated!) - centreY(before!)),
      'a rotation must not move the layer vertically'
    ).toBeLessThan(0.03);

    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    const committed = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'rotate-committed', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(committed, 'the committed layer should still be dark').not.toBeNull();
    expect(committed!.height / committed!.width, 'the commit must not drop the rotation').toBeGreaterThan(3);
  });

  /**
   * The history half, which the two geometry tests above deliberately never touched.
   *
   * `transform` declares `commit: 'affine-operation'` and `crop` declares
   * `commit: 'document-operation'`, and they are the only two commit kinds in the registry that
   * are not a raster. A raster commit is a whole-canvas operation whose undo is obvious; an
   * affine commit rewrites the layer's transform, so its undo has to put the ORIGINAL transform
   * back rather than merely drop a delta — and nothing in this file asserted that it did.
   *
   * The assertion is the bar's ASPECT, not its position, and that is the load-bearing choice. A
   * 90 degree rotation is a whole-number change of orientation, so the same stroke reads as a
   * horizontal bar before and after the undo and as a vertical bar in between. A replay that
   * dropped the entry, replayed to the wrong index, or left the affine operation applied with a
   * negated scale all of them show up as a bar that is not the shape it was, and a position-only
   * assertion would pass on some of them.
   */
  test('a rotate is one history entry that one undo returns to the original pixels', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox, 'workspace canvas should have visible coordinates').not.toBeNull();
    const box = canvasBox!;
    // Full canvas clip for every read, for the reason the first test gives: a 90 degree rotation
    // moves the bar into a different band, so a fixed band would read a correct rotation as "the
    // ink disappeared".
    const wholeCanvas: ViewportClip = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'undo-rotate-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before, 'the drawn bar should be dark enough for the dark-pixel bounds').not.toBeNull();
    expect(before!.width / before!.height, 'a horizontal bar is wider than it is tall').toBeGreaterThan(3);

    await openTransformTool(page);
    await page.getByTitle('Rotate 90° Right').click();
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const committed = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'undo-rotate-applied', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(committed, 'the committed layer should still be dark').not.toBeNull();
    expect(
      committed!.height / committed!.width,
      'the committed layer is the rotated bar, so the rotation is on the timeline'
    ).toBeGreaterThan(3);
    await expect(
      page.getByTestId('undo-button'),
      'committing the transform left a history entry to undo'
    ).toBeEnabled();

    // ONE UNDO, and the bar is the horizontal one again — the original pixels, not merely
    // something dark.
    await page.getByTestId('undo-button').click();
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    const afterUndo = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'undo-rotate-undone', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(afterUndo, 'the undone layer should still be dark').not.toBeNull();
    expect(
      afterUndo!.width / afterUndo!.height,
      'one undo must restore the original horizontal bar, so the affine operation is off the layer'
    ).toBeGreaterThan(3);
    // Dimension-for-dimension against the pre-transform bar, so "restored" means this stroke at
    // this size rather than some other horizontal bar. A rotate-then-restore path that rebuilt
    // the layer through a raster round trip loses a pixel row per hop and still passes the aspect
    // ratio; a tolerance is what separates that from a replay.
    expect(
      Math.abs(afterUndo!.width - before!.width) / before!.width,
      'the restored bar is the same length as the one that was drawn'
    ).toBeLessThan(0.05);
    expect(
      Math.abs(afterUndo!.height - before!.height) / before!.height,
      'the restored bar is the same thickness as the one that was drawn'
    ).toBeLessThan(0.15);
  });

  test('Move and Free Transform replay as two separate edits', async ({ page }) => {
    await page.goto('/');
    const canvas = page.getByTestId('workspace-canvas');
    const box = await canvas.boundingBox();
    expect(box, 'workspace canvas should have visible coordinates').not.toBeNull();
    if (!box) throw new Error('Workspace canvas has no bounding box');

    const historyRows = page.getByTitle('Click to go back to this state');
    const readPixels = () => canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL());
    const readBounds = async () => {
      const pixels = await readPixels();
      return getDarkPixelBounds(Buffer.from(pixels.slice(pixels.indexOf(',') + 1), 'base64'), WHOLE_CAPTURE);
    };
    await expect(historyRows).toHaveCount(1);
    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));

    // Draw an L in one stroke so both arms belong to the same newly painted layer.
    const start = documentToCanvasOffset(box, 370, 180);
    const corner = documentToCanvasOffset(box, 170, 180);
    const end = documentToCanvasOffset(box, 170, 240);
    await page.mouse.move(box.x + start.x, box.y + start.y);
    await page.mouse.down();
    await page.mouse.move(box.x + corner.x, box.y + corner.y, { steps: 12 });
    await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 6 });
    await page.mouse.up();
    await expect(historyRows).toHaveCount(2);
    await expect.poll(async () => (await readBounds()) !== null, { message: 'the painted L is visible' }).toBe(true);
    const original = (await readBounds())!;
    expect(original.width / original.height).toBeGreaterThan(2);
    const paintedPixels = await readPixels();

    const moveBy = { x: 180, y: 160 };
    await clickToolButton(page, 'reposition');
    await expectToolSelected(page, 'reposition');
    await drawLineFromDocument(page, box, 270, 180, 270 + moveBy.x, 180 + moveBy.y, { steps: 12 });
    await expect(historyRows, 'Move appends one history row').toHaveCount(3);
    await expect
      .poll(
        async () => {
          const moved = await readBounds();
          if (!moved) return Infinity;
          return Math.max(
            Math.abs(centreX(moved) - centreX(original) - moveBy.x / DEFAULT_DOCUMENT_SIZE.width),
            Math.abs(centreY(moved) - centreY(original) - moveBy.y / DEFAULT_DOCUMENT_SIZE.height)
          );
        },
        { message: 'Move translates the mark by the drag distance' }
      )
      .toBeLessThan(0.02);
    const moved = (await readBounds())!;
    const movedPixels = await readPixels();

    await openTransformTool(page);
    await page.getByTitle('Rotate 90° Right').click();
    await expect(historyRows, 'Rotate appends a row after Move').toHaveCount(4);
    await expect
      .poll(
        async () => {
          const bounds = await readBounds();
          return bounds ? bounds.height / bounds.width : 0;
        },
        { message: 'a right-angle rotation makes the mark taller than it is wide' }
      )
      .toBeGreaterThan(2);
    const rotated = (await readBounds())!;
    expect(Math.abs(centreX(rotated) - centreX(moved)), 'rotation keeps the moved horizontal position').toBeLessThan(
      0.03
    );
    expect(Math.abs(centreY(rotated) - centreY(moved)), 'rotation keeps the moved vertical position').toBeLessThan(
      0.03
    );
    const rotatedPixels = await readPixels();
    const rotatedImage = await loadImageData(
      Buffer.from(rotatedPixels.slice(rotatedPixels.indexOf(',') + 1), 'base64')
    );
    const rotatedArmInset = Math.round(rotated.width * 0.15);
    const isDarkAt = async (x: number, y: number) => {
      const color = await getColorAtPoint(rotatedImage, Math.round(x), Math.round(y), 0);
      return color !== null && Math.max(color.red, color.green, color.blue) < 80;
    };
    expect(
      await isDarkAt(rotated.right - rotatedArmInset, centreY(rotated) * rotated.imageHeight),
      'Rotate 90° Right keeps the long arm on the right side'
    ).toBe(true);
    expect(
      await isDarkAt(centreX(rotated) * rotated.imageWidth, rotated.top + rotatedArmInset),
      'Rotate 90° Right places the short arm across the top'
    ).toBe(true);
    expect(
      await isDarkAt(rotated.left + rotatedArmInset, centreY(rotated) * rotated.imageHeight),
      'a left rotation would put the long arm on the opposite side'
    ).toBe(false);

    await getUndoButton(page).click();
    await expect.poll(readPixels, { message: 'Undo Rotate restores the moved pixels' }).toBe(movedPixels);
    await getUndoButton(page).click();
    await expect.poll(readPixels, { message: 'Undo Move restores the painted pixels' }).toBe(paintedPixels);
    await getRedoButton(page).click();
    await expect.poll(readPixels, { message: 'Redo Move restores the moved pixels' }).toBe(movedPixels);
    await getRedoButton(page).click();
    await expect.poll(readPixels, { message: 'Redo Rotate restores the rotated pixels' }).toBe(rotatedPixels);
  });

  test('tapers a layer so the bottom narrows and the top does not, and keeps it after the commit', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox, 'workspace canvas should have visible coordinates').not.toBeNull();
    const box = canvasBox!;
    const clip = bands(box);

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    for (const yRatio of [TOP_BAR_Y_RATIO, BOTTOM_BAR_Y_RATIO]) {
      await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * yRatio));
    }
    // The default redraw clip is a band around the middle of the canvas, which holds
    // neither bar here, so the wait has to name the bands the assertions read.
    await waitForCanvasRedraw(page, box, { clip: clip.top });
    await waitForCanvasRedraw(page, box, { clip: clip.bottom });

    const topBefore = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'taper-top-before', testInfo, clip.top),
      await workspaceDocumentPixelMask(page, box, clip.top)
    );
    const bottomBefore = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'taper-bottom-before', testInfo, clip.bottom),
      await workspaceDocumentPixelMask(page, box, clip.bottom)
    );
    expect(topBefore, 'the top bar should be dark').not.toBeNull();
    expect(bottomBefore, 'the bottom bar should be dark').not.toBeNull();
    // Two bars of the same length, so any difference after the transform is the
    // transform's doing rather than the drawing's.
    expect(Math.abs(topBefore!.width - bottomBefore!.width) / topBefore!.width).toBeLessThan(0.15);

    await openTransformTool(page);
    await page.locator('#trapezoid-slider').fill(String(TAPER));
    // Same reasoning as the wait after drawing: the default clip is the middle band,
    // which is empty in this fixture, so waiting on it would time out on a transform
    // that rendered perfectly.
    await waitForCanvasRedraw(page, box, { clip: clip.top });
    await waitForCanvasRedraw(page, box, { clip: clip.bottom });

    const topAfter = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'taper-top-after', testInfo, clip.top),
      await workspaceDocumentPixelMask(page, box, clip.top)
    );
    const bottomAfter = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'taper-bottom-after', testInfo, clip.bottom),
      await workspaceDocumentPixelMask(page, box, clip.bottom)
    );
    expect(topAfter, 'the top bar should still be dark').not.toBeNull();
    expect(bottomAfter, 'the bottom bar should still be dark').not.toBeNull();

    // The signature of a taper, as opposed to a horizontal squash: the rows scale by
    // how far down the layer they are, so the top row keeps most of its width and the
    // bottom row keeps 1 - TAPER/100 of what the same row had before.
    expect(topAfter!.width / topBefore!.width, 'the upper part of the layer keeps most of its width').toBeGreaterThan(
      0.65
    );
    expect(bottomAfter!.width / bottomBefore!.width, 'the lower part of the layer narrows hard').toBeLessThan(0.5);
    expect(bottomAfter!.width / bottomBefore!.width, 'the narrowed bar still has ink').toBeGreaterThan(0.05);

    // Each row is scaled about the layer's horizontal centre, so the surviving bottom
    // bar is centred in the band rather than pinned to one edge. A wrong translation in
    // the CTM, or a homography solved from the corners in the wrong order, shows up
    // here as an off-centre bar.
    const bottomCentre = (bottomAfter!.left + bottomAfter!.right) / 2;
    const imageWidth = bottomAfter!.imageWidth;
    expect(Math.abs(bottomCentre - imageWidth / 2) / imageWidth, 'the narrowed bar stays centred').toBeLessThan(0.1);

    await waitForCanvasRedraw(page, box, { clip: clip.bottom });
    const committedBottom = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'taper-bottom-committed', testInfo, clip.bottom),
      await workspaceDocumentPixelMask(page, box, clip.bottom)
    );
    expect(committedBottom, 'the committed layer should still be dark').not.toBeNull();
    expect(committedBottom!.width / bottomBefore!.width, 'the commit must not drop the taper').toBeLessThan(0.5);
  });

  test('a slider drag lands as one history entry when the pointer is released', async ({ page }, testInfo) => {
    // The behaviour the whole commit model rests on, and the one this spec file could not
    // express before: a drag PREVIEWS while it is in motion and COMMITS on release, with
    // no button press and no tool switch. Until this test existed, the only way to land a
    // transform was to leave the tool.
    await page.goto('/');
    const canvasBox = (await page.getByTestId('workspace-canvas').boundingBox()) ?? null;
    expect(canvasBox, 'workspace canvas should have visible coordinates').not.toBeNull();
    const box = canvasBox!;
    const wholeCanvas: ViewportClip = viewportClip({
      x: box.x,
      y: box.y,
      width: Math.floor(box.width),
      height: Math.floor(box.height),
    });

    await clickToolButton(page, 'draw');
    await page.locator('#size-slider').fill(String(BRUSH_SIZE));
    await drawDocumentBar(page, box, Math.round(DEFAULT_DOCUMENT_SIZE.height * 0.5));
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });

    const before = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'drag-before', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(before, 'the bar was drawn and visible').not.toBeNull();
    const originalRatio = before!.width / before!.height;
    expect(originalRatio, 'the bar starts out wider than it is tall').toBeGreaterThan(3);

    await openTransformTool(page);

    // Nothing is committed while the pointer is still down, so the undo stack must still
    // hold exactly the one entry the draw created.
    const slider = page.locator('#rotate-slider');
    const sliderBox = await slider.boundingBox();
    expect(sliderBox, 'the rotate slider has a box').not.toBeNull();
    const y = sliderBox!.y + sliderBox!.height / 2;
    await page.mouse.move(sliderBox!.x + sliderBox!.width * 0.5, y);
    await page.mouse.down();
    await page.mouse.move(sliderBox!.x + sliderBox!.width * 0.7, y);

    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    const midDrag = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'drag-in-motion', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(midDrag, 'the drag is previewed while the pointer is down').not.toBeNull();
    expect(
      midDrag!.height,
      'the in-flight rotation materially increases the horizontal bar height before pointer release'
    ).toBeGreaterThan(before!.height * 2);

    // And now the release. This is the step that must write history.
    await page.mouse.move(sliderBox!.x + sliderBox!.width * 0.98, y);
    await page.mouse.up();

    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    const after = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'drag-released', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(after, 'the released drag changed the layer').not.toBeNull();
    expect(
      after!.width / after!.height,
      'a near-90 degree rotation of a wide bar leaves it taller than it is wide, so the ' +
        'committed geometry really is on the layer and not only in the panel'
    ).toBeLessThan(1);

    // One undo returns the original bar, which is what "one history entry" means here: the
    // drag is a single entry, not one per frame the pointer crossed.
    await page.getByTestId('undo-button').click();
    await waitForCanvasRedraw(page, box, { clip: wholeCanvas });
    const undone = await getDarkPixelBounds(
      await takeLineScreenshot(page, box, 'drag-undone', testInfo, wholeCanvas),
      await workspaceDocumentPixelMask(page, box, wholeCanvas)
    );
    expect(undone, 'one undo restored something').not.toBeNull();
    expect(
      Math.abs(undone!.width / undone!.height - originalRatio) / originalRatio,
      'one undo returns the original horizontal bar, so the whole drag was one entry'
    ).toBeLessThan(0.15);
  });

  test('mirrors an asymmetric black squiggle horizontally and vertically', async ({ page }, testInfo) => {
    await page.goto('/');

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    await page.locator('#size-slider').fill('18');

    // Selecting Draw can scroll the page, so measure the canvas after selecting it.
    const canvasBox = await page.getByTestId('workspace-canvas').boundingBox();
    expect(canvasBox, 'workspace canvas should have visible coordinates').not.toBeNull();
    const canvas = canvasBox!;
    const clip: ViewportClip = viewportClip({
      x: Math.floor(canvas.x),
      y: Math.floor(canvas.y),
      width: Math.floor(canvas.width),
      height: Math.floor(canvas.height),
    });

    // The uneven squiggle makes both mirrors visible: a pentagon is horizontally symmetric and
    // cannot prove that the left-to-right mirror button did anything.
    const squiggle = [
      { x: 150, y: 160 },
      { x: 290, y: 170 },
      { x: 365, y: 230 },
      { x: 415, y: 300 },
      { x: 430, y: 185 },
      { x: 505, y: 190 },
      { x: 560, y: 185 },
      { x: 580, y: 200 },
      { x: 565, y: 225 },
      { x: 530, y: 250 },
      { x: 520, y: 270 },
      { x: 540, y: 290 },
      { x: 610, y: 295 },
    ].map(({ x, y }) => documentToCanvasOffset(canvas, x, y, DEFAULT_DOCUMENT_SIZE));
    await page.mouse.move(canvas.x + squiggle[0].x, canvas.y + squiggle[0].y);
    await page.mouse.down();
    for (const point of squiggle.slice(1)) {
      await page.mouse.move(canvas.x + point.x, canvas.y + point.y, { steps: 10 });
    }
    await page.mouse.up();
    await waitForCanvasRedraw(page, canvas, { clip });

    await page.getByTestId('header-edit-menu-button').click();
    await page.getByTestId('edit-menu-free-transform-button').click();
    let previous = await takeLineScreenshot(page, canvas, 'squiggle-before-mirrors', testInfo, clip);

    for (const step of [
      { name: 'squiggle-mirror-right-to-left', button: 'Mirror Horizontal' },
      { name: 'squiggle-mirror-bottom-to-top', button: 'Mirror Vertical' },
    ]) {
      await page.getByTitle(step.button).click();
      await expect
        .poll(async () => !(await page.screenshot({ clip })).equals(previous), {
          message: `${step.name} should change the previous canvas image`,
        })
        .toBe(true);

      const current = await takeLineScreenshot(page, canvas, step.name, testInfo, clip);
      expect(current.equals(previous), `${step.name} should differ from the previous screenshot`).toBe(false);
      previous = current;
    }
  });
});
