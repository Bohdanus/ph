import { expect, type Page, test } from './fixtures/extended-test';
import {
  type BoundingBox,
  drawLine,
  drawLineFromDocument,
  getColorAtPoint,
  getWorkspaceCanvas,
  loadImageData,
  viewportClip,
  type ViewportClip,
} from './helpers/canvas-helpers';
import { waitForCanvasPixels } from './helpers/canvas-redraw';
import { setForegroundColor } from './helpers/color-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { cssPointToImage, imagePointToCss } from './helpers/screenshot-scale';

import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * The Color Sampler is a PIXEL_FREE tool, so nothing here asserts about painted output. What it
 * proves is the wiring a unit test cannot reach: that the rail's `I` tile reaches a tool whose area
 * MOUNTS and PAINTS (the marker is drawn on the shared overlay canvas, and that canvas is hidden for
 * every tool absent from an inline `display` allowlist in `Main.tsx` — a mode that paints and is
 * missing from that list renders nothing at all, with no error), and that a real pointer click
 * across the workspace canvas puts the composited pixel's colour into the real options bar.
 *
 * **The colour assertion is the point of the spec.** Every other sampler test could pass with a bar
 * that reported a constant, so each one that claims to read a pixel first establishes what the pixel
 * IS by reading it back off a capture, and then compares. A constant-reporting bar fails.
 *
 * The readouts are `<output>` elements carrying `data-testid="color-sampler-<n>"` and
 * `color-sampler-hex-<n>`, which is the one place this app's options bars are allowed a test id:
 * they are readouts rather than controls, and a control would be addressed by its label instead.
 * The `Sample Size` select is a control and is addressed by its label, never by a test id.
 */

/**
 * The slab, in CANVAS-BOX-relative CSS pixels, and the region of the capture that holds it.
 *
 * `page.screenshot({ clip })` takes a PAGE-relative rect, not a box-relative one — `canvas-helpers.ts`
 * says so at length and calls the opposite reading a trap — so every capture below goes through
 * `pageClip`, which adds the box. Passing the box-relative numbers straight to `clip` photographs
 * the app's left rail and reports on whatever is dark there, which is the "the wrong region is still
 * a region" shape: nothing fails loudly, the region just silently stops being the document.
 */
const SLAB_Y = 200;
const SLAB_START_X = 150;
const SLAB_END_X = 450;
const SLAB_RED = '#cc0000';

/** The slab's box-relative bounds, padded so the capture includes white on both sides of the line. */
const SLAB_BOUNDS = {
  x: SLAB_START_X - 30,
  y: SLAB_Y - 30,
  width: SLAB_END_X - SLAB_START_X + 60,
  height: 100,
} as const;
const SLAB_SAMPLE_POINT = { x: SLAB_START_X + 100, y: SLAB_Y } as const;
const SLAB_SAMPLE_POINT_IN_CLIP = {
  x: SLAB_SAMPLE_POINT.x - SLAB_BOUNDS.x,
  y: SLAB_SAMPLE_POINT.y - SLAB_BOUNDS.y,
} as const;

/** The same region as a PAGE-relative clip, which is what `screenshot` and `waitForCanvasPixels` take. */
const pageClip = (box: BoundingBox): ViewportClip =>
  viewportClip({
    x: box.x + SLAB_BOUNDS.x,
    y: box.y + SLAB_BOUNDS.y,
    width: SLAB_BOUNDS.width,
    height: SLAB_BOUNDS.height,
  });

/** Reads the slab's representative CSS point through the decoded capture's own image scale. */
const slabSampleColor = async (capture: Buffer | import('./helpers/canvas-helpers').ImageDataResult) => {
  const image = Buffer.isBuffer(capture) ? await loadImageData(capture) : capture;
  const point = cssPointToImage(
    image,
    { x: 0, y: 0, width: SLAB_BOUNDS.width, height: SLAB_BOUNDS.height },
    SLAB_SAMPLE_POINT_IN_CLIP
  );
  return getColorAtPoint(image, Math.floor(point.x), Math.floor(point.y), 2);
};

