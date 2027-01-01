import { expect, type Page, test } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  getWorkspaceCanvas,
  readWorkspaceDocumentSize,
  type DocumentSize,
} from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { committedAntsOutline, waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * How the Clone Stamp and the Paint Bucket treat an active selection.
 *
 * FINDINGS, recorded before the tests so the contract they pin is not a guess:
 *
 * - Both tools are registered and wired (`src/tools/toolsMap.ts`: `clone-stamp`, `paint-bucket`).
 * - Both tool areas snapshot the active selection into the committed args
 *   (`CloneStampToolArea` -> `CloneStampToolArgs.selection`, `FillToolArea` ->
 *   `FillToolArgs.selection`) and both processors multiply that selection's alpha mask into
 *   their per-pixel coverage (`cloneDab` in `src/tools/cloneStamp.ts`; `fillLayer` in
 *   `src/tools/fill.ts`). So the contract under test is "the edit is clipped to the selection",
 *   and nothing here is a documented deviation or a `test.fixme`.
 * - Neither tool refuses a gesture that starts outside the selection, so a stroke or click
 *   may begin anywhere and only the selected pixels may change.
 *
 * WHY THESE TESTS CANNOT PASS VACUOUSLY. A clipped-edit assertion is true of a tool that does
 * nothing at all. Every selection test therefore asserts three independent facts about the same
 * edit: (1) the pixels deep INSIDE the selection took the expected colour, (2) not one pixel
 * outside the selection (beyond a small edge margin) differs from the pre-edit capture, and (3)
 * the changed region reaches the selection's own bounds. A positive control repeats the same
 * gesture with no selection and requires the pixels that the selection protected to change,
 * which proves those pixels were reachable by the gesture.
 *
 * HOW PIXELS ARE READ. The workspace canvas backing store is read with `getImageData` (no
 * screenshot, so no resampling and no marching ants), compared byte for byte against a capture
 * taken in the page before the edit. Document coordinates map to backing pixels through the
 * backing store's own size, so the comparison does not depend on the viewport fit.
 *
 * GEOMETRY (document pixels). The Draw tool at Size 100 from (150, 300) to (450, 300) makes a
 * solid #cc0000 slab covering about x 100..500, y 250..350 on its own layer, and that layer is
 * the active one afterwards. The layer is padded by one line width on every side, so it also
 * holds a transparent margin down to y 400. The Clone Stamp copies slab pixels into that margin.
 */

type Rect = { left: number; top: number; right: number; bottom: number };
type Rgb = { red: number; green: number; blue: number };

const SLAB_COLOR = '#cc0000';
const SLAB_RGB: Rgb = { red: 204, green: 0, blue: 0 };
const SLAB_SIZE = 100;
const SLAB_FROM = { x: 150, y: 300 };
const SLAB_TO = { x: 450, y: 300 };

const FILL_COLOR = '#00a000';
const FILL_RGB: Rgb = { red: 0, green: 160, blue: 0 };

/** Document pixels of slack at a hard selection edge: the pointer lands between document pixels. */
const EDGE_MARGIN = 3;
/** Per-channel tolerance when asking whether a pixel carries an opaque colour. */
const COLOR_TOLERANCE = 2;

/**
 * Clone Stamp geometry. The source is Alt-clicked in the slab at (200, 300); the stroke runs along
 * y 375 from x 200 to x 400, so the first dab sits straight below the source and the stroke copies
 * the slab 75 pixels downwards into the transparent margin of the same layer. A 30 pixel tip
 * covers y 360..390 and the layer's margin ends at y 400.
 */
const CLONE_SIZE = '30';
const CLONE_SOURCE = { x: 200, y: 300 };
const CLONE_FROM = { x: 200, y: 375 };
const CLONE_TO = { x: 400, y: 375 };
/** Hard-edged: x 250..350 by y 340..380, crossing the stroke's path and clipping its lower half. */
const CLONE_SELECTION: Rect = { left: 250, top: 340, right: 350, bottom: 380 };
/** The part of the stroke's footprint that the selection leaves: the tip covers y 360..390. */
const CLONE_EXPECTED_CHANGE: Rect = { left: 250, top: 360, right: 350, bottom: 380 };
/** Stroke footprint the selection protects, left and right of the selection and clear of its edges. */
const CLONE_PROTECTED_LEFT: Rect = { left: 205, top: 366, right: 240, bottom: 384 };
const CLONE_PROTECTED_RIGHT: Rect = { left: 360, top: 366, right: 395, bottom: 384 };

/**
 * Paint Bucket geometry. The click lands in the middle of the slab; the selection is a hard
 * rectangle wholly inside the slab, so the connected region spans selected and unselected pixels.
 */
const BUCKET_CLICK = { x: 300, y: 300 };
const BUCKET_SELECTION: Rect = { left: 250, top: 270, right: 350, bottom: 330 };
/** Slab pixels the selection protects, well inside the slab and clear of its round caps. */
const BUCKET_PROTECTED_LEFT: Rect = { left: 120, top: 280, right: 230, bottom: 320 };
const BUCKET_PROTECTED_RIGHT: Rect = { left: 370, top: 280, right: 480, bottom: 320 };

const HISTORY_ROW_TITLE = 'Click to go back to this state';

async function snapshotCanvas(page: Page, key: string): Promise<void> {
  await getWorkspaceCanvas(page).evaluate((element, snapshotKey) => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error('The workspace surface is not a canvas');
    const context = element.getContext('2d');
    if (!context) throw new Error('The workspace canvas has no 2D context');
    const store = window as unknown as { __selectionCloneFill?: Record<string, ImageData> };
    store.__selectionCloneFill ??= {};
    store.__selectionCloneFill[snapshotKey] = context.getImageData(0, 0, element.width, element.height);
  }, key);
}

