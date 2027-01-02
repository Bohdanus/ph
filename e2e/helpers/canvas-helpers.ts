import { type Page, type Locator, type TestInfo } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  type ClipOptions,
  type CssBounds,
  type CssBox as BoundingBox,
  type ViewportClip,
  type ViewportClipOptions,
  type BoxClipOptions,
  imageBoundsToCss,
  viewportClip,
  boxClip,
  viewportRectToPageRect,
} from './screenshot-scale';

/**
 * The coordinate shapes are declared once, in `./screenshot-scale`, and re-exported here
 * under the names the specs have always imported. This module is the suite's public
 * helper surface, so a spec still writes `import type { BoundingBox } from
 * './helpers/canvas-helpers'`; what it must not do is own a private copy of the shape,
 * which is what the three-way duplication this replaces was.
 */
export type { ClipOptions, CssBounds, BoundingBox, ViewportClip, ViewportClipOptions, BoxClipOptions };
export { viewportClip, boxClip };

/**
 * THE COORDINATE SPACES, and the tag every export below carries.
 *
 * This module speaks four of them and the vocabularies collide on the word "canvas": the
 * `<canvas>` element is `w-full h-full` of its container, so a region of the ELEMENT is not a
 * region of the DOCUMENT inside it, and the document is letterboxed inside the element. Every
 * export is therefore tagged on its first JSDoc line, and the tag says which of these it is:
 *
 * - `[BOX]`      CSS px from the workspace canvas element's own origin — its `boundingBox()`.
 *                Box-relative is the space the standard test line is DRAWN in (`drawLine`) and
 *                the space `LINE_*` and `CANVAS_REDRAW_CLIP` are expressed in.
 * - `[VIEWPORT]` CSS px from the viewport origin, which is what `page.screenshot({ clip })`
 *                and `page.mouse` take. `onScreenClip` translates through page coordinates
 *                when it scrolls a region into view, then restores the original scroll.
 * - `[IMAGE]`    Device pixels of a DECODED CAPTURE, origin at its top-left pixel. Not CSS: a
 *                capture is `scale: 'device'`, so it is as many pixels per CSS pixel as the
 *                host has. Divide by `imageWidth / region.width` to get back to `[CSS]`.
 * - `[DOCUMENT]` Pixels of the app's own document — 800x600 as seeded — with no reference to
 *                any window. This is the space every export baseline and the export fixture
 *                are expressed in, and the reason `documentToCanvasOffset` exists.
 *
 * A fifth, `[CSS]`, is a size with no origin, and says so. Anything untagged is not a
 * coordinate: a pixel predicate, a duration, a locator. `getWorkspaceCanvas` is the one
 * untagged export that matters most — it returns a `Locator`, and the `[BOX]` tag every one of
 * its results then carries is on the `boundingBox()` the CALLER takes.
 *
 * A fifth real hazard is not a tag at all: `CANVAS_REDRAW_CLIP` is `[BOX]` while the clip it
 * feeds is `[VIEWPORT]`. Two of the four spaces, one function, and the difference is the box
 * origin. `canvasRedrawClip`'s JSDoc is where that is stated.
 */

/**
 * A region found INSIDE a decoded capture. `[IMAGE]`, whole pixels, inclusive at both ends.
 *
 * `imageWidth`/`imageHeight` are the capture's own size rather than the region's, and they are
 * what makes the region convertible: without them a capture taken at 2x and the same capture
 * taken at 1x are the same bounds with different CSS meanings.
 */
export interface ScreenshotBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  imageWidth: number;
  imageHeight: number;
}

/** The caller explicitly guarantees that the complete capture contains document pixels only. */
export const WHOLE_CAPTURE = 'whole-capture' as const;

/** CSS viewport geometry used to mask workspace pixels outside the fitted document. */
export interface DocumentCaptureMask {
  capture: ViewportClip;
  document: ViewportClip;
}

export type PixelMask = typeof WHOLE_CAPTURE | DocumentCaptureMask | null;

function assertUnrotatedWorkspaceView(rotationAttribute: string | null, caller: string): void {
  if (rotationAttribute === null || rotationAttribute.trim() === '') {
    throw new Error(`${caller}: workspace view rotation is not measurable`);
  }
  const viewRotation = Number(rotationAttribute);
  const normalizedRotation = ((viewRotation % 360) + 360) % 360;
  if (!Number.isFinite(viewRotation) || Math.min(normalizedRotation, 360 - normalizedRotation) > 1e-7) {
    throw new Error(`${caller}: dark-pixel geometry requires an unrotated workspace view, got ${rotationAttribute}°`);
  }
}

export async function readWorkspaceDocumentSize(page: Page, caller: string): Promise<DocumentSize> {
  const workspace = page.getByTestId('workspace-container');
  const [rotationAttribute, widthAttribute, heightAttribute] = await Promise.all([
    workspace.getAttribute('data-view-rotation'),
    workspace.getAttribute('data-fit-document-width'),
    workspace.getAttribute('data-fit-document-height'),
  ]);
  assertUnrotatedWorkspaceView(rotationAttribute, caller);

  if (
    widthAttribute === null ||
    widthAttribute.trim() === '' ||
    heightAttribute === null ||
    heightAttribute.trim() === ''
  ) {
    throw new Error(`${caller}: workspace document dimensions are not measurable`);
  }
  const width = Number(widthAttribute);
  const height = Number(heightAttribute);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new RangeError(
      `${caller}: workspace document dimensions must be positive and finite, got ${widthAttribute}x${heightAttribute}`
    );
  }
  return { width, height };
}

/**
 * Maps a region found in a capture back onto CSS pixels of the captured BOX. `[IMAGE]` in,
 * `[BOX]` out.
 *
 * The two spaces differ by the capture's scale and nothing else, so `bounds.imageWidth` is the
 * authority for how far apart two pixels are in CSS — which is why it is a required field of
 * `ScreenshotBounds` rather than something the caller repeats. `page.screenshot` captures at
 * `scale: 'device'`, so at a 2x host this is the only thing standing between a caller that
 * measured a mark and a caller that measured the same mark twice as wide.
 */
export function screenshotBoundsToCss(bounds: ScreenshotBounds, box: BoundingBox): CssBounds {
  if (
    !Number.isFinite(bounds.imageWidth) ||
    bounds.imageWidth <= 0 ||
    !Number.isFinite(bounds.imageHeight) ||
    bounds.imageHeight <= 0
  ) {
    throw new RangeError(
      `Screenshot bounds require positive finite image dimensions; received ${bounds.imageWidth}x${bounds.imageHeight}`
    );
  }

  return imageBoundsToCss(
    { width: bounds.imageWidth, height: bounds.imageHeight },
    { x: box.x, y: box.y, width: box.width, height: box.height },
    { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }
  );
}

/** `[BOX]` — the region `takeLineScreenshot` photographs when the caller names no clip. */
export const DEFAULT_LINE_CLIP = { x: 120, y: 120, width: 260, height: 80 };

/**
 * Region of the workspace canvas, relative to the canvas box, that contains the
 * standard test line drawn by `drawLine`. Used as the default sampling area when
 * waiting for a stroke to reach the backing store.
 *
 * `[BOX]`, and ONLY this constant and the `LINE_*` pair below are: `canvasRedrawClip` is the
 * one function that turns these `[BOX]` numbers into the `[VIEWPORT]` rect a capture needs, and it
 * is also the one that clamps them into the letterboxed document. Read either half of this
 * comment as applying to that function and it is wrong.
 *
 * Typed as `BoxClipOptions` to prevent accidental use where viewport-relative clips are expected.
 */
export const CANVAS_REDRAW_CLIP = boxClip({ x: 100, y: 100, width: 300, height: 100 });

/** `[BOX]` — standard test-line endpoints, relative to the canvas box. */
export const LINE_START_X = 150;
export const LINE_START_Y = 150;
export const LINE_END_X = 350;
export const LINE_END_Y = 150;

/**
 * The document's own pixel size. `[DOCUMENT]` — a size with no origin and no reference to any
 * window, which is what makes it comparable across viewports.
 *
 * This is a DEFAULT, not a fact about the app. `documentToCanvasOffset` used to hardcode
 * it, which made the document size an assumption every document-space gesture inherited
 * silently; a caller that knows the real size — the export fixture reads it off the canvas
 * backing store — passes it, and the `e2e/export` suite asserts the two agree before it
 * draws anything. `DEFAULT_DOCUMENT_*` remain exported for callers that genuinely mean
 * "the seeded document".
 */
export const DEFAULT_DOCUMENT_WIDTH = 800;
export const DEFAULT_DOCUMENT_HEIGHT = 600;
export const DEFAULT_DOCUMENT_SIZE = { width: DEFAULT_DOCUMENT_WIDTH, height: DEFAULT_DOCUMENT_HEIGHT } as const;

/** `[DOCUMENT]` — a document's pixel size. Sizes only; neither axis is a coordinate. */
export interface DocumentSize {
  width: number;
  height: number;
}

/**
 * The contain fit, in ONE place. `[BOX]` in, `[BOX]` out — `offsetX`/`offsetY` are measured
 * from the box's own origin, and `scale` is box CSS px per document px.
 *
 * `documentToCanvasOffset` and `canvasOffsetToDocument` used to each carry their own copy
 * of these three lines, and the docstring above the second claimed it was "read off the
 * live app". It never was: it was the first function's algebra inverted. The consequence
 * was a round-trip test (`document-mapping.unit.test.ts`) asserting `f^-1(f(x)) = x` for
 * one formula and its own inverse, which cannot fail and says nothing about the app. There
 * is now a single `scale` / `offsetX` / `offsetY` derivation, so a change to the fit rule is
 * a change in one place, and the only remaining question — whether this agrees with
 * `usePointerPosition` — is answered against the app, not against this file.
 *
 * Mirrors `src/hooks/usePointerPosition.ts`: `scale = min(outerW/imageW, outerH/imageH)`,
 * then the leftover split evenly as the offset. The app publishes its own computed values
 * on the container as `data-fit-*` (see `publishFit` there), and
 * `visual-regression.spec.ts` asserts these three numbers equal the app's, at more than
 * one rect size including one that differs only in width.
 */
export function containFit(
  box: { width: number; height: number },
  documentSize: DocumentSize = DEFAULT_DOCUMENT_SIZE
): { scale: number; offsetX: number; offsetY: number } {
  const scale = Math.min(box.width / documentSize.width, box.height / documentSize.height);
  return {
    scale,
    offsetX: (box.width - documentSize.width * scale) / 2,
    offsetY: (box.height - documentSize.height * scale) / 2,
  };
}