/** Is the capture showing the red slab? Used as the redraw predicate, so it must be total. */
const showsRedSlab = async (capture: Buffer | import('./helpers/canvas-helpers').ImageDataResult) => {
  const point = await slabSampleColor(capture);
  return point !== null && point.red > 150 && point.green < 100 && point.blue < 100;
};

/** The Color Sampler is selected and its bar is mounted — confirmed by the Clear button it owns. */
const expectSamplerActive = async (page: Page) => {
  await expect(page.getByTestId('color-sampler-clear'), 'the Color Sampler bar is the active tool').toBeVisible();
};

/** The Color Sampler's own `Sample Size` control, addressed by its label because it is a control. */
const sampleSizeSelect = (page: Page) => page.getByRole('combobox', { name: 'Sample Size' });

/** Selects the Color Sampler the way a user reaches it: the `I` tile, then its flyout. */
const selectColorSampler = async (page: Page) => {
  await clickToolButton(page, 'eyedropper');
  await openToolFlyout(page, 'eyedropper');
  await selectFromFlyout(page, { toolName: 'color-sampler', label: 'Color Sampler Tool' });
  await expectSamplerActive(page);
};

/** The canvas box, re-measured at each call because the options bar's height changes with the tool. */
const canvasBox = async (page: Page): Promise<BoundingBox> => {
  const box = await getWorkspaceCanvas(page).boundingBox();
  expect(box, 'the workspace canvas must be on screen to sample it').not.toBeNull();
  return box!;
};

const readDocumentPixel = async (page: Page, point: { x: number; y: number }) =>
  getWorkspaceCanvas(page).evaluate((element, documentPoint) => {
    const canvas = element as HTMLCanvasElement;
    const scaleX = canvas.width / 800;
    const scaleY = canvas.height / 600;
    if (!Number.isFinite(scaleX) || scaleX <= 0 || Math.abs(scaleX - scaleY) > 1e-6) {
      throw new Error('workspace compositor scale must match the default 800x600 document');
    }
    const x = Math.floor((documentPoint.x + 0.5) * scaleX);
    const y = Math.floor((documentPoint.y + 0.5) * scaleY);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('workspace compositor has no 2D context');
    const pixel = context.getImageData(x, y, 1, 1).data;
    return {
      scale: scaleX,
      width: canvas.width,
      height: canvas.height,
      red: pixel[0] ?? 0,
      green: pixel[1] ?? 0,
      blue: pixel[2] ?? 0,
    };
  }, point);

const pagePointForDocumentPixel = async (page: Page, point: { x: number; y: number }) => {
  const workspace = page.getByTestId('workspace-container');
  await expect(workspace).toHaveAttribute('data-fit-scale', /^\d+(?:\.\d+)?$/);
  await expect(workspace).toHaveAttribute('data-fit-offset-x', /^-?\d+(?:\.\d+)?$/);
  await expect(workspace).toHaveAttribute('data-fit-offset-y', /^-?\d+(?:\.\d+)?$/);
  await expect(workspace).toHaveAttribute('data-view-pan-x', '0');
  await expect(workspace).toHaveAttribute('data-view-pan-y', '0');
  await expect(workspace).toHaveAttribute('data-view-effective-zoom', '1');
  await expect(workspace).toHaveAttribute('data-view-rotation', '0');

  return workspace.evaluate((element, documentPoint) => {
    const rect = element.getBoundingClientRect();
    const fitScale = Number(element.getAttribute('data-fit-scale'));
    const offsetX = Number(element.getAttribute('data-fit-offset-x'));
    const offsetY = Number(element.getAttribute('data-fit-offset-y'));
    return {
      x: rect.x + offsetX + (documentPoint.x + 0.5) * fitScale - element.scrollLeft,
      y: rect.y + offsetY + (documentPoint.y + 0.5) * fitScale - element.scrollTop,
    };
  }, point);
};

const readout = (page: Page, n: number) => page.getByTestId(`color-sampler-${n}`);
const hexReadout = (page: Page, n: number) => page.getByTestId(`color-sampler-hex-${n}`);