/** Number of backing pixels (not bytes) that differ from the named capture, anywhere on the canvas. */
async function differingPixels(page: Page, key: string): Promise<number> {
  return getWorkspaceCanvas(page).evaluate((element, snapshotKey) => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error('The workspace surface is not a canvas');
    const context = element.getContext('2d');
    if (!context) throw new Error('The workspace canvas has no 2D context');
    const store = window as unknown as { __selectionCloneFill?: Record<string, ImageData> };
    const reference = store.__selectionCloneFill?.[snapshotKey];
    if (!reference) throw new Error(`No canvas capture named ${snapshotKey}`);
    const current = context.getImageData(0, 0, element.width, element.height);
    if (current.width !== reference.width || current.height !== reference.height) return Number.POSITIVE_INFINITY;
    let differing = 0;
    for (let index = 0; index < current.data.length; index += 4) {
      if (
        current.data[index] !== reference.data[index] ||
        current.data[index + 1] !== reference.data[index + 1] ||
        current.data[index + 2] !== reference.data[index + 2] ||
        current.data[index + 3] !== reference.data[index + 3]
      ) {
        differing += 1;
      }
    }
    return differing;
  }, key);
}

type ChangeReport = {
  /** Pixels that differ from the capture and lie OUTSIDE the zone. */
  changedOutside: number;
  /** Pixels that differ from the capture and lie inside the zone. */
  changedInside: number;
  /** Bounds of every changed pixel in document pixels, or null when nothing changed. */
  changedBounds: Rect | null;
  /** Pixels of the core region, how many of them differ from the capture, and how many carry `color`. */
  coreTotal: number;
  coreChanged: number;
  coreMatching: number;
};

/**
 * Compares the live canvas with a capture. The `zone` is the area the edit is allowed to touch
 * (already widened by the caller's edge margin); the `core` is the area that must carry `color`.
 */