/**
 * The document rectangle for a screenshot of the workspace canvas, in viewport CSS pixels.
 * `capture` is the exact clip passed to the screenshot API; the returned mask keeps only image
 * pixels fully inside the document, so checkerboard cells, gaps, and antialiased edges outside
 * the document cannot satisfy pixel predicates. The pixel scale is derived later from the
 * decoded image size and this clip, never from `devicePixelRatio`.
 *
 * The workspace is transformed by zoom, pan, and view rotation. Zoom and pan preserve an
 * axis-aligned contain fit, but rotation turns the document into a quadrilateral while
 * `boundingBox()` reports only its axis-aligned bounds. Document dimensions and fit inputs are
 * read from the app's live `data-fit-document-*` attributes so cropping is reflected too. Until
 * callers provide a polygon mask, this helper rejects a nonzero view rotation rather than letting
 * checkerboard corners enter a pixel oracle.
 */
export async function workspaceDocumentPixelMask(
  page: Page,
  box: BoundingBox,
  capture: ViewportClip
): Promise<DocumentCaptureMask> {
  const documentSize = await readWorkspaceDocumentSize(page, 'workspaceDocumentPixelMask');
  const { scale, offsetX, offsetY } = containFit(box, documentSize);
  const document = viewportClip({
    x: box.x + offsetX,
    y: box.y + offsetY,
    width: documentSize.width * scale,
    height: documentSize.height * scale,
  });
  return { capture, document };
}

/** A clip whose complete image is known to be inside the document in the unrotated view. */
export async function documentOnlyPixelMask(page: Page, capture: ViewportClip): Promise<DocumentCaptureMask> {
  await readWorkspaceDocumentSize(page, 'documentOnlyPixelMask');
  return { capture, document: capture };
}

function imageBoundsForMask(image: ImageDataResult, mask: PixelMask): ScreenshotBounds | null {
  const { width, height } = image;
  if (width <= 0 || height <= 0 || mask === null) return null;
  if (mask === WHOLE_CAPTURE) {
    return { left: 0, top: 0, right: width - 1, bottom: height - 1, imageWidth: width, imageHeight: height };
  }

  const { capture, document } = mask;
  if (
    !Number.isFinite(capture.x) ||
    !Number.isFinite(capture.y) ||
    !Number.isFinite(capture.width) ||
    !Number.isFinite(capture.height) ||
    capture.width <= 0 ||
    capture.height <= 0 ||
    !Number.isFinite(document.x) ||
    !Number.isFinite(document.y) ||
    !Number.isFinite(document.width) ||
    !Number.isFinite(document.height) ||
    document.width <= 0 ||
    document.height <= 0
  ) {
    throw new RangeError('pixel mask must contain finite positive capture and document rectangles');
  }

  const scaleX = width / capture.width;
  const scaleY = height / capture.height;
  const left = Math.max(0, Math.ceil((document.x - capture.x) * scaleX));
  const top = Math.max(0, Math.ceil((document.y - capture.y) * scaleY));
  const right = Math.min(width - 1, Math.floor((document.x + document.width - capture.x) * scaleX) - 1);
  const bottom = Math.min(height - 1, Math.floor((document.y + document.height - capture.y) * scaleY) - 1);
  if (left > right || top > bottom) return null;
  return { left, top, right, bottom, imageWidth: width, imageHeight: height };
}

/**
 * Map a point in DOCUMENT space to an offset within the canvas box. `[DOCUMENT]` -> `[BOX]`.
 *
 * The canvas element is `w-full h-full` of its grid area, and `usePointerPosition` fits the
 * document into that box and centres it, so a document point lands at a different offset
 * for every canvas size. A gesture specified in canvas offsets is therefore specified
 * relative to the window, and the document it actually touches changes whenever the canvas
 * resizes — which is what coupled the export visual-regression baselines to the shell's
 * layout. Fixing a desktop overflow that changed the canvas from 974x890 to 974x583 moved
 * the export by 459 pixels with no change to the export path.
 *
 * `box` is the app's CONTAINER rect, and the helper is the forward direction only: the
 * caller adds the box origin to reach a client coordinate, exactly as the app then maps
 * that back through `getLocalCoords`. `visual-regression.spec.ts` asserts the box it passes
 * is the container's own rect rather than the `<canvas>`'s, and that the two coincide here
 * only because `<main>` has no padding or border and the canvas is `h-full w-full` of it.
 *
 * `documentSize` defaults to the seeded document; pass the measured current-frame size when
 * you have it. The coordinate mode follows `documentFrame`: with its default zero origin,
 * `documentX`/`documentY` are local coordinates in the current frame. If you supply a nonzero
 * retained-world frame, pass absolute world coordinates and the helper subtracts that origin
 * before mapping into the visible frame. Do not pass local coordinates with a nonzero frame.
 *
 * This matches the app's two-step mapping: pointer events first become local canvas points,
 * then tool areas call `canvasToDocumentPoint(localPoint, documentFrame)` to add the frame
 * origin when storing document geometry. Crop-following E2E gestures use the current cropped
 * size and local points, so the zero-origin default is correct for them. A gesture specified
 * in absolute world-document coordinates must supply the current frame origin.
 *
 * It is an ORIGIN, not a rect, and deliberately not the app's `DocumentFrame`: only `x`/`y`
 * take part in the mapping, and a wider parameter would invite a caller to pass a size and
 * believe it was being honoured.
 */
export function documentToCanvasOffset(
  box: { width: number; height: number },
  documentX: number,
  documentY: number,
  documentSize: DocumentSize = DEFAULT_DOCUMENT_SIZE,
  documentFrame: DocumentFrameOrigin = ZERO_DOCUMENT_FRAME
): { x: number; y: number } {
  const { scale, offsetX, offsetY } = containFit(box, documentSize);
  return {
    x: offsetX + (documentX - documentFrame.x) * scale,
    y: offsetY + (documentY - documentFrame.y) * scale,
  };
}

/**
 * The ORIGIN of the app's document frame — `documentFrame.x/y` with no size.
 *
 * `src/contexts/document-frame.ts` declares the full `DocumentFrame` with a `width`/`height`
 * that take no part in any point mapping, so requiring the whole rect here would make every
 * caller fabricate two numbers it then ignores.
 */
export interface DocumentFrameOrigin {
  x: number;
  y: number;
}

/**
 * The frame every uncropped document has, and the default of `documentFrame` below. Frozen
 * so a caller cannot mutate the default through the object it was handed.
 */
const ZERO_DOCUMENT_FRAME: DocumentFrameOrigin = Object.freeze({ x: 0, y: 0 });

/**
 * The inverse of `documentToCanvasOffset`: the document point a canvas offset names.
 * `[BOX]` -> `[DOCUMENT]`.
 *
 * This is the app's `getLocalCoords` with the box origin dropped — `(clientX - offsetX -
 * rect.x) / scale` — and it shares `containFit` with the forward direction, so the two
 * cannot drift apart inside this file.
 *
 * It is NOT read off the live app, and it is not claimed to be. What the app actually
 * computed is read at runtime, from the `data-fit-*` attributes `usePointerPosition`
 * publishes on the container, and compared against the numbers above: see the
 * "agrees with the app's own contain fit" test in `e2e/export/visual-regression.spec.ts`.
 * That is the only assertion here that can fail if the app's mapping changes.
 *
 * `documentFrame` is the same crop origin the forward direction takes, ADDED here rather than
 * subtracted, because this is the leg that turns canvas space back into document space. It
 * defaults to `{x:0,y:0}` and no e2e call site passes it, for the reason and with the citation
 * in `documentToCanvasOffset`'s JSDoc; with the default the two legs are exact inverses at
 * every box size, which is what `document-mapping.unit.test.ts` pins, and with a non-zero
 * frame they stay exact inverses of each other by construction.
 */
export function canvasOffsetToDocument(
  box: { width: number; height: number },
  canvasX: number,
  canvasY: number,
  documentSize: DocumentSize = DEFAULT_DOCUMENT_SIZE,
  documentFrame: DocumentFrameOrigin = ZERO_DOCUMENT_FRAME
): { x: number; y: number } {
  const { scale, offsetX, offsetY } = containFit(box, documentSize);
  return {
    x: (canvasX - offsetX) / scale + documentFrame.x,
    y: (canvasY - offsetY) / scale + documentFrame.y,
  };
}

/**
 * The Draw tool's stroke width, in document pixels.
 *
 * Sourced from `src/tools/settings.ts:25` — `savedDrawPerPen.pen = { alpha: 0.9, lineWidth: 10 }`
 * — which `defaultSettings.draw` (line 56) spreads, so the Draw tool's pen preset strokes at
 * 10. It is written out here rather than imported because `vitest.e2e.config.ts` records a
 * deliberate boundary: "nothing under `e2e/` imports app source. The e2e suite drives the
 * real application through a browser, so it must not reach into `src/`." Reaching in for one
 * number would break that rule and pull the app's module graph into every e2e helper unit
 * test.
 *
 * Two things keep the copy honest, and neither is this comment: the docblock on
 * `documentStrokeBoundaryMargin` states where the number is used, and
 * `document-mapping.unit.test.ts` asserts it is 10 and that the margin is computed from it — so
 * the copy cannot drift from what the rule is measured against without a failing unit test. A
 * pixel-thickness assertion in the browser would additionally catch a change to the app's own
 * preset, at the cost of a threshold that is itself not robust for an odd width (a stroke of
 * odd width centred between two rows has one fewer fully-covered row than it has pixels), so
 * it is not shipped.
 */
export const DRAW_TOOL_STROKE_WIDTH = 10;

