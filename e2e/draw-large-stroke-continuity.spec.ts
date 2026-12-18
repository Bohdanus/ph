import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * PEWORK-1068: holes were reported inside a solid Draw stroke at large brush sizes. NOT REPRODUCED on
 * GPU-rasterised Chromium (Apple GPU, DPR 2, the Claude Browser pane). Interior antialiasing seams DO
 * reproduce in the app on SOFTWARE raster (headless Chromium) for self-overlapping or jittered paths: a
 * random scribble, a random walk, sub-pixel near-duplicate jitter (a tight zigzag only on a raw canvas,
 * at Size 300; it is clean in the app), at Size 10 to 300, 1x and 2x, with grey up to 74/255 inside a
 * black-on-white stroke, and not at Size 500 on an 800x600 document. That is a separate defect of the
 * engine's antialiasing of self-overlapping outlines (a plain `lineTo` polyline shows it too), it is NOT
 * fixed here, there is no production change, and those paths are deliberately NOT in this suite, because
 * CI rasterises in software and they would fail there. The card is not resolved by this file.
 *
 * UNKNOWN: the reporter's browser, raster backend, brush mode, Size, zoom and DPR. UNCONFIRMED: whether
 * these software-raster seams are the reported holes (the report says large brush only; the seams
 * appear at Size 10 to 300 and not at 500 here). The committed paths are NOISE-FREE synthetic input: with
 * +-0.4 px of hand-like jitter per sample, software raster shows near-edge deviations 2.0 to 2.2 px inside
 * the outline at Size 500 on the same paths (diagonal slow 1x: 3 px, worst 10, preview alpha 245; curve
 * slow 1x/2x: 2 px, worst 13; one 2x preview pixel alpha 188; Size 10 clean). This suite certifies only
 * deterministic synthetic input; it is not evidence about real hand input.
 *
 * What this spec pins, on paths that pass on both rasters: solid Pen strokes with real mouse input at the
 * common Size (10) and at the largest the Size slider offers (500), straight, diagonal and curved,
 * slow/dense and fast/sparse, and one along the document's top edge, at a 1x and a 2x backing store.
 * For every stroke it reads the real raster:
 *
 * - the settled live preview on the tool overlay, before the release;
 * - the committed workspace after the release;
 * - the workspace after Undo (the interior is clear again) and after Redo (byte-identical to the commit).
 *
 * The measure rebuilds the app's own path in the page: the samples the pointer delivered from
 * `pointerdown` on (a hover `pointermove` before the press is not a stroke sample, and an extra leading
 * point would shift the even/odd pairing), mapped through the app's published contain fit, smoothed into
 * the same Bezier pairs as `bezierSmoothedLine`. It rasterises the expected interior as discs of radius
 * `lineWidth / 2 - 2` document pixels along that path, in backing-store pixels, and requires EVERY pixel
 * fully inside them to be opaque black (the stroke is opaque black on a white document). So a seam
 * running along the stroke is measured, not only sample lines across it.
 *
 * Controls: the same measure finds the intentional gaps of a Dashed Pen at Size 10, and the falloff of
 * Spray, so a measure that could never fail does not pass for evidence.
 *
 * Runs: under real Playwright with Playwright's chromium-headless-shell 158 (software raster) at 1x and
 * 2x, not under the pinned Chrome for Testing build, which is unverified for this spec; and the page-side
 * bodies replayed in the Claude Browser pane at DPR 2 on the Apple GPU with synthetic pointer events
 * (docs/GPU-VERIFICATION.md).
 */

type Point = { x: number; y: number };
/**
 * `checked`: backing-store pixels fully inside the expected interior; `uncovered`: those that are not
 * opaque black; `inked`: those darker than the white document.
 */
type InteriorResult = { checked: number; uncovered: number; inked: number; worst: number; examples: number[][] };

const BLACK = '#000000';
const COMMON_SIZE = 10;
const MAX_SIZE = 500;
/** The interior is the stroke's half width minus this many document pixels of antialiasing margin. */
const EDGE_MARGIN = 2;

const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');

const line = (count: number, from: Point, to: Point): Point[] =>
  Array.from({ length: count }, (_, i) => ({
    x: from.x + ((to.x - from.x) * i) / (count - 1),
    y: from.y + ((to.y - from.y) * i) / (count - 1),
  }));