async function reportChanges(
  page: Page,
  key: string,
  documentSize: DocumentSize,
  zone: Rect,
  core: Rect,
  color: Rgb
): Promise<ChangeReport> {
  return getWorkspaceCanvas(page).evaluate(
    (element, args) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error('The workspace surface is not a canvas');
      const context = element.getContext('2d');
      if (!context) throw new Error('The workspace canvas has no 2D context');
      const store = window as unknown as { __selectionCloneFill?: Record<string, ImageData> };
      const reference = store.__selectionCloneFill?.[args.key];
      if (!reference) throw new Error(`No canvas capture named ${args.key}`);
      const current = context.getImageData(0, 0, element.width, element.height);
      if (current.width !== reference.width || current.height !== reference.height) {
        throw new Error('The workspace backing store changed size during the edit');
      }
      const scaleX = element.width / args.documentSize.width;
      const scaleY = element.height / args.documentSize.height;
      const inside = (x: number, y: number, rect: Rect): boolean =>
        x >= Math.floor(rect.left * scaleX) &&
        x < Math.ceil(rect.right * scaleX) &&
        y >= Math.floor(rect.top * scaleY) &&
        y < Math.ceil(rect.bottom * scaleY);

      let changedOutside = 0;
      let changedInside = 0;
      let coreTotal = 0;
      let coreChanged = 0;
      let coreMatching = 0;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let y = 0; y < current.height; y += 1) {
        for (let x = 0; x < current.width; x += 1) {
          const index = (y * current.width + x) * 4;
          const changed =
            current.data[index] !== reference.data[index] ||
            current.data[index + 1] !== reference.data[index + 1] ||
            current.data[index + 2] !== reference.data[index + 2] ||
            current.data[index + 3] !== reference.data[index + 3];
          if (changed) {
            if (inside(x, y, args.zone)) changedInside += 1;
            else changedOutside += 1;
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
          }
          if (inside(x, y, args.core)) {
            coreTotal += 1;
            if (changed) coreChanged += 1;
            if (
              current.data[index + 3] === 255 &&
              Math.abs(current.data[index] - args.color.red) <= args.tolerance &&
              Math.abs(current.data[index + 1] - args.color.green) <= args.tolerance &&
              Math.abs(current.data[index + 2] - args.color.blue) <= args.tolerance
            ) {
              coreMatching += 1;
            }
          }
        }
      }
      return {
        changedOutside,
        changedInside,
        changedBounds:
          changedInside + changedOutside === 0
            ? null
            : { left: minX / scaleX, top: minY / scaleY, right: (maxX + 1) / scaleX, bottom: (maxY + 1) / scaleY },
        coreTotal,
        coreChanged,
        coreMatching,
      };
    },
    { key, documentSize, zone, core, color, tolerance: COLOR_TOLERANCE }
  );
}

/** How many backing pixels in the document region are opaque and within tolerance of `color`. */
async function matchingPixels(
  page: Page,
  documentSize: DocumentSize,
  region: Rect,
  color: Rgb
): Promise<{ total: number; matching: number }> {
  return getWorkspaceCanvas(page).evaluate(
    (element, args) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error('The workspace surface is not a canvas');
      const context = element.getContext('2d');
      if (!context) throw new Error('The workspace canvas has no 2D context');
      const scaleX = element.width / args.documentSize.width;
      const scaleY = element.height / args.documentSize.height;
      const left = Math.floor(args.region.left * scaleX);
      const top = Math.floor(args.region.top * scaleY);
      const width = Math.ceil(args.region.right * scaleX) - left;
      const height = Math.ceil(args.region.bottom * scaleY) - top;
      const { data } = context.getImageData(left, top, width, height);
      let matching = 0;
      for (let index = 0; index < data.length; index += 4) {
        if (
          data[index + 3] === 255 &&
          Math.abs(data[index] - args.color.red) <= args.tolerance &&
          Math.abs(data[index + 1] - args.color.green) <= args.tolerance &&
          Math.abs(data[index + 2] - args.color.blue) <= args.tolerance
        ) {
          matching += 1;
        }
      }
      return { total: width * height, matching };
    },
    { documentSize, region, color, tolerance: COLOR_TOLERANCE }
  );
}