/**
 * Smallest acceptable distance from a stroke boundary to an integer document pixel.
 *
 * WHY A NUMBER AND NOT A RULE. A stroke rasterised into the document canvas has boundaries at
 * its two endpoints and at `lineWidth/2` beyond each of them in every direction; the pen is
 * `moveTo` + `bezierSmoothedLine` + `stroke` with a ROUND cap (`src/tools/draw.ts:55`), and
 * the layer is composited at float x/y (`src/contexts/layer-renderer.ts:81`). A boundary that
 * lands exactly on an integer document pixel therefore sits on a Skia anti-aliasing rounding
 * tie, and the SIGN of a sub-pixel error decides an 8-bit coverage value.
 *
 * WHY THAT MATTERS FOR A LAYOUT-INDEPENDENT ORACLE. The app never rounds: `getLocalCoords`
 * is bare float64 arithmetic (`src/hooks/usePointerPosition.ts:183`). The only quantisation
 * is upstream of it, in the transport. Measured on this host's Chrome: a `pointermove` from
 * `Input.dispatchMouseEvent` carries `Math.fround(sent)` and nothing more, so the delivered
 * `clientX` differs from the sent one by up to half a float32 ulp. Over viewport widths
 * 768-1920 and heights 560/720, the resulting error in the ACHIEVED DOCUMENT coordinate of
 * `EXPORT_LINE_START` measured at most 4.1e-5 doc px, and it VARIES with `offsetX` and
 * `scale` — that is, with the frame, which is the whole problem.
 *
 * (Only the `pointermove` is float32. The `mousemove` Blink synthesises alongside it carries
 * INTEGER coordinates — 400.75 arrives as 400 — but the app listens to pointer events, so
 * that second, far larger quantisation never reaches the stroke.)
 *
 * THE THRESHOLD, and why it is 0.05 rather than a round 0.1 or 0.2. It is set from the
 * measured stability boundary, not from taste: sweeping both endpoints across viewport widths
 * 1024-1140 step 4 (plus 1280/1366/1600/1920) x both sidebar states, a boundary margin of 0
 * doc px — which is what "tidy 123.203285 to 123" produces — splits the export into 2
 * distinct byte-strings, and the split is periodic in viewport WIDTH, so a height-only test
 * cannot see it. A margin of 0.02 doc px is 97x the measured 4.1e-5 transport error; 0.05 is
 * what the sweep found stable with headroom over the largest margin it could still split at,
 * and it sits 4x below the shipped constants' own 0.203285 so the invariant has room to move
 * before it starts biting.
 *
 * WHAT BREAKS IF IT IS IGNORED. `EXPORT_LINE_START`/`EXPORT_LINE_END` are six-decimal magic
 * numbers whose only recorded property is the round trip through `documentToCanvasOffset`.
 * Nothing states that they must be clear of the pixel grid, so rounding them to integers
 * reintroduces a layout-dependent oracle that stays green at 1280 wide and is wrong at 1024.
 */
export const MIN_STROKE_BOUNDARY_MARGIN_DOC_PX = 0.05;

/**
 * Distance from the nearest stroke boundary to an integer document pixel.
 *
 * A stroke from `start` to `end` with a round cap and width `lineWidth` reaches `lineWidth/2`
 * beyond each endpoint in every direction, so its extremes are the eight coordinates below.
 * (For a horizontal stroke these are the two cap centres on x and the two long edges on y; the
 * endpoint form is also the conservative answer for a diagonal one.)
 *
 * Returns 0 when a boundary sits exactly on the grid — the AA-tie case — and a larger value
 * the further every boundary is from an integer. Pure and browser-free by design: it is the
 * rule `EXPORT_LINE_START`/`EXPORT_LINE_END` have to satisfy, and it must be checkable
 * without a browser so the check runs in `npm run test:e2e:unit` and in `tsc -b`.
 */
export function documentStrokeBoundaryMargin(
  start: { x: number; y: number },
  end: { x: number; y: number },
  lineWidth: number
): number {
  const half = lineWidth / 2;
  const offGrid = (value: number) => Math.abs(value - Math.round(value));
  return Math.min(
    offGrid(start.x - half),
    offGrid(start.x + half),
    offGrid(end.x - half),
    offGrid(end.x + half),
    offGrid(start.y - half),
    offGrid(start.y + half),
    offGrid(end.y - half),
    offGrid(end.y + half)
  );
}

/** `[ms]` — the shared default timeout of every redraw wait below. Not a coordinate. */
export const CANVAS_REDRAW_TIMEOUT_MS = 15_000;
/** `[ms]` — the shared default poll interval of every redraw wait below. */
export const CANVAS_REDRAW_POLL_INTERVAL_MS = 100;

/** A stored colour and its alpha-weighted pixel population. `[IMAGE]`-derived, no coordinates. */
export interface DominantColor {
  red: number;
  green: number;
  blue: number;
  count: number; // Alpha-weighted sum (was integer pixel count)
}

/**
 * Merges a caller's viewport-relative clip with the default, field by field. The branded
 * input makes the caller state that its coordinates use the viewport origin; this function
 * fills omitted values but does not convert from box-relative coordinates.
 */
export function buildClip(clip: ViewportClipOptions | undefined, defaultClip: ViewportClip): ViewportClip {
  return viewportClip({
    x: clip?.x ?? defaultClip.x,
    y: clip?.y ?? defaultClip.y,
    width: clip?.width ?? defaultClip.width,
    height: clip?.height ?? defaultClip.height,
  });
}

/**
 * A decoded capture, as RGBA rows. `[IMAGE]` — `data` is `width * height * 4` bytes of DEVICE
 * pixels, so every index into it is a capture pixel and not a CSS pixel.
 */
export interface ImageDataResult {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** The one overload the helpers take on `Buffer | ImageDataResult`. No coordinate space. */
export function isBuffer(value: Buffer | ImageDataResult): value is Buffer {
  return Buffer.isBuffer(value);
}

/**
 * A predicate over one decoded capture's pixels, in `(r, g, b, a)` order. The channels are
 * `[IMAGE]`-scale device values; the predicate sees no coordinates and cannot tell where in the
 * capture it is, which is why `scanPixelsForBounds` keeps the position bookkeeping itself.
 */
export type PixelPredicate = (red: number, green: number, blue: number, alpha: number) => boolean;

/**
 * The bounding box of the pixels a `PixelPredicate` accepted. `[IMAGE]`, whole pixels,
 * inclusive at both ends. On no match every edge is the not-found sentinel (`left`/`top` at the
 * image's far corner, `right`/`bottom` at -1) and `found` is false — the edges are meaningless
 * then, and reading them anyway is how a caller gets `left: 10, right: -1` and calls it a width.
 */
export interface BoundsResult {
  left: number;
  top: number;
  right: number;
  bottom: number;
  found: boolean;
}

/** The shared pixel scan. `[IMAGE]` in, `[IMAGE]` out; no other space appears here. */
export async function scanPixelsForBounds(
  imageData: ImageDataResult,
  predicate: PixelPredicate,
  mask: PixelMask = WHOLE_CAPTURE
): Promise<BoundsResult> {
  const { width, height, data } = imageData;
  const region = imageBoundsForMask(imageData, mask);
  if (!region) return { left: width, top: height, right: -1, bottom: -1, found: false };
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  let found = false;

  for (let y = region.top; y <= region.bottom; y++) {
    for (let x = region.left; x <= region.right; x++) {
      const index = (y * width + x) * 4;
      if (predicate(data[index], data[index + 1], data[index + 2], data[index + 3])) {
        found = true;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }

  return { left, top, right, bottom, found };
}

// Stroke analysis constants - extracted from magic numbers for clarity and tuning.
//
// Every threshold is in EITHER `[IMAGE]`-space channel values (the colour ones: RGB levels, so
// no space at all) or `[CSS]` pixels (`SPRAY_VERTICAL_SPREAD_THRESHOLD` and the two gap
// thresholds, which `getStrokeAnalysis` multiplies by the capture's own scale before it
// compares). The colour thresholds describe the APP's palette and are named after what they
// distinguish, not after a fixture. Workspace pixels are excluded by capture geometry, never
// by colour.
export const STROKE_ANALYSIS = {
  // Color thresholds
  DARK_THRESHOLD: 50, // RGB < 50 = dark pixel
  NEAR_WHITE_THRESHOLD: 250, // RGB > 250 = near white (background)
  DARK_PIXEL_THRESHOLD: 60, // For hasDarkPixels (slightly more permissive)
  RED_DOMINANCE_FACTOR: 2, // For dominantRed: red > green*2 && red > blue*2
  RED_PIXEL_RED_MIN: 180, // For hasRedPixels
  RED_PIXEL_GREEN_MAX: 100, // For hasRedPixels
  RED_PIXEL_BLUE_MAX: 100, // For hasRedPixels

  // Selection detection (getSelectionBounds, tuned for the app's selection colour)
  SELECTION_RED_MAX: 80, // For getSelectionBounds: red <= 80 (low red)
  SELECTION_GREEN_MIN: 80, // For getSelectionBounds: green >= 80 (medium green)
  SELECTION_BLUE_MIN: 180, // For getSelectionBounds: blue >= 180 (high blue)

  // Magnetic-lasso draft preview detection (FeatherMagneticLassoToolArea.tsx:106/:113).
  //
  // The tool paints its snapped preview path one of two colours and the colour IS the
  // assertion: `preview.snap.usedMagnetic` selects rgba(0,170,90,0.95) against
  // rgba(230,130,0,0.95). Both are painted at 0.95 over a light checkerboard, so these
  // are one channel's slack around each documented value rather than exact triples — an
  // exact match would be reading the alpha blend, not the colour, and would break on a
  // host whose compositing rounds differently.
  //
  // The red bound is the discriminator that lets the two coexist with the tool's own blue
  // guide (rgba(0,123,255), :99), which shares this path's geometry: green needs red well
  // under blue, orange needs red well over it, and a pixel where the guide has blended
  // towards green still reads red under 60. None of the document's own ink (black or red
  // strokes) is in either set.
  MAGNET_SNAP_RED_MAX: 60, // green preview: red <= 60 (separates it from the blue guide)
  MAGNET_SNAP_GREEN_MIN: 120, // green preview: green >= 120
  MAGNET_SNAP_BLUE_MAX: 160, // green preview: blue <= 160
  MANUAL_SNAP_RED_MIN: 180, // Alt-suppressed preview: red >= 180
  MANUAL_SNAP_GREEN_MIN: 90, // Alt-suppressed preview: green >= 90
  MANUAL_SNAP_BLUE_MAX: 90, // Alt-suppressed preview: blue <= 90

  // Spray detection
  SPRAY_LUMINANCE_THRESHOLD: 200, // Luminance > 200 = bright spray
  SPRAY_SATURATION_THRESHOLD: 30, // Saturation < 30 = grayscale spray

  // App palette values used to construct backdrop regression fixtures. Pixel helpers do not
  // classify by these values; the fitted-document geometry mask excludes the backdrop.
  LETTERBOX_LIGHT_CELL: { red: 243, green: 243, blue: 243 }, // `#f3f3f3`
  LETTERBOX_DARK_CELL: { red: 18, green: 18, blue: 18 }, // `#121212`

  // Classification thresholds. Every length below is in CSS pixels and is compared
  // against a measurement taken in CAPTURE pixels, so `getStrokeAnalysis` scales it by
  // the capture's own scale first. See `captureScale`.
  SPRAY_VERTICAL_SPREAD_THRESHOLD: 30, // Vertical spread > 30 CSS px = spray (fills most of clip)

  // Segment gap thresholds (anti-aliasing bridges small gaps), in CSS pixels between
  // two occupied columns
  SPRAY_GAP_THRESHOLD: 3, // Spray: smaller gaps due to anti-aliasing
  PEN_GAP_THRESHOLD: 5, // Pen/Dashed: clearer gaps between segments

  // Color sampling
  COLOR_SAMPLE_RADIUS: 5, // Default radius for getColorAtPoint
} as const;

/**
 * Loads a PNG screenshot buffer into an ImageData object using sharp. Buffer -> `[IMAGE]`.
 * Replaces browser-based decode to eliminate round-trip, memory pressure, and serialization issues.
 */
export async function loadImageData(screenshot: Buffer): Promise<ImageDataResult> {
  const { data, info } = await sharp(screenshot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data),
  };
}

/**
 * A clip positioned so the region it names is actually rendered, plus the undo for
 * whatever scrolling that took.
 */
interface OnScreenClip {
  clip: ViewportClip;
  restore: () => Promise<void>;
}

/** Viewport size and the page's scrollable extent, read together so they cannot disagree. */
interface PageViewport {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  maxScrollY: number;
}

async function readPageViewport(page: Page): Promise<PageViewport> {
  return page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    maxScrollY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
  }));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/**
 * Returns a `page.screenshot`-ready clip for a region that is not currently in view, and
 * puts the window back when the caller is done with it.
 *
 * `page.screenshot({ clip })` can only photograph what is on screen: Playwright trims the
 * clip against the viewport, and a region that is entirely above or below it collapses to
 * zero height and throws `Clipped area is either empty or outside the resulting image`.
 * The clip this takes and returns is VIEWPORT-relative (see `ViewportClip`); the scroll is
 * undone afterwards rather than left in place, because a caller's later `page.mouse`
 * coordinates are viewport-relative and were built against the window it expects to still
 * be in. Playwright's `page.screenshot({ clip })` uses that same viewport space; raw CDP
 * screenshot clips use document coordinates and need separate conversion.
 *
 * This is a SAFETY NET, not a workaround for a bug that is present. The rail now declares
 * `min-h-0 overflow-y-auto`, so the page no longer outgrows a 720px viewport and no region
 * of a 583px canvas can be off screen. It stays because the failure it prevents is silent
 * and total — the capture throws, or worse, photographs the app's own dark header and
 * reports success — and because "the page does not scroll" is a property of the current
 * layout rather than of the helper's contract. If a future change reintroduces an
 * overflowing page, the read below degrades to working instead of to a false negative.
 *
 * WHAT THIS FUNCTION WILL NOT DO, AND WHY IT IS CHECKED FIRST. A clip whose HEIGHT exceeds
 * the viewport's cannot be photographed whole: `page.screenshot` trims the clip against the
 * viewport and returns the intersection without saying so, so a 900px clip in a 720px
 * window comes back 720px tall at exit 0. The scroll below moves the region's ORIGIN, and
 * it deliberately does not move its EXTENT — nothing here bounds `clip.height`, and the
 * `clamp` at the top of this file bounds the scroll TARGET, not the clip. An over-tall clip
 * therefore takes the scroll path, keeps its full height, and is photographed short. See
 * `HANDOFF.md` §242. Refusing is the only honest answer: the caller asked for a region the
 * page cannot render, and a smaller image is a wrong answer wearing a plausible shape.
 */