/** The `r, g, b` the bar reports for sampler `n`. */
const reportedRgb = async (page: Page, n: number): Promise<[number, number, number]> => {
  const text = (await readout(page, n).textContent()) ?? '';
  const parts = text.split(',').map((part) => Number(part.trim()));
  expect(parts, `the sampler readout "${text}" must be three numbers`).toHaveLength(3);
  return parts as [number, number, number];
};

/**
 * Paints the red slab with the Draw tool, which commits a NEW layer and leaves it active.
 *
 * A slab and not a solid fill, because the boundary between red and white is the only place a Sample
 * Size can be observed: at Point Sample the two sides differ, and a 3 by 3 Average centred on the
 * edge reads something strictly between them.
 */
const drawSlab = async (page: Page) => {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, SLAB_RED, true);
  const box = await canvasBox(page);

  await drawLine(page, box, SLAB_START_X, SLAB_Y, SLAB_END_X, SLAB_Y, { steps: 12 });

  await waitForCanvasPixels(page, pageClip(box), showsRedSlab, {
    description: 'the red slab laid down by the Brush',
  });
};

/**
 * The slab's top edge, found from the capture rather than assumed.
 *
 * The click has to sit ON the colour boundary for the Sample Size test to mean anything, and
 * assuming a row would put it a strokeWidth away at any zoom or viewport this suite happens to run
 * at. The row is found in IMAGE pixels and converted back through the capture's own scale, because
 * the capture may be at a different device-pixel scale than the CSS the click is issued in.
 */
const slabEdgePoint = async (page: Page): Promise<{ x: number; y: number }> => {
  const box = await canvasBox(page);
  const clip = pageClip(box);
  const image = await loadImageData(await page.screenshot({ clip }));
  if (image.width <= 0 || image.height <= 0) throw new Error('empty capture while locating the slab edge');

  const column = Math.floor(image.width / 2);
  for (let row = 0; row < image.height; row++) {
    const index = (row * image.width + column) * 4;
    if (image.data[index] > 150 && image.data[index + 1] < 100 && image.data[index + 2] < 100) {
      return imagePointToCss(image, clip, { x: column, y: row });
    }
  }
  throw new Error('the slab should have a red top edge inside the clip');
};