const expand = (rect: Rect, margin: number): Rect => ({
  left: rect.left - margin,
  top: rect.top - margin,
  right: rect.right + margin,
  bottom: rect.bottom + margin,
});

/** The rect with every edge pulled in, so the region cannot include a hard edge's boundary pixel. */
const shrink = (rect: Rect, margin: number): Rect => expand(rect, -margin);

async function documentPointToClient(page: Page, documentSize: DocumentSize, point: { x: number; y: number }) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no visible bounds');
  const offset = documentToCanvasOffset(box, point.x, point.y, documentSize);
  return { x: box.x + offset.x, y: box.y + offset.y };
}

type Interruption = (page: Page, at: { x: number; y: number }) => Promise<void>;

/**
 * Two boundary events that do not end a held stroke (PEWORK-2060): the owning pointer's with no button change, and
 * another pointer's. Dispatched on whatever takes the pointer at `at`, which is the tool area.
 */
const refusedLeaves: Interruption = (page, at) =>
  page.evaluate(({ x, y }) => {
    const area = document.elementFromPoint(x, y)!;
    // Anything else at this point would swallow the events, and the test would prove nothing.
    if (!area.classList.contains('cursor-crosshair')) throw new Error(`Not the tool area: ${area.outerHTML}`);
    for (const event of [
      { pointerId: 1, button: -1 },
      { pointerId: 99, button: 0 },
    ]) {
      area.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body, ...event }));
    }
  }, at);