async function onScreenClip(page: Page, clip: ViewportClip): Promise<OnScreenClip> {
  const viewport = await readPageViewport(page);
  if (clip.height > viewport.height) {
    throw new Error(
      `onScreenClip: a screenshot clip cannot be taller than the viewport: requested ${clip.height}px in a ${viewport.height}px window`
    );
  }
  const pageRect = viewportRectToPageRect(clip, { x: viewport.scrollX, y: viewport.scrollY });
  const alreadyVisible =
    pageRect.y >= viewport.scrollY && pageRect.y + pageRect.height <= viewport.scrollY + viewport.height;

  if (alreadyVisible) return { clip, restore: async () => undefined };

  // Centre the region in the viewport, then let the page clamp it — near the top or the
  // bottom of a tall document the ideal position is not reachable, and a request the
  // browser cannot satisfy must not be sent as if it had been.
  const targetY = clamp(pageRect.y - Math.round((viewport.height - pageRect.height) / 2), 0, viewport.maxScrollY);
  await page.evaluate((y) => window.scrollTo(0, y), targetY);
  const scrolledTo = await page.evaluate(() => window.scrollY);

  return {
    clip: viewportClip({ ...clip, y: pageRect.y - scrolledTo }),
    restore: async () => {
      await page.evaluate(({ x, y }) => window.scrollTo(x, y), { x: viewport.scrollX, y: viewport.scrollY });
    },
  };
}

/**
 * Reads the window's scroll offset when a caller needs it. `onScreenClip` also reads,
 * changes, and restores scroll internally; this export lets other helpers query the
 * current offset.
 *
 * Do not cache the value across operations: helpers such as `onScreenClip` can change
 * the window position, and `preservingScroll` reads it before a tool click so it can
 * restore that position afterward. The app shell no longer scrolls at document level;
 * see `e2e/OPEN_PROBLEMS.md`.
 */
export async function getPageScroll(page: Page): Promise<{ x: number; y: number }> {
  return page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
}

/**
 * Returns the workspace canvas locator.
 *
 * NOT a coordinate and deliberately not tagged as one: it is a `Locator`, and the `[BOX]` space
 * arrives one call later, in the `boundingBox()` the caller takes from it. Every `[BOX]` number
 * in this module is measured through this locator and no other.
 *
 * `data-testid="workspace-canvas"` is the only selector. An earlier version paired it
 * with `page.locator('canvas').nth(1)` via `.or()`, which was never a priority: `.or()`
 * returns the union of both sides, so as soon as the test id existed the locator
 * resolved to 2 elements and every `boundingBox()` call raised a strict mode
 * violation. The fallback was a document index anyway, and it was a wrong one - the
 * Draw toolbar mounts a preview canvas ahead of the workspace, and unmounting it when
 * another tool is selected shifted the index onto a hidden overlay.
 *
 * The app publishes the test id, so the fallback has no remaining job.
 */
export function getWorkspaceCanvas(page: Page): Locator {
  return page.getByTestId('workspace-canvas');
}

/** Exact viewport capture clip used by `takeLineScreenshot`, including caller overrides. */
export function lineScreenshotClip(box: BoundingBox, clip?: ViewportClipOptions): ViewportClip {
  const defaultClip = viewportClip({
    x: box.x + DEFAULT_LINE_CLIP.x,
    y: box.y + DEFAULT_LINE_CLIP.y,
    width: DEFAULT_LINE_CLIP.width,
    height: DEFAULT_LINE_CLIP.height,
  });
  return buildClip(clip, defaultClip);
}

/** Spatial document mask matching `takeLineScreenshot`'s exact clip. */
export function lineScreenshotPixelMask(
  page: Page,
  box: BoundingBox,
  clip?: ViewportClipOptions
): Promise<DocumentCaptureMask> {
  return workspaceDocumentPixelMask(page, box, lineScreenshotClip(box, clip));
}

/**
 * Screenshots the standard test line and attaches it to the test report. VIEWPORT output.
 *
 * `box` is BOX-relative geometry — the workspace canvas element's own `boundingBox()` — and is
 * added to `DEFAULT_LINE_CLIP`, which is BOX-relative, so the DEFAULT clip is viewport-relative.
 *
 * `clip`, when given, is viewport-relative and is used EXACTLY as given: `buildClip` fills only
 * the fields the caller omitted from its own default, so a partial clip keeps the default's
 * origin on the axes it did not name. Passing box-relative numbers here photographs the app's
 * own chrome 100px down and 100px right of where the caller meant — the same trap
 * `canvasRedrawClip`'s name invites. The required `ViewportClipOptions` tag makes the chosen
 * coordinate space explicit at each call site.
 */
export async function takeLineScreenshot(
  page: Page,
  box: BoundingBox,
  name: string,
  testInfo: TestInfo,
  clip?: ViewportClipOptions
): Promise<Buffer> {
  const actualClip = lineScreenshotClip(box, clip);

  const outputDir = testInfo.outputDir;
  if (typeof outputDir !== 'string' || outputDir === '') {
    throw new Error('takeLineScreenshot: testInfo.outputDir is required to capture and attach a screenshot');
  }
  const screenshotPath = path.join(outputDir, `${name}.png`);
  await fs.mkdir(outputDir, { recursive: true });
  const onScreen = await onScreenClip(page, actualClip);
  let screenshot: Buffer;
  try {
    screenshot = await page.screenshot({ path: screenshotPath, clip: onScreen.clip });
  } finally {
    await onScreen.restore();
  }
  await testInfo.attach(name, { path: screenshotPath, contentType: 'image/png' });
  return screenshot;
}

/**
 * The most frequent stored RGB whose red dominates both other channels by `RED_DOMINANCE_FACTOR`.
 * Each qualifying nonzero-alpha pixel contributes its alpha weight (alpha/255) to `count`;
 * RGB is not composited because this helper has no backdrop. `[IMAGE]` — `count` is an
 * alpha-weighted sum and is not a proportion or pixel count.
 */
export async function dominantRed(screenshot: Buffer | ImageDataResult): Promise<DominantColor | null> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const { data } = imageData;

  const colors = new Map<string, { red: number; green: number; blue: number; count: number }>();
  for (let index = 0; index < data.length; index += 4) {
    const red = data[index];
    const green = data[index + 1];
    const blue = data[index + 2];
    const alpha = data[index + 3];
    if (
      alpha === 0 ||
      red <= green * STROKE_ANALYSIS.RED_DOMINANCE_FACTOR ||
      red <= blue * STROKE_ANALYSIS.RED_DOMINANCE_FACTOR
    )
      continue;

    const key = `${red},${green},${blue}`;
    const weight = alpha / 255;
    const color = colors.get(key) ?? { red, green, blue, count: 0 };
    color.count += weight;
    colors.set(key, color);
  }
  return [...colors.values()].sort((first, second) => second.count - first.count)[0] ?? null;
}

/**
 * True when any nontransparent pixel is below `DARK_PIXEL_THRESHOLD` in all three stored RGB
 * channels. `[IMAGE]` — a predicate over a decoded capture, so it reports nothing about WHERE
 * the dark pixel is; `getDarkPixelBounds` is the export that also says where.
 */
export async function hasDarkPixels(screenshot: Buffer | ImageDataResult, mask: PixelMask): Promise<boolean> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  return (
    await scanPixelsForBounds(
      imageData,
      (red, green, blue, alpha) =>
        alpha !== 0 &&
        red < STROKE_ANALYSIS.DARK_PIXEL_THRESHOLD &&
        green < STROKE_ANALYSIS.DARK_PIXEL_THRESHOLD &&
        blue < STROKE_ANALYSIS.DARK_PIXEL_THRESHOLD,
      mask
    )
  ).found;
}