const sine = (count: number): Point[] =>
  Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return { x: 100 + 600 * t, y: 300 + 150 * Math.sin(t * Math.PI * 3) };
  });

/** Paths on the seeded 800x600 document, in document pixels. None of them overlaps itself. */
const PATHS: { name: string; points: Point[] }[] = [
  { name: 'straight slow', points: line(160, { x: 80, y: 300 }, { x: 720, y: 300 }) },
  { name: 'straight fast', points: line(5, { x: 80, y: 300 }, { x: 720, y: 300 }) },
  { name: 'diagonal slow', points: line(160, { x: 80, y: 80 }, { x: 720, y: 520 }) },
  { name: 'diagonal fast', points: line(5, { x: 80, y: 80 }, { x: 720, y: 520 }) },
  { name: 'curve slow', points: sine(200) },
  { name: 'curve fast', points: sine(12) },
  { name: 'top edge', points: line(120, { x: 10, y: 12 }, { x: 790, y: 30 }) },
];

/**
 * Starts recording the stroke samples the draw surface receives, in document pixels: the press and every
 * move with a button held. The release is not recorded: the app appends it only when it moved, and
 * `page.mouse.up()` does not move.
 */
async function startRecording(page: Page) {
  await page.evaluate(() => {
    const target = window as unknown as { __strokeSamples?: Point[]; __strokeRecorder?: (e: PointerEvent) => void };
    const types = ['pointerdown', 'pointermove'];
    const previous = target.__strokeRecorder;
    if (previous) for (const type of types) window.removeEventListener(type, previous as EventListener, true);
    target.__strokeSamples = [];
    const container = document.querySelector<HTMLElement>('[data-testid="workspace-container"]')!;
    const read = (name: string) => Number(container.getAttribute(`data-fit-${name}`));
    const record = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      if (event.type === 'pointermove' && event.buttons === 0) return;
      // The app's own mapping, as `usePointerPosition` publishes it for tests (zoom 1, no pan).
      target.__strokeSamples!.push({
        x: (event.clientX - read('rect-x') - read('offset-x')) / read('scale'),
        y: (event.clientY - read('rect-y') - read('offset-y')) / read('scale'),
      });
    };
    target.__strokeRecorder = record;
    for (const type of types) window.addEventListener(type, record as EventListener, { capture: true, passive: true });
  });
}

async function recordedSamples(page: Page): Promise<Point[]> {
  return page.evaluate(() => (window as unknown as { __strokeSamples: Point[] }).__strokeSamples.slice());
}

/** Two more rendered frames: the overlay's coalesced repaint has run. No wall-clock margin. */
async function afterNextFrame(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );
}

/**
 * Checks every backing-store pixel inside the expected interior of the stroke through `samples`. The
 * overlay is the preview (opaque black ink on transparency); the workspace is the composite over the
 * white document (exactly black).
 */