async function dragDocument(
  page: Page,
  documentSize: DocumentSize,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps: number,
  midway?: Interruption
): Promise<void> {
  const start = await documentPointToClient(page, documentSize, from);
  const end = await documentPointToClient(page, documentSize, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  if (midway) {
    const middle = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    await page.mouse.move(middle.x, middle.y, { steps });
    await midway(page, middle);
  }
  await page.mouse.move(end.x, end.y, { steps });
  await page.mouse.up();
}

/** Opens the app, waits for the seeded document, draws the red slab, and returns the document size. */
async function openWithSlab(page: Page): Promise<DocumentSize> {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  const documentSize = await readWorkspaceDocumentSize(page, 'selection-clone-fill');

  await clickToolButton(page, 'draw');
  await expectToolSelected(page, 'draw');
  await setForegroundColor(page, SLAB_COLOR, true);
  const size = page.getByRole('slider', { name: /^Size/ });
  await size.fill(String(SLAB_SIZE));
  await expect(size).toHaveValue(String(SLAB_SIZE));
  // The seeded Opacity would blend the slab with the white base and make it non-uniform.
  const opacity = page.getByRole('slider', { name: /^Opacity/ });
  await opacity.fill('1');
  await expect(opacity).toHaveValue('1');
  await dragDocument(page, documentSize, SLAB_FROM, SLAB_TO, 8);

  // Pixels, not the history row, prove the slab exists: the centre must be the slab colour.
  await expect
    .poll(
      async () => {
        const stats = await matchingPixels(
          page,
          documentSize,
          { left: 290, top: 290, right: 310, bottom: 310 },
          SLAB_RGB
        );
        return stats.total > 0 && stats.matching === stats.total;
      },
      { message: 'the red slab to be composited on the workspace canvas' }
    )
    .toBe(true);
  return documentSize;
}

async function makeRectangularSelection(page: Page, documentSize: DocumentSize, rect: Rect): Promise<void> {
  await clickToolButton(page, 'rectangular-selection');
  await expectToolSelected(page, 'rectangular-selection');
  await dragDocument(page, documentSize, { x: rect.left, y: rect.top }, { x: rect.right, y: rect.bottom }, 12);
  await waitForCommittedAnts(page, 'the hard-edged selection that constrains the edit');
}

async function cloneAcrossSelectionEdge(page: Page, documentSize: DocumentSize, midway?: Interruption): Promise<void> {
  await clickToolButton(page, 'clone-stamp');
  await expectToolSelected(page, 'clone-stamp');
  const size = page.getByRole('slider', { name: /^Size/ });
  await size.fill(CLONE_SIZE);
  await expect(size).toHaveValue(CLONE_SIZE);
  const hardness = page.getByRole('slider', { name: /^Hardness/ });
  await hardness.fill('100');
  await expect(hardness).toHaveValue('100');
  const opacity = page.getByRole('slider', { name: /^Opacity/ });
  await opacity.fill('100');
  await expect(opacity).toHaveValue('100');

  // Alt-click sets the sampling source; the real key is held so both the modifier on the pointer
  // event and the tracked keypress agree.
  const source = await documentPointToClient(page, documentSize, CLONE_SOURCE);
  await page.keyboard.down('Alt');
  await page.mouse.click(source.x, source.y);
  await page.keyboard.up('Alt');

  await dragDocument(page, documentSize, CLONE_FROM, CLONE_TO, 16, midway);
}

async function fillAtPoint(page: Page, documentSize: DocumentSize, maxDistance = '0'): Promise<void> {
  await clickToolButton(page, 'paint-bucket');
  await expectToolSelected(page, 'paint-bucket');
  await setForegroundColor(page, FILL_COLOR, true);
  const tolerance = page.getByRole('slider', { name: /^Tolerance/ });
  await tolerance.fill(maxDistance);
  await expect(tolerance).toHaveValue(maxDistance);
  const click = await documentPointToClient(page, documentSize, BUCKET_CLICK);
  await page.mouse.click(click.x, click.y);
}

/** A Magic Wand selection is stored as a packed mask, the other form a tool clips against (PEWORK-2078, PEWORK-2079). */
async function makeWandSelection(page: Page, documentSize: DocumentSize, point: { x: number; y: number }) {
  await clickToolButton(page, 'magic-wand');
  await expectToolSelected(page, 'magic-wand');
  const at = await documentPointToClient(page, documentSize, point);
  await page.mouse.click(at.x, at.y);
  await waitForCommittedAnts(page, 'the Magic Wand selection');
}

const historyRows = (page: Page, tool: string) =>
  page.getByTitle(HISTORY_ROW_TITLE).filter({ hasText: new RegExp(`^${tool}`) });

async function expectSelectionStillActive(page: Page, description: string): Promise<void> {
  await expect.poll(async () => (await committedAntsOutline(page)) !== null, { message: description }).toBe(true);
}

test.describe('Clone Stamp and Paint Bucket with an active selection', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  for (const { tool, select, apply, zone, core, color } of [
    {
      tool: 'clone-stamp',
      select: { x: 300, y: 385 },
      apply: (page: Page, documentSize: DocumentSize) => cloneAcrossSelectionEdge(page, documentSize),
      zone: { left: 180, top: 355, right: 420, bottom: 395 },
      core: { left: 250, top: 365, right: 350, bottom: 385 },
      color: SLAB_RGB,
    },
    {
      tool: 'paint-bucket',
      select: BUCKET_CLICK,
      // At the top tolerance the bucket alone would fill the whole layer, so only the selection keeps it to the slab.
      apply: (page: Page, documentSize: DocumentSize) => fillAtPoint(page, documentSize, '255'),
      zone: { left: 100, top: 250, right: 500, bottom: 350 },
      core: shrink(BUCKET_SELECTION, EDGE_MARGIN),
      color: FILL_RGB,
    },
  ]) {
    test(`${tool} through a Magic Wand selection changes only its area, and undoes and redoes exactly`, async ({
      page,
    }) => {
      const documentSize = await openWithSlab(page);
      await makeWandSelection(page, documentSize, select);
      await snapshotCanvas(page, 'before');

      await apply(page, documentSize);
      await expect(historyRows(page, tool)).toHaveCount(1);
      const within = expand(zone, EDGE_MARGIN);
      await expect
        .poll(async () => (await reportChanges(page, 'before', documentSize, within, core, color)).coreMatching)
        .toBe((await reportChanges(page, 'before', documentSize, within, core, color)).coreTotal);
      const report = await reportChanges(page, 'before', documentSize, within, core, color);
      expect(report.coreTotal).toBeGreaterThan(0);
      expect(report.changedOutside, `changed bounds=${JSON.stringify(report.changedBounds)}`).toBe(0);
      await snapshotCanvas(page, 'after');

      await page.getByTestId('undo-button').click();
      await expect.poll(() => differingPixels(page, 'before')).toBe(0);
      await page.getByTestId('redo-button').click();
      await expect.poll(() => differingPixels(page, 'after')).toBe(0);
    });
  }

  test('Clone Stamp without a selection copies the source across the whole stroke (positive control)', async ({
    page,
  }) => {
    const documentSize = await openWithSlab(page);
    await snapshotCanvas(page, 'before');

    await cloneAcrossSelectionEdge(page, documentSize);
    await expect(historyRows(page, 'clone-stamp'), 'one titled history entry for the stroke').toHaveCount(1);

    for (const [name, region] of [
      ['left of where the selection will be', CLONE_PROTECTED_LEFT],
      ['inside where the selection will be', shrink(CLONE_EXPECTED_CHANGE, EDGE_MARGIN)],
      ['right of where the selection will be', CLONE_PROTECTED_RIGHT],
    ] as const) {
      await expect
        .poll(
          async () => {
            const stats = await matchingPixels(page, documentSize, region, SLAB_RGB);
            return stats.total > 0 && stats.matching === stats.total;
          },
          { message: `the unselected clone stroke to copy slab pixels ${name}` }
        )
        .toBe(true);
    }
  });

  for (const [title, midway] of [
    ['', undefined],
    [' after leave events the stroke refuses', refusedLeaves],
  ] as const) {
    test(`Clone Stamp changes only selected pixels${title}, leaves the rest byte-identical, and undoes and redoes exactly`, async ({
      page,
    }) => {
      const documentSize = await openWithSlab(page);
      await makeRectangularSelection(page, documentSize, CLONE_SELECTION);
      await snapshotCanvas(page, 'before');
      await expect(historyRows(page, 'clone-stamp')).toHaveCount(0);

      await cloneAcrossSelectionEdge(page, documentSize, midway);
      await expectSelectionStillActive(page, 'the selection to survive the Alt-click and the stroke');
      await expect(historyRows(page, 'clone-stamp'), 'one titled history entry for the stroke').toHaveCount(1);

      const zone = expand(CLONE_SELECTION, EDGE_MARGIN);
      const core = shrink(CLONE_EXPECTED_CHANGE, EDGE_MARGIN);
      // The stroke's pixels reach the canvas on commit; wait for the inside to change, then measure.
      await expect
        .poll(async () => (await reportChanges(page, 'before', documentSize, zone, core, SLAB_RGB)).changedInside, {
          message: 'the clone stroke to change pixels inside the selection',
        })
        .toBeGreaterThan(0);
      const report = await reportChanges(page, 'before', documentSize, zone, core, SLAB_RGB);

      expect(report.coreTotal, 'the checked core region exists').toBeGreaterThan(0);
      expect(report.coreMatching, 'every pixel deep inside the selection carries the copied slab colour').toBe(
        report.coreTotal
      );
      expect(
        report.changedOutside,
        `no pixel outside the selection may differ from the pre-stroke canvas; changed bounds=${JSON.stringify(report.changedBounds)}`
      ).toBe(0);
      const bounds = report.changedBounds;
      if (!bounds) throw new Error('The clone stroke changed no pixels');
      // The change reaches the selection's left and right edges (the stroke crosses both) and stops at
      // the stroke's own top edge and the selection's bottom edge.
      expect(bounds.left, 'the change reaches the selection left edge').toBeLessThanOrEqual(
        CLONE_EXPECTED_CHANGE.left + EDGE_MARGIN
      );
      expect(bounds.right, 'the change reaches the selection right edge').toBeGreaterThanOrEqual(
        CLONE_EXPECTED_CHANGE.right - EDGE_MARGIN
      );
      expect(bounds.top, 'the change starts at the stroke top, inside the selection').toBeGreaterThanOrEqual(
        CLONE_EXPECTED_CHANGE.top - EDGE_MARGIN
      );
      expect(bounds.bottom, 'the stroke is clipped at the selection bottom edge').toBeLessThanOrEqual(
        CLONE_EXPECTED_CHANGE.bottom + EDGE_MARGIN
      );

      // The pixels the unselected control changed, and the selection must have protected.
      for (const [name, region] of [
        ['left', CLONE_PROTECTED_LEFT],
        ['right', CLONE_PROTECTED_RIGHT],
      ] as const) {
        const protectedReport = await reportChanges(page, 'before', documentSize, zone, region, SLAB_RGB);
        expect(protectedReport.coreTotal, `the ${name} protected region exists`).toBeGreaterThan(0);
        expect(protectedReport.coreMatching, `the ${name} protected stroke footprint is not slab coloured`).toBe(0);
        expect(protectedReport.coreChanged, `the ${name} protected stroke footprint is byte-identical`).toBe(0);
      }

      await snapshotCanvas(page, 'after');

      await page.getByTestId('undo-button').click();
      await expect
        .poll(() => differingPixels(page, 'before'), { message: 'Undo to restore every canvas pixel exactly' })
        .toBe(0);
      // The undone entry stays listed as a redo target; it is just no longer the current state.
      await expect(historyRows(page, 'clone-stamp')).toHaveCount(1);
      await expect(historyRows(page, 'clone-stamp').getByTitle('Current state')).toHaveCount(0);
      await expectSelectionStillActive(page, 'Undo of the stroke to leave the selection active');

      await page.getByTestId('redo-button').click();
      await expect
        .poll(() => differingPixels(page, 'after'), { message: 'Redo to reproduce the stroke exactly' })
        .toBe(0);
      await expect(historyRows(page, 'clone-stamp')).toHaveCount(1);
      await expect(historyRows(page, 'clone-stamp').getByTitle('Current state')).toHaveCount(1);
      await expectSelectionStillActive(page, 'Redo of the stroke to keep the selection active');
    });
  }

  test('Paint Bucket without a selection fills the whole connected region (positive control)', async ({ page }) => {
    const documentSize = await openWithSlab(page);
    await snapshotCanvas(page, 'before');

    await fillAtPoint(page, documentSize);
    await expect(historyRows(page, 'paint-bucket'), 'one titled history entry for the fill').toHaveCount(1);

    for (const [name, region] of [
      ['left of where the selection will be', BUCKET_PROTECTED_LEFT],
      ['inside where the selection will be', shrink(BUCKET_SELECTION, EDGE_MARGIN)],
      ['right of where the selection will be', BUCKET_PROTECTED_RIGHT],
    ] as const) {
      await expect
        .poll(
          async () => {
            const stats = await matchingPixels(page, documentSize, region, FILL_RGB);
            return stats.total > 0 && stats.matching === stats.total;
          },
          { message: `the unselected fill to recolour the slab ${name}` }
        )
        .toBe(true);
    }
  });

  test('Paint Bucket fills only selected pixels, leaves the rest byte-identical, and undoes and redoes exactly', async ({
    page,
  }) => {
    const documentSize = await openWithSlab(page);
    await makeRectangularSelection(page, documentSize, BUCKET_SELECTION);
    await snapshotCanvas(page, 'before');
    await expect(historyRows(page, 'paint-bucket')).toHaveCount(0);

    await fillAtPoint(page, documentSize);
    await expectSelectionStillActive(page, 'the selection to survive the fill');
    await expect(historyRows(page, 'paint-bucket'), 'one titled history entry for the fill').toHaveCount(1);

    const zone = expand(BUCKET_SELECTION, EDGE_MARGIN);
    const core = shrink(BUCKET_SELECTION, EDGE_MARGIN);
    await expect
      .poll(async () => (await reportChanges(page, 'before', documentSize, zone, core, FILL_RGB)).changedInside, {
        message: 'the fill to change pixels inside the selection',
      })
      .toBeGreaterThan(0);
    const report = await reportChanges(page, 'before', documentSize, zone, core, FILL_RGB);

    expect(report.coreTotal, 'the checked core region exists').toBeGreaterThan(0);
    expect(report.coreMatching, 'every pixel deep inside the selection carries the fill colour').toBe(report.coreTotal);
    expect(
      report.changedOutside,
      `no pixel outside the selection may differ from the pre-fill canvas; changed bounds=${JSON.stringify(report.changedBounds)}`
    ).toBe(0);
    const bounds = report.changedBounds;
    if (!bounds) throw new Error('The fill changed no pixels');
    // The whole selected rectangle was filled, to its edges and not beyond them.
    expect(bounds.left).toBeGreaterThanOrEqual(BUCKET_SELECTION.left - EDGE_MARGIN);
    expect(bounds.left).toBeLessThanOrEqual(BUCKET_SELECTION.left + EDGE_MARGIN);
    expect(bounds.right).toBeGreaterThanOrEqual(BUCKET_SELECTION.right - EDGE_MARGIN);
    expect(bounds.right).toBeLessThanOrEqual(BUCKET_SELECTION.right + EDGE_MARGIN);
    expect(bounds.top).toBeGreaterThanOrEqual(BUCKET_SELECTION.top - EDGE_MARGIN);
    expect(bounds.top).toBeLessThanOrEqual(BUCKET_SELECTION.top + EDGE_MARGIN);
    expect(bounds.bottom).toBeGreaterThanOrEqual(BUCKET_SELECTION.bottom - EDGE_MARGIN);
    expect(bounds.bottom).toBeLessThanOrEqual(BUCKET_SELECTION.bottom + EDGE_MARGIN);

    // The slab pixels the unselected control recoloured, which the selection must have protected.
    for (const [name, region] of [
      ['left', BUCKET_PROTECTED_LEFT],
      ['right', BUCKET_PROTECTED_RIGHT],
    ] as const) {
      const protectedReport = await reportChanges(page, 'before', documentSize, zone, region, SLAB_RGB);
      expect(protectedReport.coreTotal, `the ${name} protected region exists`).toBeGreaterThan(0);
      expect(protectedReport.coreMatching, `the ${name} protected slab pixels are still the slab colour`).toBe(
        protectedReport.coreTotal
      );
      expect(protectedReport.coreChanged, `the ${name} protected slab pixels are byte-identical`).toBe(0);
    }

    await snapshotCanvas(page, 'after');

    await page.getByTestId('undo-button').click();
    await expect
      .poll(() => differingPixels(page, 'before'), { message: 'Undo to restore every canvas pixel exactly' })
      .toBe(0);
    // The undone entry stays listed as a redo target; it is just no longer the current state.
    await expect(historyRows(page, 'paint-bucket')).toHaveCount(1);
    await expect(historyRows(page, 'paint-bucket').getByTitle('Current state')).toHaveCount(0);
    await expectSelectionStillActive(page, 'Undo of the fill to leave the selection active');

    await page.getByTestId('redo-button').click();
    await expect.poll(() => differingPixels(page, 'after'), { message: 'Redo to reproduce the fill exactly' }).toBe(0);
    await expect(historyRows(page, 'paint-bucket')).toHaveCount(1);
    await expect(historyRows(page, 'paint-bucket').getByTitle('Current state')).toHaveCount(1);
    await expectSelectionStillActive(page, 'Redo of the fill to keep the selection active');
  });
});