/**
 * True when any nontransparent pixel's stored RGB is saturated enough to be the app's red
 * foreground colour. `[IMAGE]`; see `hasDarkPixels` for why this is a predicate and not a
 * measurement.
 */
export async function hasRedPixels(screenshot: Buffer | ImageDataResult): Promise<boolean> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const { data } = imageData;

  for (let index = 0; index < data.length; index += 4) {
    const red = data[index];
    const green = data[index + 1];
    const blue = data[index + 2];
    const alpha = data[index + 3];
    if (alpha === 0) continue;
    if (
      red > STROKE_ANALYSIS.RED_PIXEL_RED_MIN &&
      green < STROKE_ANALYSIS.RED_PIXEL_GREEN_MAX &&
      blue < STROKE_ANALYSIS.RED_PIXEL_BLUE_MAX
    )
      return true;
  }
  return false;
}

/**
 * Whether the capture contains a pixel the magnetic lasso painted as its magnet-snapped
 * preview path: rgba(0, 170, 90, 0.95) at `FeatherMagneticLassoToolArea.tsx:106`/`:113`.
 *
 * Takes the same `Buffer | ImageDataResult` union every other predicate here does, so it
 * composes with `waitForCanvasPixels` (which hands it a Buffer) and can be negated to wait for
 * the colour to DISAPPEAR — which is how the Escape case is written.
 *
 * Green is the tool reporting that its edge detector found an edge to snap to. It is the
 * positive half of the Alt contract; `hasManualSnapPixels` is the negative half.
 */
export const hasMagnetSnapPixels = async (screenshot: Buffer | ImageDataResult): Promise<boolean> => {
  const { data } = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue;
    if (
      data[index] <= STROKE_ANALYSIS.MAGNET_SNAP_RED_MAX &&
      data[index + 1] >= STROKE_ANALYSIS.MAGNET_SNAP_GREEN_MIN &&
      data[index + 2] <= STROKE_ANALYSIS.MAGNET_SNAP_BLUE_MAX
    )
      return true;
  }
  return false;
};

/**
 * Whether the capture contains a pixel the magnetic lasso painted as its NON-magnetic
 * preview path: rgba(230, 130, 0, 0.95), same two lines, other branch.
 *
 * The tool reports this when the magnet did not engage, which under a held Alt is the only
 * possible reason (`createMagneticSegment` short-circuits `magneticEnabled: false` at
 * `src/util/magneticLasso.ts:426` before the detector runs at all). So the pair
 * `hasMagnetSnapPixels` / `hasManualSnapPixels` reads the modifier's effect as two DIFFERENT
 * colours at one coordinate, rather than as the presence and absence of a thing that might
 * never have been drawn.
 */
export const hasManualSnapPixels = async (screenshot: Buffer | ImageDataResult): Promise<boolean> => {
  const { data } = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue;
    if (
      data[index] >= STROKE_ANALYSIS.MANUAL_SNAP_RED_MIN &&
      data[index + 1] >= STROKE_ANALYSIS.MANUAL_SNAP_GREEN_MIN &&
      data[index + 2] <= STROKE_ANALYSIS.MANUAL_SNAP_BLUE_MAX
    )
      return true;
  }
  return false;
};

export interface DrawLineOptions {
  /**
   * Interpolated mouse moves between the endpoints. Omit for a single jump.
   *
   * `0` is a real instruction meaning "do not interpolate", so `drawLine` acts on it - but
   * it does not forward it, because Playwright reads a `steps` below 1 as "no move at all".
   * See `interpolationSteps` below. Anything larger than 1 reaches `page.mouse.move` as given.
   */
  steps?: number;
}

/**
 * The `steps` value `drawLine` actually hands to Playwright.
 *
 * Playwright's server `Mouse.move` is `const { steps = 1 } = options` followed by
 * `for (let i = 1; i <= steps; i++)`, so forwarding a `steps` below 1 dispatches zero moves:
 * the endpoint is never reached and the press/release pair collapses into a zero-length
 * stroke. Its client validator answers a non-integer with
 * `steps: expected integer, got float <value>`, so a miscomputed `NaN`, `Infinity` or
 * fractional count throws between `mousedown` and `mouseup`, leaving the button down.
 * Both collapse to 1, which is Playwright's own default and the one move that lands on the
 * endpoint.
 */
function interpolationSteps(steps: number): number {
  return Number.isInteger(steps) && steps > 1 ? steps : 1;
}

/**
 * Draws a straight stroke on the canvas at box-relative coordinates. `[BOX]`, both endpoints,
 * measured from the `box` the caller measured — which is the `boundingBox()` of the element
 * `getWorkspaceCanvas` returns.
 *
 * The result is a viewport-relative client coordinate, so this is the one place in the module where
 * `[BOX]` is converted to `[VIEWPORT]`: `box.x + startX` is what `page.mouse.move` takes, and the
 * app maps it back through `getLocalCoords`. Which document pixel that lands on depends on the
 * box's contain fit — `documentToCanvasOffset` is the forward statement of the same fact for a
 * caller that wants to specify the document pixel instead.
 *
 * Pair with `waitForCanvasRedraw` instead of a fixed timeout to synchronize.
 */
export async function drawLine(
  page: Page,
  box: BoundingBox,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  options: DrawLineOptions = {}
): Promise<void> {
  await page.mouse.move(box.x + startX, box.y + startY);
  await page.mouse.down();
  if (options.steps === undefined) {
    await page.mouse.move(box.x + endX, box.y + endY);
  } else {
    await page.mouse.move(box.x + endX, box.y + endY, { steps: interpolationSteps(options.steps) });
  }
  await page.mouse.up();
}

/**
 * Draws a straight stroke on the canvas at DOCUMENT coordinates. `[DOCUMENT]` endpoints,
 * converted through the app's contain fit before they reach `page.mouse`.
 *
 * This is the contain-aware companion to `drawLine`, and the two differ on purpose. `drawLine`
 * takes box-relative offsets and applies no contain scale — `e2e/OPEN_PROBLEMS.md` records
 * that as a P2: a document point reaches `page.mouse` as `(x / scale, (y - offsetY) / scale)`
 * once the box origin is added, and a spec that asserts a specific document row is tens of
 * pixels off. The arithmetic is `documentToCanvasOffset`, which is the single place the fit
 * rule lives, so this helper cannot drift from the app's own mapping.
 *
 * It is NOT a replacement for `drawLine`. Every spec that calls `drawLine` today is written
 * around box-relative coordinates and survives only because its strokes need to land
 * SOMEWHERE, not where they were asked to land; changing `drawLine`'s meaning would break all
 * of them at once. This helper exists for the callers that need document precision — the
 * export fixture, which asserts a specific row against a committed baseline, and any future
 * spec that names a pixel position.
 *
 * `documentSize` defaults to the seeded document; pass the measured current-frame size when
 * you have it. With the default origin, endpoints are local to that frame. Supply
 * `documentFrame` when endpoints are absolute coordinates in the retained world document.
 *
 * The gesture itself is delegated to `drawLine`, so every behaviour pinned by
 * `canvas-interaction.unit.test.ts` — the `steps` normalisation, the zero-size box, the
 * negative box origin — carries over unchanged rather than being re-derived here.
 */
export async function drawLineFromDocument(
  page: Page,
  box: BoundingBox,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  options: DrawLineOptions = {},
  documentSize: DocumentSize = DEFAULT_DOCUMENT_SIZE,
  documentFrame: DocumentFrameOrigin = ZERO_DOCUMENT_FRAME
): Promise<void> {
  const start = documentToCanvasOffset(box, startX, startY, documentSize, documentFrame);
  const end = documentToCanvasOffset(box, endX, endY, documentSize, documentFrame);
  await drawLine(page, box, start.x, start.y, end.x, end.y, options);
}

/**
 * Clip region of the standard test line, viewport-relative.
 *
 * VIEWPORT, not BOX: the box is added, and the result is handed straight to `page.screenshot`
 * (or through `onScreenClip`, which translates through page coordinates if scrolling is needed).
 * `CANVAS_REDRAW_CLIP` is the only part of it that is box-relative. So the name is a trap for
 * a reader who takes it literally: passing `{ x: 100, y: 100, ... }` to `waitForCanvasPixels`
 * photographs VIEWPORT (100,100) — the app's own left rail and top bar — and reports on whatever
 * happens to be dark there. `e2e/OPEN_PROBLEMS.md` records the hazard. No live call site makes
 * the mistake today; `buildClip` is what makes it available, because it returns an explicit
 * clip EXACTLY as given and only its own DEFAULT carries the origin.
 *
 * The origin is CLAMPED INTO THE DOCUMENT, and that is the whole reason this is more than an
 * addition. The document is letterboxed inside the box (`object-fit: contain`), so a fixed
 * box-relative region photographs the letterbox once the letterbox reaches it — and it does.
 * At the suite's 1280x720 the box is 974x583 and the horizontal letterbox is 98.33px, so the
 * clip starts 1.67 CSS px inside the document; at the 1280x1100 `document-dialogs.spec.ts`
 * uses the box is 974x963 and the VERTICAL letterbox is 116.25px, so the first 16.25 px of the
 * clip are bare checkerboard. Harmless while the checkerboard is neither dark nor red, which
 * is the "the wrong region is still a region" shape: nothing fails, and the region silently
 * stops being the document.
 *
 * So the clip starts at `max(CANVAS_REDRAW_CLIP, letterboxOrigin)` and keeps its size. Clamping
 * can only move the region AWAY from the letterbox, and it cannot move it off the standard
 * line: nothing can be painted outside the document rect, so no stroke a spec drew there was
 * ever a stroke on the document. At the two sizes the suite actually uses the clamp is a no-op
 * (974x583: 100 > 98.33, and 100 > 0; 974x963: 100 > 0, and 100 < 116.25 is the only axis
 * that moves, to 116.25). It starts to bite when the letterbox reaches 100px on either axis,
 * i.e. `boxWidth > (4/3)·boxHeight + 200` or `boxHeight > (4/3)·boxWidth + 200`.
 *
 * `containFit` is called with the DEFAULT document size, which is the same assumption the rest
 * of this module makes and the one the standard line is drawn under. It is a default, not a
 * measurement: a spec working at a different document size must pass its own clip, which is
 * what `waitForCanvasRedraw`'s `clip` option and the export helpers do.
 */
export function canvasRedrawClip(box: BoundingBox): ViewportClip {
  const { offsetX, offsetY } = containFit(box);
  return viewportClip({
    x: box.x + Math.max(CANVAS_REDRAW_CLIP.x, offsetX),
    y: box.y + Math.max(CANVAS_REDRAW_CLIP.y, offsetY),
    width: CANVAS_REDRAW_CLIP.width,
    height: CANVAS_REDRAW_CLIP.height,
  });
}