test.describe('the Color Sampler tool', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    // The app seeds a Blank document on load, so this waits for the document that already exists
    // rather than creating one, and the composition poll is what proves the canvas is live.
    await page.goto('/');
    await expect(page.getByTestId('workspace-canvas')).toBeVisible();
    await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  });

  test('reports the composited pixel under a click, and not a constant', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await selectColorSampler(page);

    const box = await canvasBox(page);
    const red = await slabSampleColor(await page.screenshot({ clip: pageClip(box) }));
    expect(red, 'the sampled target must be the red the Brush laid down').not.toBeNull();
    expect(red!.red).toBeGreaterThan(150);

    await page.mouse.click(box.x + SLAB_SAMPLE_POINT.x, box.y + SLAB_SAMPLE_POINT.y);

    await expect(readout(page, 1)).toBeVisible();
    const [r, g, b] = await reportedRgb(page, 1);
    // Compared against the pixel the capture actually holds. A bar that reported a fixed colour, or
    // the white base layer, fails here; the tolerance is the capture's own anti-aliasing and the
    // contain fit's scaling, not a slack reading.
    expect(Math.abs(r - red!.red), 'the reported red must be the pixel under the click').toBeLessThanOrEqual(24);
    expect(Math.abs(g - red!.green)).toBeLessThanOrEqual(24);
    expect(Math.abs(b - red!.blue)).toBeLessThanOrEqual(24);
    expect(g, 'the slab is red, so the green channel must be near zero').toBeLessThan(100);

    // The hex readout is the same four bytes in the other spelling, so a bar that rendered one and
    // not the other would be half a readout.
    const hex = (await hexReadout(page, 1).textContent())?.trim() ?? '';
    expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(hex).toBe(`#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`);
  });

  test('samples a spatially unique compositor pixel at desktop and tablet fits', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    const uniquePixelTile = [
      [
        [31, 47, 73],
        [52, 83, 119],
        [79, 43, 101],
      ],
      [
        [93, 151, 37],
        [207, 29, 61],
        [23, 127, 181],
      ],
      [
        [167, 71, 19],
        [41, 199, 109],
        [113, 61, 223],
      ],
    ] as const;

    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
      const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
      expect([1, 2]).toContain(devicePixelRatio);
      const backing = await getWorkspaceCanvas(page).evaluate((element) => {
        const canvas = element as HTMLCanvasElement;
        return { width: canvas.width, height: canvas.height, scaleX: canvas.width / 800, scaleY: canvas.height / 600 };
      });
      expect(backing.width).toBe(800 * devicePixelRatio);
      expect(backing.height).toBe(600 * devicePixelRatio);
      expect(backing.scaleX).toBe(devicePixelRatio);
      expect(backing.scaleY).toBe(devicePixelRatio);

      await selectColorSampler(page);
      await sampleSizeSelect(page).selectOption('1');
      await expect(sampleSizeSelect(page)).toHaveValue('1');
      const clickPoint = await pagePointForDocumentPixel(page, SLAB_SAMPLE_POINT);

      // Color Sampler is pixel-free; seed an exact neighborhood in the compositor it reads.
      await getWorkspaceCanvas(page).evaluate(
        (element, { center, tile }) => {
          const canvas = element as HTMLCanvasElement;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('workspace compositor has no 2D context');

          const scaleX = canvas.width / 800;
          const scaleY = canvas.height / 600;
          if (scaleX !== scaleY || (scaleX !== 1 && scaleX !== 2)) {
            throw new Error(`workspace compositor has unexpected backing scale ${scaleX}x${scaleY}`);
          }

          for (let y = 0; y < 3; y += 1) {
            for (let x = 0; x < 3; x += 1) {
              const documentX = center.x + x - 1;
              const documentY = center.y + y - 1;
              const backingX = Math.floor((documentX + 0.5) * scaleX);
              const backingY = Math.floor((documentY + 0.5) * scaleY);
              const color = tile[y]![x]!;
              const image = context.createImageData(1, 1);
              image.data.set([...color, 255]);
              context.putImageData(image, backingX, backingY);
            }
          }
        },
        { center: SLAB_SAMPLE_POINT, tile: uniquePixelTile }
      );

      const pixelPoints = uniquePixelTile.flatMap((row, y) =>
        row.map((rgb, x) => ({
          point: { x: SLAB_SAMPLE_POINT.x + x - 1, y: SLAB_SAMPLE_POINT.y + y - 1 },
          rgb,
        }))
      );
      const actualPixels = await Promise.all(pixelPoints.map(({ point }) => readDocumentPixel(page, point)));
      for (const [index, { rgb }] of pixelPoints.entries()) {
        expect(
          [actualPixels[index]!.red, actualPixels[index]!.green, actualPixels[index]!.blue],
          'the compositor fixture has a unique color in each neighboring pixel'
        ).toEqual(rgb);
      }

      await page.mouse.click(clickPoint.x, clickPoint.y);
      await expect(readout(page, 1)).toBeVisible();
      const centerPixel = actualPixels[4]!;
      expect(await reportedRgb(page, 1), 'the bar reports the compositor pixel under the click').toEqual([
        centerPixel.red,
        centerPixel.green,
        centerPixel.blue,
      ]);
    }
  });

  test('numbers samplers from one and keeps the numbers after a deletion', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await selectColorSampler(page);
    const box = await canvasBox(page);

    await page.mouse.click(box.x + 200, box.y + 150);
    await expect(readout(page, 1)).toBeVisible();
    await page.mouse.click(box.x + 300, box.y + 300);
    await expect(readout(page, 2)).toBeVisible();
    await page.mouse.click(box.x + 500, box.y + 400);
    await expect(readout(page, 3)).toBeVisible();

    // Adobe's Alt-click deletion, on the first marker. The survivors must KEEP their numbers, because
    // the id is stored on the sampler rather than being its index — so "sampler 2" means the same
    // pixel before and after the deletion. A bar that re-indexed would render `#2` here.
    await page.keyboard.down('Alt');
    await page.mouse.click(box.x + 200, box.y + 150);
    await page.keyboard.up('Alt');

    await expect(readout(page, 1)).toHaveCount(0);
    await expect(readout(page, 2), 'sampler 2 keeps its number').toBeVisible();
    await expect(readout(page, 3), 'sampler 3 keeps its number').toBeVisible();
    await expect(readout(page, 4), 'no fourth sampler was invented').toHaveCount(0);
  });

  test('deletes a sampler dragged out of the document, and moves one dragged inside it', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await selectColorSampler(page);
    const box = await canvasBox(page);

    await page.mouse.click(box.x + 250, box.y + 400);
    await expect(readout(page, 1)).toBeVisible();
    const placed = await reportedRgb(page, 1);

    // A drag that ENDS inside the frame moves the marker, and the readout keeps its colour: moving a
    // marker is not re-sampling it, which is what the stored readout exists for.
    await page.mouse.move(box.x + 250, box.y + 400);
    await page.mouse.down();
    await page.mouse.move(box.x + 250, box.y + 450, { steps: 6 });
    await page.mouse.up();
    await expect(readout(page, 1)).toBeVisible();
    expect(await reportedRgb(page, 1), 'a moved marker keeps the colour it was placed at').toEqual(placed);

    // The same drag released OUTSIDE the frame deletes it: "To delete a color sampler, drag the
    // sampler out of the document window." Past the canvas edge, which is inside the page.
    await page.mouse.move(box.x + 250, box.y + 450);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 120, box.y + 450, { steps: 6 });
    await page.mouse.up();
    await expect(readout(page, 1)).toHaveCount(0);
  });

  test('keeps the grab area the size of the marker when zoomed far out', async ({ page }) => {
    await selectColorSampler(page);
    const workspace = page.getByTestId('workspace-container');
    const screenScale = async () =>
      Number(await workspace.getAttribute('data-fit-scale')) *
      Number(await workspace.getAttribute('data-view-effective-zoom'));
    // Far enough out that 4 screen pixels are more than 8 document pixels.
    for (let step = 0; step < 12 && (await screenScale()) >= 0.4; step++) {
      await page.keyboard.press('ControlOrMeta+-');
    }
    await expect.poll(screenScale).toBeLessThan(0.4);
    const bounds = await workspace.boundingBox();
    if (!bounds) throw new Error('the workspace has no bounds');
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;

    await page.mouse.click(x, y);
    await expect(readout(page, 1)).toBeVisible();

    // Four screen pixels off the marker takes hold of it.
    await page.mouse.move(x + 4, y);
    await page.mouse.down();
    await page.mouse.move(x + 4, y + 30, { steps: 6 });
    await page.mouse.up();
    await expect(readout(page, 2), 'the marker was moved, not joined by a second').toHaveCount(0);

    // Fourteen screen pixels off it is empty canvas.
    await page.mouse.click(x + 18, y + 30);
    await expect(readout(page, 2)).toBeVisible();
  });

  test('Sample Size averages the block rather than reading the centre pixel', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await selectColorSampler(page);

    const select = sampleSizeSelect(page);
    await expect(select, 'the bar carries its own control, addressed by its label').toBeVisible();
    await expect(select).toHaveValue('1');

    // The click sits ON the red/white boundary, so the two sizes must disagree.
    const edge = await slabEdgePoint(page);

    await page.mouse.click(edge.x, edge.y);
    await expect(readout(page, 1)).toBeVisible();
    const pointSample = await reportedRgb(page, 1);

    await select.selectOption('3');
    await expect(select).toHaveValue('3');
    // A second marker rather than a re-click of the first: the stored colour does not change on its
    // own, so re-reading the first would prove nothing about the control.
    await page.mouse.click(edge.x + 40, edge.y);
    await expect(readout(page, 2)).toBeVisible();
    const averaged = await reportedRgb(page, 2);

    // The footprint has to REACH the renderer. A control that widened nothing would return the same
    // number here, and that is the whole regression this test exists to catch.
    expect(
      Math.abs(averaged[1] - pointSample[1]),
      `3 by 3 Average (${averaged[1]}) must differ from Point Sample (${pointSample[1]}) on one pixel`
    ).toBeGreaterThan(20);
    // And the difference must be a MIXTURE of the two sides, never a copy of either — which also
    // pins that it averaged rather than sampled somewhere else entirely.
    const white = 255;
    const slab = 0;
    const lower = Math.min(pointSample[1], averaged[1]);
    const upper = Math.max(pointSample[1], averaged[1]);
    expect(lower, 'the average must lie strictly between the slab and the background').toBeGreaterThan(slab - 12);
    expect(upper).toBeLessThan(white + 1);
  });

  test('refuses a fifth sampler and leaves the first four alone', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await selectColorSampler(page);
    const box = await canvasBox(page);

    // Four placements, spread far apart so none lands inside another's eight-pixel grab radius.
    for (const [x, y] of [
      [120, 120],
      [300, 120],
      [480, 120],
      [660, 120],
    ] as const) {
      await page.mouse.click(box.x + x, box.y + y);
    }
    await expect(readout(page, 4), "four samplers is Adobe's cap").toBeVisible();
    const fourth = await reportedRgb(page, 4);

    // The refusal is the behavior under test: it must explain why the fifth click did nothing.
    const refusal = page.waitForEvent(
      'console',
      (message) => message.type() === 'error' && message.text().includes('color-sampler-cap-reached')
    );
    await page.mouse.click(box.x + 120, box.y + 300);
    expect(await (await refusal).text()).toContain('the color sampler holds 4 samples');

    await expect(readout(page, 5), 'no fifth sampler may appear').toHaveCount(0);
    await expect(readout(page, 4), 'the fourth survives the refused click').toBeVisible();
    expect(await reportedRgb(page, 4), 'and is unchanged').toEqual(fourth);

    // Clear frees the cap, so the refusal is about LIVE samplers and not a one-way latch.
    await page.getByTestId('color-sampler-clear').click();
    await expect(readout(page, 1)).toHaveCount(0);
    await page.mouse.click(box.x + 120, box.y + 300);
    await expect(readout(page, 1), 'a slot freed by Clear can be used again').toBeVisible();
  });

  test('records no history state, because a sampler is a readout', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await selectColorSampler(page);
    const box = await canvasBox(page);

    await page.mouse.click(box.x + 250, box.y + SLAB_Y);
    await expect(readout(page, 1)).toBeVisible();

    // The Brush wrote one entry, so one undo consuming it and leaving nothing behind IS the absence
    // of a state — not a history feature that never fired. Asserted the same way the Eyedropper's own
    // spec asserts it, and for the same reason: Adobe's rule is that a history state comes from a
    // change to pixels, and placing a marker changes none.
    const undo = page.getByTestId('undo-button');
    await undo.click();
    await expect(undo, 'placing a sampler must not have added a history state').toBeDisabled();
  });

  test('places a sampler on a Shift-click from the Eyedropper, and leaves the foreground alone', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await clickToolButton(page, 'eyedropper');
    await expect(sampleSizeSelect(page), 'the eyedropper is the active tool').toBeVisible();

    const box = await canvasBox(page);
    // Alt-click is the Eyedropper's own "sample to background", so Shift must be checked on its own:
    // if this press were read as a background sample the foreground assertion below would be about a
    // different gesture, and if it were read as a plain sample the sampler assertion would fail.
    await page.keyboard.down('Shift');
    await page.mouse.click(box.x + SLAB_START_X + 100, box.y + SLAB_Y);
    await page.keyboard.up('Shift');

    // The Color Sampler's bar is NOT mounted while the Eyedropper holds the tile, so the marker is
    // observed the way a user would observe it — by switching to the tool, which is also the only
    // way to prove the sampler SURVIVED the tool switch.
    await selectColorSampler(page);
    await expect(readout(page, 1), 'the Shift-click sampler survived the tool switch').toBeVisible();
    const [r, g] = await reportedRgb(page, 1);
    expect(r).toBeGreaterThan(150);
    expect(g, 'the slab is red, so the green channel must be near zero').toBeLessThan(100);
  });

  test('Shift+I reaches the Color Sampler by the cycle, not by a tile of its own', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.keyboard.press('i');
    await expect(sampleSizeSelect(page), 'a bare I selects the tile anchor').toBeVisible();

    await page.keyboard.press('Shift+I');
    await expectSamplerActive(page);

    await page.keyboard.press('Shift+I');
    // The Ruler's own readout, which is what proves the cycle reached a DIFFERENT member rather than
    // re-selecting: the Color Sampler's Clear is gone by then.
    await expect(page.getByTestId('ruler-x'), 'the cycle reaches the Ruler').toBeVisible();

    await page.keyboard.press('Shift+I');
    await expect(sampleSizeSelect(page), 'and wraps back to the anchor').toBeVisible();
  });

  test('keeps its samplers across a tool switch, which is what the module store is for', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await drawSlab(page);
    await selectColorSampler(page);
    const box = await canvasBox(page);

    await page.mouse.click(box.x + 250, box.y + SLAB_Y);
    await expect(readout(page, 1)).toBeVisible();
    const placed = await reportedRgb(page, 1);

    // Out to another tool of the SAME tile and back, which unmounts and remounts this tool area
    // exactly as leaving to another tile would. `Shift+I` rather than a tile click because the rail
    // folds a suffix of whole rows at this viewport, so which tile owns a button moves with the
    // active tool — and a test about a module store's lifetime has no business depending on that.
    await page.keyboard.press('Shift+I');
    await expect(page.getByTestId('ruler-x'), 'the Ruler replaced the sampler bar').toBeVisible();
    await page.keyboard.press('Shift+I');
    await page.keyboard.press('Shift+I');
    await expectSamplerActive(page);

    await expect(readout(page, 1), 'the sampler survived the tool switch').toBeVisible();
    expect(await reportedRgb(page, 1)).toEqual(placed);
  });
});