async function measureInterior(
  page: Page,
  testId: 'tool-overlay-canvas' | 'workspace-canvas',
  samples: Point[],
  width: number,
  documentWidth: number
): Promise<InteriorResult> {
  return page.getByTestId(testId).evaluate(
    (canvas, input) => {
      if (!(canvas instanceof HTMLCanvasElement)) throw new Error('not a canvas');
      const { samples: pts, overlay } = input;
      const scale = canvas.width / input.documentWidth;
      const cubic = (p0: Point, c1: Point, c2: Point, p3: Point, t: number): Point => {
        const u = 1 - t;
        return {
          x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
          y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
        };
      };
      const step = (from: Point, to: Point) => Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y)));
      // The smoothing of `bezierSmoothedLine`: curves end on samples 2, 4, ... with the sample before as
      // the second control point and the curve's start as the first; a trailing sample is a line.
      const path: Point[] = [pts[0]];
      let current = pts[0];
      for (let j = 0; j + 2 < pts.length; j += 2) {
        const [c2, end] = [pts[j + 1], pts[j + 2]];
        const n = step(current, c2) + step(c2, end);
        for (let k = 1; k <= n; k++) path.push(cubic(current, current, c2, end, k / n));
        current = end;
      }
      for (let k = pts.length % 2 === 0 ? pts.length - 1 : pts.length; k < pts.length; k++) {
        const to = pts[k];
        const n = step(current, to);
        for (let q = 1; q <= n; q++)
          path.push({ x: current.x + ((to.x - current.x) * q) / n, y: current.y + ((to.y - current.y) * q) / n });
        current = to;
      }

      const expected = document.createElement('canvas');
      expected.width = canvas.width;
      expected.height = canvas.height;
      const expectedContext = expected.getContext('2d', { willReadFrequently: true })!;
      const radius = (input.width / 2 - input.margin) * scale;
      if (radius > 0) {
        for (const p of path) {
          expectedContext.beginPath();
          expectedContext.arc(p.x * scale, p.y * scale, radius, 0, Math.PI * 2);
          expectedContext.fill();
        }
      }
      const mask = expectedContext.getImageData(0, 0, expected.width, expected.height).data;
      const actual = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let checked = 0;
      let uncovered = 0;
      let inked = 0;
      let worst = 0;
      const examples: number[][] = [];
      for (let i = 3; i < mask.length; i += 4) {
        if (mask[i] !== 255) continue;
        checked++;
        const [r, g, b, a] = [actual[i - 3], actual[i - 2], actual[i - 1], actual[i]];
        if (overlay ? a > 0 : r < 250) inked++;
        const deviation = overlay ? Math.max(r, g, b, 255 - a) : Math.max(r, g, b);
        if (deviation !== 0) {
          uncovered++;
          worst = Math.max(worst, deviation);
          const pixel = (i - 3) / 4;
          if (examples.length < 4) examples.push([pixel % canvas.width, Math.floor(pixel / canvas.width), r, g, b, a]);
        }
      }
      return { checked, uncovered, inked, worst, examples };
    },
    { samples, width, documentWidth, margin: EDGE_MARGIN, overlay: testId === 'tool-overlay-canvas' }
  );
}

/** FNV-1a over the workspace backing store: commit and Redo must agree byte for byte. */
async function workspaceDigest(page: Page): Promise<string> {
  return getWorkspaceCanvas(page).evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('not a canvas');
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i], 0x01000193);
    return `${canvas.width}x${canvas.height}:${(hash >>> 0).toString(16)}`;
  });
}

async function setSize(page: Page, size: number) {
  const slider = page.locator('#size-slider');
  await slider.fill(String(size));
  await expect(slider).toHaveValue(String(size));
}

async function setPen(page: Page, penType: 'pen' | 'pen-dashed' | 'spray') {
  await page.locator('#pen-type').selectOption(penType);
  const opacity = page.locator('#alpha-slider');
  await opacity.fill('1');
  await expect(opacity).toHaveValue('1');
}

type StrokeReadings = { samples: Point[]; preview: InteriorResult; commit: InteriorResult; digest: string };

/** One real-mouse stroke through `points`, with the preview read before the release. */
async function strokeAndRead(
  page: Page,
  points: Point[],
  width: number,
  settle: 'solid' | 'textured' = 'solid'
): Promise<StrokeReadings> {
  const documentSize = await readWorkspaceDocumentSize(page, 'draw-large-stroke-continuity');
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no box');
  const client = (p: Point) => {
    const offset = documentToCanvasOffset(box, p.x, p.y, documentSize);
    return { x: box.x + offset.x, y: box.y + offset.y };
  };

  // After the previous stroke's Undo the History keeps one undone row, which this commit replaces: the
  // row count then stays, and the signal is the Redo button going disabled.
  const before = await historyRows(page).count();
  const hadRedoTail = await getRedoButton(page).isEnabled();
  await startRecording(page);
  const start = client(points[0]);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const point of points.slice(1)) {
    const next = client(point);
    await page.mouse.move(next.x, next.y);
  }
  await afterNextFrame(page);
  const samples = await recordedSamples(page);
  const preview = await measureInterior(page, 'tool-overlay-canvas', samples, width, documentSize.width);
  await page.mouse.up();
  await expect(getRedoButton(page), 'the commit leaves no Redo tail').toBeDisabled();
  await expect(historyRows(page), 'the stroke commits one history entry').toHaveCount(
    hadRedoTail ? before : before + 1
  );
  await afterNextFrame(page);
  // The workspace is read once the stroke has reached it. A solid stroke must settle on a fully covered
  // interior (a hole that persists fails here, with the last reading); a textured control on visible ink.
  let commit: InteriorResult = { checked: 0, uncovered: 0, inked: 0, worst: 0, examples: [] };
  await expect
    .poll(
      async () => {
        commit = await measureInterior(page, 'workspace-canvas', samples, width, documentSize.width);
        // The whole failure picture (count, worst value, example pixels) is compared, so CI prints it.
        return settle === 'solid'
          ? { uncovered: commit.uncovered, worst: commit.worst, examples: commit.examples }
          : { inked: commit.inked > 0 };
      },
      { message: 'the committed workspace raster settles' }
    )
    .toEqual(settle === 'solid' ? { uncovered: 0, worst: 0, examples: [] } : { inked: true });
  return { samples, preview, commit, digest: await workspaceDigest(page) };
}