/**
 * Reads one clipped screenshot and reports whether the pixels the caller cares about
 * are in it. Kept as a predicate so a single poll loop serves every read below.
 */
export type CanvasPixelPredicate = (screenshot: Buffer, mask: DocumentCaptureMask) => Promise<boolean>;

export interface WaitForCanvasPixelsOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Named in the timeout error, e.g. "Canvas did not render red pixels within 10000ms after 101 polls". */
  description?: string;
}

/**
 * Polls a clipped canvas screenshot until `predicate` accepts it, replacing fixed
 * post-draw timeouts: a one-shot screenshot can land before the repaint and make a
 * pixel assertion flaky. Throws with a descriptive message if it never does.
 *
 * `clip` is a branded `[VIEWPORT]` rectangle and is used exactly as given, for all 10 seconds —
 * see the comment inside the loop, which is the difference between what this function re-reads
 * (the window) and what it takes on trust (the box).
 *
 * The single FIXED-CLIP poll loop: every redraw wait below is a specialization of it. Its one
 * sibling is the opt-in `waitForCanvasRelativePixels` below, which shares the timeout and
 * interval constants but carries its own copy of the loop and of the timeout wording (plus a
 * discard note), so a change to either must be made in both.
 */
export async function waitForCanvasPixels(
  page: Page,
  clip: ViewportClip,
  predicate: CanvasPixelPredicate,
  options: WaitForCanvasPixelsOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? CANVAS_REDRAW_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? CANVAS_REDRAW_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let pollCount = 0;

  for (;;) {
    pollCount += 1;
    // What is re-derived every poll is the WINDOW, not the box. `clip` is a by-value
    // argument, so the loop reads the same VIEWPORT rect on every attempt for the whole timeout —
    // `canvas-redraw.unit.test.ts` pins that the identical object reaches `page.screenshot`
    // each time. That is only correct while the region itself has not moved, and making the
    // BOX the caller's to re-measure is the arrangement two specs already use:
    // `erase-fill-eyedropper.spec.ts` threads a freshly measured box through every wait, and
    // `shape-tools.spec.ts` re-derives its clip after each tool switch, because a tool switch
    // is what reflows the rail and so the canvas box with it.
    //
    // So a caller that measured the box, then ran an action that reflowed the workspace, is
    // polling a stale region for the full 10s — and the failure is silent, because the region
    // it photographs is still a region. `onScreenClip` is a no-op when the region is already
    // in view, which is every poll in the current layout. A caller whose region is relative to
    // the canvas opts into `waitForCanvasRelativePixels` instead, which re-derives box and clip
    // together on every poll; this loop's by-value behaviour is unchanged for everyone else.
    const onScreen = await onScreenClip(page, clip);
    try {
      const screenshot = await page.screenshot({ clip: onScreen.clip });
      const canvasBox = await getWorkspaceCanvas(page).boundingBox();
      // A staged document surface can replace the canvas during a screenshot.
      // Discard that capture and retry with the same deadline and pixel predicate.
      if (canvasBox) {
        const mask = await workspaceDocumentPixelMask(page, canvasBox, onScreen.clip);
        if (await predicate(screenshot, mask)) return;
      }
    } finally {
      await onScreen.restore();
    }
    if (Date.now() >= deadline) {
      const pollLabel = pollCount === 1 ? 'poll' : 'polls';
      throw new Error(
        `Canvas did not render ${options.description ?? 'the expected pixels'} within ${timeoutMs}ms after ${pollCount} ${pollLabel}`
      );
    }
    await page.waitForTimeout(pollIntervalMs);
  }
}

/**
 * A canvas-relative region: given the workspace canvas box (`[BOX]` origin, measured now), the
 * `[VIEWPORT]` clip to photograph. `canvasRedrawClip` is one; so is any `(box) => viewportClip(...)`
 * that adds the box origin.
 */
export type CanvasRelativeClip = (box: BoundingBox) => ViewportClip;

/**
 * `[CSS]` px. How far a box edge may differ from its expected position before a capture counts as
 * taken mid-reflow. Not zero: with the window already scrolled, `before + (captured - requested)`
 * and the box the page reports after `onScreenClip`'s scroll are equal only up to float rounding
 * when the clip offset is not exactly representable (contain-fit letterbox offsets rarely are).
 * 1/64 px is far below a visible move and far above that rounding; any layout change of a
 * device pixel or more is still caught.
 */
const BOX_STABILITY_TOLERANCE_CSS_PX = 1 / 64;

/** True when `after` is not `before` moved only by the scroll `onScreenClip` applied to its clip. */
function boxMovedDuringCapture(
  before: BoundingBox,
  after: BoundingBox,
  requested: ViewportClip,
  captured: ViewportClip
): boolean {
  const differs = (actual: number, expected: number) => Math.abs(actual - expected) > BOX_STABILITY_TOLERANCE_CSS_PX;
  return (
    differs(after.x, before.x + (captured.x - requested.x)) ||
    differs(after.y, before.y + (captured.y - requested.y)) ||
    differs(after.width, before.width) ||
    differs(after.height, before.height)
  );
}

/**
 * Opt-in, canvas-relative sibling of `waitForCanvasPixels` (PEWORK-1071). `[BOX]` -> `[VIEWPORT]`
 * on every poll.
 *
 * `waitForCanvasPixels` holds its clip BY VALUE: a caller that measured the box, then ran an
 * action that reflowed the workspace, keeps photographing the old viewport rect while the mask
 * follows the moved document — so the wait can pass on other ink that now sits there, or time out
 * on the stroke that landed in the moved target. This one takes the REGION as a function of the
 * box and, on every poll, in this order:
 *
 * 1. measures the canvas box (none -> nothing is captured on this poll);
 * 2. resolves the clip from that box (`clipForBox` gets a copy);
 * 3. captures it (scrolling it into view if needed, exactly as `waitForCanvasPixels` does);
 * 4. re-measures the box. If it is gone, or it moved other than by that scroll (by more than
 *    `BOX_STABILITY_TOLERANCE_CSS_PX` on any edge or size), the layout changed during the
 *    capture, so the capture is DISCARDED unseen;
 * 5. otherwise hands the predicate the capture and the document mask of that same box and clip.
 *
 * A staged document surface can replace the canvas for a moment, so a missing box is retried
 * like a moved one, as in `waitForCanvasPixels`. So the clip, the pixels and the mask always
 * describe one layout. Timeout, interval and error wording are the shared ones; a timeout says
 * how many captures were discarded and how many polls found no box. Callers whose region is
 * genuinely a fixed viewport rect keep using `waitForCanvasPixels`, unchanged.
 */
export async function waitForCanvasRelativePixels(
  page: Page,
  clipForBox: CanvasRelativeClip,
  predicate: CanvasPixelPredicate,
  options: WaitForCanvasPixelsOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? CANVAS_REDRAW_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? CANVAS_REDRAW_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  const canvas = getWorkspaceCanvas(page);
  let pollCount = 0;
  let discarded = 0;
  let unmeasured = 0;
  // `boundingBox()` waits for a detached canvas, so it carries this wait's own deadline (never less than a second,
  // so the last poll can still measure an attached one). A canvas that stayed away is a missing box.
  const measure = async () => {
    try {
      return await canvas.boundingBox({ timeout: Math.max(1000, deadline - Date.now()) });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') return null;
      throw error;
    }
  };

  for (;;) {
    pollCount += 1;
    const box = await measure();
    if (!box) {
      unmeasured += 1;
    } else {
      const clip = clipForBox({ x: box.x, y: box.y, width: box.width, height: box.height });
      const onScreen = await onScreenClip(page, clip);
      try {
        const screenshot = await page.screenshot({ clip: onScreen.clip });
        const after = await measure();
        if (!after) {
          unmeasured += 1;
        } else if (boxMovedDuringCapture(box, after, clip, onScreen.clip)) {
          discarded += 1;
        } else {
          const mask = await workspaceDocumentPixelMask(page, after, onScreen.clip);
          if (await predicate(screenshot, mask)) return;
        }
      } finally {
        await onScreen.restore();
      }
    }
    if (Date.now() >= deadline) {
      const pollLabel = pollCount === 1 ? 'poll' : 'polls';
      const notes = [
        discarded > 0 &&
          `${discarded} ${discarded === 1 ? 'capture' : 'captures'} discarded because the canvas box moved during capture`,
        unmeasured > 0 && `${unmeasured} ${unmeasured === 1 ? 'poll' : 'polls'} found no measurable canvas box`,
      ].filter(Boolean);
      const note = notes.length > 0 ? ` (${notes.join('; ')})` : '';
      throw new Error(
        `Canvas did not render ${options.description ?? 'the expected pixels'} within ${timeoutMs}ms after ${pollCount} ${pollLabel}${note}`
      );
    }
    await page.waitForTimeout(pollIntervalMs);
  }
}

/**
 * Replaces fixed post-draw timeouts: polls a clipped canvas screenshot until the
 * stroke reaches the backing store, then returns. Throws if it never renders.
 * Dark-pixel special case of `waitForCanvasPixels`, so specs can keep calling it.
 *
 * `box` is `[BOX]` and is read only to derive the DEFAULT clip, which comes out `[VIEWPORT]`; an
 * explicit `options.clip` is `[VIEWPORT]` and is used as given. So the two arguments of one call are
 * in different spaces, and that is deliberate — see `canvasRedrawClip` for what happens when a
 * caller supplies the box-relative numbers instead.
 */
export async function waitForCanvasRedraw(
  page: Page,
  box: BoundingBox,
  options: { clip?: ViewportClipOptions; timeoutMs?: number; pollIntervalMs?: number } = {}
): Promise<void> {
  await waitForCanvasPixels(page, buildClip(options.clip, canvasRedrawClip(box)), hasDarkPixels, {
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    description: 'dark pixels',
  });
}

/**
 * The bounding box of the dark pixels in a capture. `[IMAGE]`, whole pixels, inclusive.
 *
 * `width`/`height` are the ink's span and `imageWidth`/`imageHeight` are the CAPTURE's size —
 * two different numbers under two different names, because a caller converting to CSS needs
 * the second and a caller comparing two marks needs the first. `screenshotBoundsToCss` takes
 * the four edges plus the image size for exactly this.
 */
export async function getDarkPixelBounds(
  screenshot: Buffer | ImageDataResult,
  mask: PixelMask
): Promise<{
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
} | null> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const bounds = await scanPixelsForBounds(
    imageData,
    (r, g, b, a) =>
      a !== 0 &&
      r < STROKE_ANALYSIS.DARK_THRESHOLD &&
      g < STROKE_ANALYSIS.DARK_THRESHOLD &&
      b < STROKE_ANALYSIS.DARK_THRESHOLD,
    mask
  );

  if (!bounds.found) return null;

  return {
    left: bounds.left,
    top: bounds.top,
    right: bounds.right,
    bottom: bounds.bottom,
    width: bounds.right - bounds.left + 1,
    height: bounds.bottom - bounds.top + 1,
    imageWidth: imageData.width,
    imageHeight: imageData.height,
  };
}