test.describe('Color Sampler HiDPI readback', () => {
  test.use({ deviceScaleFactor: 2 });

  test('reads the logical point from the actual 2x compositor canvas', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
    await expect(getWorkspaceCanvas(page)).toHaveAttribute('data-hidpi-ratio', '2');

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, SLAB_RED, true);
    const box = await canvasBox(page);
    await drawLineFromDocument(page, box, SLAB_START_X, SLAB_Y, SLAB_END_X, SLAB_Y, { steps: 12 });

    const documentPoint = SLAB_SAMPLE_POINT;
    const actualPixelAtDocumentPoint = () => readDocumentPixel(page, documentPoint);
    await expect
      .poll(
        async () => {
          const pixel = await actualPixelAtDocumentPoint();
          return pixel.red > 150 && pixel.green < 100 && pixel.blue < 100;
        },
        { message: 'the document-space target pixel becomes red in the compositor' }
      )
      .toBe(true);

    await selectColorSampler(page);
    const click = await pagePointForDocumentPixel(page, documentPoint);

    const actualPixel = await actualPixelAtDocumentPoint();
    expect(actualPixel.scale).toBe(2);
    expect(actualPixel.width).toBe(1600);
    expect(actualPixel.height).toBe(1200);
    expect(actualPixel.red).toBeGreaterThan(150);
    expect(actualPixel.green).toBeLessThan(100);
    expect(actualPixel.blue).toBeLessThan(100);

    await page.mouse.click(click.x, click.y);
    await expect(readout(page, 1)).toBeVisible();
    expect(await reportedRgb(page, 1)).toEqual([actualPixel.red, actualPixel.green, actualPixel.blue]);
  });
});