/** Undo clears the interior, Redo restores the committed bytes exactly; leaves the document as it was. */
async function expectUndoRedoReplay(page: Page, readings: StrokeReadings, width: number) {
  const documentSize = await readWorkspaceDocumentSize(page, 'draw-large-stroke-continuity');
  const isClear = async () =>
    (await measureInterior(page, 'workspace-canvas', readings.samples, width, documentSize.width)).inked;
  await getUndoButton(page).click();
  await expect.poll(isClear, { message: 'Undo removes the stroke' }).toBe(0);
  await getRedoButton(page).click();
  await expect.poll(() => workspaceDigest(page), { message: 'Redo replays the committed bytes' }).toBe(readings.digest);
  // Undo again so the next stroke starts on the white document.
  await getUndoButton(page).click();
  await expect.poll(isClear, { message: 'the document is clear for the next stroke' }).toBe(0);
}

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`solid Draw Pen continuity at ${deviceScaleFactor}x`, () => {
    test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });
    test.use({ deviceScaleFactor });

    test.beforeEach(async ({ page }) => {
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, BLACK, true);
      await setPen(page, 'pen');
      await expect(page.locator('#size-slider')).toHaveAttribute('max', String(MAX_SIZE));
    });

    for (const size of [COMMON_SIZE, MAX_SIZE]) {
      test(`Size ${size}: preview, commit and Undo/Redo replay fill the interior on every path`, async ({ page }) => {
        await setSize(page, size);
        for (const path of PATHS) {
          const readings = await strokeAndRead(page, path.points, size);
          // Exact while Chrome dispatches each CDP move as its own event. If Chrome ever coalesces CDP moves,
          // this fails without a real hole and should then become toBeGreaterThanOrEqual(path.points.length).
          expect(readings.samples.length, `${path.name}: one sample per press and move`).toBe(path.points.length);
          expect(readings.preview.checked, `${path.name}: the interior is measured`).toBeGreaterThan(100);
          // Full objects, so a failure shows the count, the worst value and example pixels.
          expect(readings.preview, `${path.name} at Size ${size}: live preview has no hole`).toEqual({
            ...readings.preview,
            uncovered: 0,
            worst: 0,
            examples: [],
          });
          expect(readings.commit, `${path.name} at Size ${size}: committed raster has no hole`).toEqual({
            ...readings.commit,
            uncovered: 0,
            worst: 0,
            examples: [],
          });
          await expectUndoRedoReplay(page, readings, size);
        }
      });
    }

    test('controls: the measure finds Dashed gaps and Spray falloff', async ({ page }) => {
      const straight = PATHS[0].points;

      await setPen(page, 'pen-dashed');
      await setSize(page, COMMON_SIZE);
      const dashed = await strokeAndRead(page, straight, COMMON_SIZE, 'textured');
      // Dash 5 and gap 30 with square caps of half width 5 leave 20 of every 35 pixels bare.
      expect(dashed.commit.uncovered / dashed.commit.checked, 'Dashed Pen keeps its gaps').toBeGreaterThan(0.25);
      await expectUndoRedoReplay(page, dashed, COMMON_SIZE);

      await setPen(page, 'spray');
      await setSize(page, COMMON_SIZE);
      const spray = await strokeAndRead(page, straight, COMMON_SIZE, 'textured');
      // Spray's dab peaks at 0.4 of Opacity, so its ink is grey, never the opaque black of the Pen.
      expect(spray.commit.inked, 'Spray leaves ink in the interior').toBeGreaterThan(0);
      expect(spray.commit.uncovered, 'Spray keeps its soft falloff').toBeGreaterThan(0);
    });
  });
}