/**
 * A classification of one captured stroke, and the two measurements it was made from.
 *
 * MIXED SPACES, and the field docs say which. `type` and `segments` are dimensionless counts.
 * `verticalSpread` and `pixelCount` are `[IMAGE]` — capture pixels, so a 2x capture reports
 * twice the pixels of the same physical stroke at the same CSS size.
 */
export interface StrokeAnalysis {
  type: 'solid' | 'dashed' | 'spray';
  segments: number;
  /**
   * Height of the stroke's occupied rows in CAPTURE pixels, not CSS pixels. The
   * classification is scale-corrected; this raw measurement is not, so it still doubles on
   * a 2x host. A caller that wants a resolution-independent figure divides it by the
   * capture scale, which is `imageWidth / region.width` for the call it just made.
   */
  verticalSpread: number;
  /** Stroke pixels in the capture: a raw image count, so it scales with the capture's area. */
  pixelCount: number;
}

export interface StrokeAnalysisOptions {
  /** The capture is from the Spray tool, whose opacity and colour can produce mid-tone ink. */
  tool?: 'spray';
}

/**
 * The bounding box of the selection handles in a capture. `[IMAGE]`, whole pixels, inclusive;
 * `centerX`/`centerY` are the ROUNDED midpoint of that box and are therefore the same space,
 * not a CSS coordinate. `imageWidth`/`imageHeight` are the capture's size, as in
 * `getDarkPixelBounds`, and for the same reason.
 */
export interface SelectionBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  imageWidth: number;
  imageHeight: number;
  centerX: number;
  centerY: number;
}

/**
 * Detects the selection's blue resize handles in a capture. `[IMAGE]` in, `[IMAGE]` out.
 *
 * The default thresholds are tuned for the app's selection colour RGB ≈ (0, 120, 255):
 * - redMax: 80 (low red)
 * - greenMin: 80 (medium green)
 * - blueMin: 180 (high blue)
 *
 * Passing `colorThresholds` overrides all three; the returned box is in the CAPTURE's space
 * either way, because the thresholds are compared against capture pixels and nothing here
 * knows the capture's CSS size. `screenshotBoundsToCss` is the conversion.
 */
export async function getSelectionBounds(
  screenshot: Buffer | ImageDataResult,
  colorThresholds?: { redMax: number; greenMin: number; blueMin: number }
): Promise<SelectionBounds | null> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const redMax = colorThresholds?.redMax ?? STROKE_ANALYSIS.SELECTION_RED_MAX;
  const greenMin = colorThresholds?.greenMin ?? STROKE_ANALYSIS.SELECTION_GREEN_MIN;
  const blueMin = colorThresholds?.blueMin ?? STROKE_ANALYSIS.SELECTION_BLUE_MIN;

  const bounds = await scanPixelsForBounds(
    imageData,
    (r, g, b, a) => a !== 0 && r <= redMax && g >= greenMin && b >= blueMin
  );

  if (!bounds.found) return null;

  return {
    left: bounds.left,
    top: bounds.top,
    right: bounds.right,
    bottom: bounds.bottom,
    imageWidth: imageData.width,
    imageHeight: imageData.height,
    centerX: Math.round((bounds.left + bounds.right) / 2),
    centerY: Math.round((bounds.top + bounds.bottom) / 2),
  };
}

/**
 * Averages the stored RGB of nontransparent pixels within `radius` of the point, ignoring
 * near-white ones when `ignoreNearWhite` is set. Alpha zero means absent; other alpha values
 * contribute in proportion to alpha. RGB is not composited because this helper has no backdrop.
 * Returns null when the point is outside the image or every sampled pixel was skipped.
 * `[IMAGE]` throughout — the point, radius and returned channels are in capture pixels; `radius`
 * is NOT in CSS.
 *
 * `radius` is a sampling window, so it is clamped to 0 rather than rejected: a negative
 * window used to select no pixels at all, which reads as "nothing at this point" — a
 * legitimate miss — rather than as the misconfigured constant it is. A clamped radius
 * samples only the centre pixel.
 *
 * A non-finite radius throws before image decoding or sampling. The sampling window is
 * clipped to the image, so even a very large finite radius visits each pixel at most once.
 */
export async function getColorAtPoint(
  screenshot: Buffer | ImageDataResult,
  pointX: number,
  pointY: number,
  radius: number = STROKE_ANALYSIS.COLOR_SAMPLE_RADIUS,
  options?: { ignoreNearWhite?: boolean; nearWhiteThreshold?: number }
): Promise<{ red: number; green: number; blue: number } | null> {
  if (!Number.isFinite(radius)) {
    throw new RangeError(`getColorAtPoint: radius must be finite; received ${radius}`);
  }

  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const { width, height, data } = imageData;

  // Rejected rather than truncated, and this is the deliberate opposite of the radius clamp
  // below. A coordinate is an ADDRESS, and a fractional one puts the sample window off the
  // pixel grid: `index` below is `(y * width + x) * 4`, so a `.5` that cancels against the
  // `* 4` reads a real pixel that is not the one asked for, a `.25` reads a green or blue
  // channel where a red or an alpha was expected, and a `.1` reads `undefined` at all -
  // and `undefined === 0` is false, so the transparent-pixel skip never fires. Each of
  // those returns a non-null colour where the contract says null means "nothing at this
  // point", and each is a colour at a pixel the caller never named. Truncating would return
  // the same three answers one pixel along, so it hides the defect rather than closing it,
  // and it would bury the caller's own arithmetic - a divide, a `cssPointToImage` result -
  // that produced a coordinate no pixel has. A radius is a window rather than an address,
  // which is why clamping one is right and truncating the other is not.
  if (!Number.isInteger(pointX) || !Number.isInteger(pointY)) return null;

  if (pointX < 0 || pointX >= width || pointY < 0 || pointY >= height) return null;

  let weightSum = 0;
  let redSum = 0;
  let greenSum = 0;
  let blueSum = 0;
  const sampleRadius = Math.max(0, radius);
  const minX = Math.max(0, Math.ceil(pointX - sampleRadius));
  const maxX = Math.min(width - 1, Math.floor(pointX + sampleRadius));
  const minY = Math.max(0, Math.ceil(pointY - sampleRadius));
  const maxY = Math.min(height - 1, Math.floor(pointY + sampleRadius));
  const nearWhiteThreshold = options?.nearWhiteThreshold ?? STROKE_ANALYSIS.NEAR_WHITE_THRESHOLD;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const index = (y * width + x) * 4;
      const red = data[index];
      const green = data[index + 1];
      const blue = data[index + 2];
      const alpha = data[index + 3];
      if (alpha === 0) continue;
      if (
        options?.ignoreNearWhite &&
        red > nearWhiteThreshold &&
        green > nearWhiteThreshold &&
        blue > nearWhiteThreshold
      )
        continue;
      const weight = alpha / 255;
      redSum += red * weight;
      greenSum += green * weight;
      blueSum += blue * weight;
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  return {
    red: Math.round(redSum / weightSum),
    green: Math.round(greenSum / weightSum),
    blue: Math.round(blueSum / weightSum),
  };
}

/**
 * The CSS-pixel size of the region a capture was asked for, which is what makes the
 * capture's scale derivable without assuming anything about the host.
 *
 * `captureCanvasScreenshot` explicitly requests `page.screenshot({ scale: 'device' })`.
 * A CSS region therefore need not be a CSS-resolution image, and its scale can vary with
 * the browser context. The caller knows the CSS size it asked for and the decoded image
 * knows its own pixel size, so `imageWidth / region.width` and
 * `imageHeight / region.height` are the scales: measured rather than declared. The region
 * is required because the classifier must never quietly classify a 2x capture against
 * thresholds authored for 1x.
 */
export interface CaptureRegion {
  /** `[CSS]` — pixel width of the clip the caller passed to the capture API. */
  width: number;
  /** `[CSS]` — pixel height of the same clip. */
  height: number;
  /** Spatial mask for the exact capture. Omission uses the whole capture, and null selects no pixels. */
  mask?: PixelMask;
}

/**
 * Device pixels per CSS pixel on each axis of a capture of `region`, from the decoded
 * image's own dimensions.
 *
 * The two axes are returned separately because the two measurements taken below live on
 * different ones: `verticalSpread` counts ROWS and the gap between occupied columns counts
 * COLUMNS, so spending one scalar on both scales the row measurement by the column axis.
 *
 * On a faithful capture the axes are equal — `expectFaithfulCaptureOf` in
 * `cdp-helpers.spec.ts` pins that for the helper, which calls Playwright with
 * `scale: 'device'`. Fractional clip dimensions can still round each image axis
 * independently, so both axes are measured separately.
 *
 * So "no current call site is affected" is a fact about the call sites, not a guarantee from
 * the helper, and the two have to be checked separately. `adjustments.spec.ts` passes a
 * 260x80 clip, whose axes stay equal at any integral scale. `shape-tools.spec.ts` passes a
 * clip built from a `containFit` float, which is fractional in general: at a 974x583 canvas
 * box its 20-CSS-px-tall capture comes back 2.2% short on the row axis, against a row
 * measurement of one or two pixels and a threshold near 30 — real, and far too small to
 * cross. That is a measurement of the present call sites, not a bound on future ones, and
 * `__tests__/canvas-stroke-analysis.unit.test.ts` carries the rule at a divergence no real
 * capture produces for exactly that reason.
 */
function captureScale(imageWidth: number, imageHeight: number, region: CaptureRegion): { x: number; y: number } {
  if (
    !(region.width > 0) ||
    !(region.height > 0) ||
    !Number.isFinite(region.width) ||
    !Number.isFinite(region.height)
  ) {
    throw new Error(
      `getStrokeAnalysis: the captured region needs a positive CSS size to derive the capture scale from, got ${region.width}x${region.height}`
    );
  }
  return { x: imageWidth / region.width, y: imageHeight / region.height };
}

/**
 * Classifies a captured stroke as a solid line, a dashed one or a spray. `[IMAGE]` capture in,
 * `[CSS]` region alongside it; `null` when the capture carries no stroke.
 *
 * Pixels outside the fitted document are excluded using `region.mask` before color
 * classification. Geometry handles the dark theme's `#000` gaps and antialiased checkerboard
 * edges, whose pixel values can also be real document ink. Within the document, near-white
 * pixels are ignored; dark pixels and low-saturation bright pixels classify as ink. When the
 * caller identifies the captured tool as Spray, any non-background pixel is accepted.
 *
 * `region` is the CSS-pixel size of the clip the capture was taken over, and it is what
 * makes the classification independent of the host's pixel density. The thresholds in
 * `STROKE_ANALYSIS` are authored in CSS pixels; the measurements below are taken in the
 * capture's own pixels, so each threshold is multiplied by the capture scale of ITS OWN axis
 * before the comparison — the row measurement by the row scale, the column gap by the
 * column scale. Without that, the same physical stroke measured at 2x carries twice the
 * vertical spread and twice the gaps against thresholds that did not move: a pen stroke's
 * antialiased edge clears SPRAY_VERTICAL_SPREAD_THRESHOLD and reads as a spray, and a
 * 3-CSS-px antialiasing bridge becomes 6 device columns, clears PEN_GAP_THRESHOLD, and
 * splits one solid stroke into two segments.
 *
 * THROWS when `region` is not a positive, finite CSS size — a zero or unmeasurable clip
 * carries no scale, and classifying against a fabricated one is the failure this argument
 * exists to prevent. `null` means "no stroke in this capture"; a rejection means the CAPTURE
 * was not measurable, which is a different fault and fails the test rather than retrying it.
 * Every poll call site must therefore pass a region it can vouch for: `pen-types.spec.ts`
 * builds its clip from compile-time constants for exactly that reason.
 */
export async function getStrokeAnalysis(
  screenshot: Buffer | ImageDataResult,
  region: CaptureRegion,
  options: StrokeAnalysisOptions = {}
): Promise<StrokeAnalysis | null> {
  const imageData = isBuffer(screenshot) ? await loadImageData(screenshot) : screenshot;
  const { width, height, data } = imageData;
  const scale = captureScale(width, height, region);
  const scanRegion = imageBoundsForMask(imageData, region.mask === undefined ? WHOLE_CAPTURE : region.mask);
  if (!scanRegion) return null;

  const occupiedColumns = new Set<number>();
  let top = height;
  let bottom = -1;
  let left = width;
  let right = -1;
  let darkCount = 0;
  let sprayCount = 0;

  for (let y = scanRegion.top; y <= scanRegion.bottom; y++) {
    for (let x = scanRegion.left; x <= scanRegion.right; x++) {
      const index = (y * width + x) * 4;
      const r = data[index];
      const g = data[index + 1];
      const b = data[index + 2];
      const a = data[index + 3];
      if (a === 0) continue;

      const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
      const saturation = Math.max(r, g, b) - Math.min(r, g, b);

      const isDark =
        r < STROKE_ANALYSIS.DARK_THRESHOLD && g < STROKE_ANALYSIS.DARK_THRESHOLD && b < STROKE_ANALYSIS.DARK_THRESHOLD;
      // Exclude pure white background (255,255,255) and near-white
      const isNearWhite =
        r > STROKE_ANALYSIS.NEAR_WHITE_THRESHOLD &&
        g > STROKE_ANALYSIS.NEAR_WHITE_THRESHOLD &&
        b > STROKE_ANALYSIS.NEAR_WHITE_THRESHOLD;
      const isSpray =
        !isDark &&
        !isNearWhite &&
        (options.tool === 'spray' ||
          (luminance > STROKE_ANALYSIS.SPRAY_LUMINANCE_THRESHOLD &&
            saturation < STROKE_ANALYSIS.SPRAY_SATURATION_THRESHOLD));

      if (isDark || isSpray) {
        occupiedColumns.add(x);
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
        if (isDark) darkCount++;
        if (isSpray) sprayCount++;
      }
    }
  }

  if (occupiedColumns.size === 0 || bottom < 0) {
    return null;
  }

  const verticalSpread = bottom - top + 1;
  const columns = [...occupiedColumns].sort((a, b) => a - b);
  // ROWS against the row scale, COLUMNS against the column scale. See `captureScale`: on a
  // faithful capture the two scales are equal, so this is indistinguishable from spending
  // one scalar on both — and is distinguishable on the captures that are not faithful.
  const isSpray = verticalSpread > STROKE_ANALYSIS.SPRAY_VERTICAL_SPREAD_THRESHOLD * scale.y;
  const gapThreshold = (isSpray ? STROKE_ANALYSIS.SPRAY_GAP_THRESHOLD : STROKE_ANALYSIS.PEN_GAP_THRESHOLD) * scale.x;
  // Seeded from the first occupied column, which is occupied by definition: the loop above
  // returned null unless there was at least one. The previous `segments = 0; prev = -10`
  // counted the first column as a segment only while `col - prev > gapThreshold`, i.e. only
  // while the threshold stayed below `firstColumn + 10`, so raising PEN_GAP_THRESHOLD to 10
  // reported ZERO segments for a stroke that starts at the first column and, because `type`
  // tests `segments > 1`, returned the self-inconsistent `{ type: 'solid', segments: 0 }`. A
  // bound nothing stated, guaranteed only by a hand-maintained constant table.
  let segments = 1;
  let prev = columns[0];
  for (const col of columns) {
    if (col - prev > gapThreshold) segments++;
    prev = col;
  }

  // Spray: large vertical spread in clip (fills most of clip height)
  // Pen/Dashed: small vertical spread (~3-5px)
  const type = isSpray ? 'spray' : segments > 1 ? 'dashed' : 'solid';

  return { type, segments, verticalSpread: bottom - top + 1, pixelCount: darkCount + sprayCount };
}

/**
 * Where a mark's ink sits, and how much of it there is. `[IMAGE]`, using the pixel-centre
 * convention: the centre of the pixel at index `i` is `i + 0.5`, so an ink centroid of `78.5`
 * means half the ink above the 78th row's midpoint. Every field is ink-WEIGHTED, so
 * anti-aliased edge pixels contribute in proportion to how much ink they carry and the centroid
 * moves sub-pixel-accurately with the mark. `imageWidth`/`imageHeight` are the IMAGE's size,
 * which is also what makes a capture at 2x and the same capture at 1x comparable.
 */
export interface InkProfile {
  imageWidth: number;
  imageHeight: number;
  /** Total ink: the sum of the per-pixel weights. Zero means "no ink at all". */
  ink: number;
  /** Number of pixels carrying any ink. */
  pixelCount: number;
  /** Ink-weighted mean column and row, in image pixels. */
  centroidX: number;
  centroidY: number;
  /** Ink-weighted standard deviation per axis: the mark's spread, independent of where it sits. */
  spreadX: number;
  spreadY: number;
  /** Inclusive bounds of the columns and rows carrying any ink. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Luma below which a pixel is paper rather than ink. 8-bit luma, so no coordinate space.
 *
 * Eight of 255, and the reason is measured, not chosen: on the committed export baselines
 * the paper is EXACTLY 255.0 in every format, so a floor of 0 would admit no background at
 * all — but the lossy formats ring around a black-on-white edge, and a floor of 0 lets
 * JPEG's ringing widen the ink's column bounds from the `118..292` that every format
 * agrees on to `112..295`. A floor of 8 trims that and nothing else: on `drawing.png` it
 * moves the centroid by 0.013 document pixels, well inside every tolerance below.
 */
export const INK_LUMA_FLOOR = 8;

/**
 * Measure a mark's ink geometry, sub-pixel. `[IMAGE]` in, `[IMAGE]` out.
 *
 * THE POINT. `compareScreenshots` counts differing pixels against a budget, and for a long
 * horizontal stroke that budget is wildly asymmetric: shifting a 174x11 band one pixel
 * sideways relights only the two round caps, so on the committed baseline a 1.0-document-pixel
 * horizontal shift produces 88 diff pixels and PASSES the 100-pixel budget, while the same
 * shift vertically produces 741 and fails. The oracle was therefore about 110x looser on the
 * one axis a sidebar-width change, a DPR change or a rounding difference actually moves —
 * the horizontal one. A measured centroid has no such blind spot: it tracks a horizontal
 * shift of 1.0 document pixels to within 1e-6, and it costs no committed baseline.
 *
 * The weight is `INK_LUMA_FLOOR`-relative darkness against the 255 paper, which is the right
 * model for ink on paper: it needs no knowledge of what colour the mark is, it is immune to
 * a background that drifts off pure white, and it stays continuous, so it does not quantise
 * the centroid the way a hard threshold would.
 *
 * Returns `null` when the image carries no ink at all, which is a legitimate answer (a blank
 * export) and must not be read as "the mark was not found".
 *
 * `INK_LUMA_FLOOR` is the only floor, and it used to be a parameter. `options.floor` was dead
 * from the day it was written: no caller in `e2e/` passed it, so every measurement the export
 * oracle has ever made went through `INK_LUMA_FLOOR` regardless, and a second place to set it
 * was a second place for two numbers to disagree. It is deleted rather than kept as an unused
 * knob, because its whole justification was the docstring claim about JPEG ringing, and that
 * claim is about the EXPORT formats — which `e2e/export/helpers.ts` decodes and hands here —
 * not about the callers this helper had.
 */
export async function measureInk(image: Buffer | ImageDataResult): Promise<InkProfile | null> {
  const imageData = isBuffer(image) ? await loadImageData(image) : image;
  const { width, height, data } = imageData;
  const paper = 255 - INK_LUMA_FLOOR;

  let ink = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  let pixelCount = 0;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const alpha = data[index + 3];
      if (alpha === 0) continue;
      const luma = 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
      // Scaled by alpha so a mark on a transparent background weighs the same as on paper.
      const weight = ((paper - luma) * alpha) / 255;
      if (weight <= 0) continue;

      const centerX = x + 0.5;
      const centerY = y + 0.5;
      ink += weight;
      sumX += weight * centerX;
      sumY += weight * centerY;
      sumXX += weight * centerX * centerX;
      sumYY += weight * centerY * centerY;
      pixelCount += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }

  if (ink === 0) return null;

  const centroidX = sumX / ink;
  const centroidY = sumY / ink;
  return {
    imageWidth: width,
    imageHeight: height,
    ink,
    pixelCount,
    centroidX,
    centroidY,
    spreadX: Math.sqrt(Math.max(0, sumXX / ink - centroidX * centroidX)),
    spreadY: Math.sqrt(Math.max(0, sumYY / ink - centroidY * centroidY)),
    left,
    top,
    right,
    bottom,
  };
}

/** `[IMAGE]` — `right - left + 1`: the width of the ink's column span, in whole image pixels. */
export function inkWidth(profile: InkProfile): number {
  return profile.right - profile.left + 1;
}

/** `[IMAGE]` — `bottom - top + 1`: the height of the ink's row span, in whole image pixels. */
export function inkHeight(profile: InkProfile): number {
  return profile.bottom - profile.top + 1;
}
