/**
 * PEWORK-158 (ADR 0010): Select Background = the inverse of ONE accepted foreground coverage, inside the document.
 *
 *   background(p) = 255 - foreground(p)   for every document pixel p, exact for all 256 values, never thresholded.
 *
 * - A document pixel the foreground does not cover (outside its positioned extent, for example outside the analysis
 *   crop) has foreground 0 and therefore background 255.
 * - Foreground outside the document rectangle is clipped away: a selection never leaves the canvas.
 * - Transparent-area rule (decision D3): with the document alpha, `background = 255 - min(foreground, alpha)`. A
 *   subject cannot be more present than the pixel itself: alpha 0 is fully background whatever the predictor said
 *   (it saw undefined RGB there), alpha 255 is the pure inversion, and the rule is continuous in between (no jump
 *   from alpha 0 to alpha 1). Transparent pixels are therefore selectable as background. Contract: the caller MUST
 *   pass `documentAlpha` whenever the analysed layer has any non-opaque pixel; without it the result is the pure
 *   inversion.
 * - Nothing here mutates pixels, layers or the foreground; the result is a fresh document-sized coverage.
 *
 * `invertCoverage` is a deliberately tiny local stand-in for the selection algebra of PEWORK-103 (not landed). When it
 * lands, replace this one function and keep the tests: that is the whole seam.
 *
 * `toBinarySelection` is the explicit, LOSSY step to today's binary `RasterSelectionMask` for Apply: coverage >=
 * threshold (default 128) is selected, everything else is not. Fractional edges are lost there and only there; the
 * soft coverage travels next to it (`softMask`) until PH-19 soft-mask storage exists.
 */
import type { PositionedRasterSelectionMask } from '../../../../contexts/general-types.ts';
import { encodeRasterSelectionMask, isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import { readOnce, typedArrayKind, typedArrayLengthOf, validateForegroundCoverage } from './foreground.ts';
import { validateDocumentRect } from './geometry.ts';
import { DEFAULT_BINARY_THRESHOLD, accept, refuse, type BackgroundCoverage, type SemanticResult } from './types.ts';

/** PEWORK-103 seam: the complement of one 8-bit coverage value. */
export const invertCoverage = (value: number): number => 255 - value;

export type SelectBackgroundOptions = Readonly<{
  /** Document alpha (`width * height` bytes, row-major); background = 255 - min(fg, alpha) (D3). */
  documentAlpha?: Uint8Array;
}>;

/** Derive the background coverage of the document from one foreground coverage. Never throws. */
export function selectBackground(
  foreground: unknown,
  docRect: unknown,
  options: SelectBackgroundOptions = {}
): SemanticResult<BackgroundCoverage> {
  const fg = validateForegroundCoverage(foreground);
  if (!fg.ok) return fg;
  const doc = validateDocumentRect(docRect);
  if (!doc.ok) return doc;
  const { width, height } = doc.value;
  const { x: fx, y: fy, width: fw, height: fh, data: fdata } = fg.value;

  const x0 = Math.max(0, fx);
  const y0 = Math.max(0, fy);
  const x1 = Math.min(width, fx + fw);
  const y1 = Math.min(height, fy + fh);
  if (x0 >= x1 || y0 >= y1) return refuse('size-mismatch', 'foreground-outside-document');

  let alpha: Uint8Array | null = null;
  let documentAlpha: unknown;
  try {
    documentAlpha = (options as { documentAlpha?: unknown }).documentAlpha;
  } catch {
    return refuse('malformed', 'options');
  }
  if (documentAlpha !== undefined) {
    if (typedArrayKind(documentAlpha) !== 'Uint8Array' || typedArrayLengthOf(documentAlpha) !== width * height) {
      return refuse('malformed', 'document-alpha');
    }
    alpha = new Uint8Array(documentAlpha as Uint8Array);
  }

  const out = new Uint8Array(width * height);
  // Uncovered document pixels: foreground 0, so background is invertCoverage(0).
  out.fill(invertCoverage(0));
  for (let y = y0; y < y1; y += 1) {
    const fgRow = (y - fy) * fw - fx;
    const row = y * width;
    for (let x = x0; x < x1; x += 1) {
      const f = fdata[fgRow + x]!;
      out[row + x] = invertCoverage(alpha ? Math.min(f, alpha[row + x]!) : f);
    }
  }
  return accept(Object.freeze({ role: 'background' as const, x: 0, y: 0, width, height, data: out }));
}

/**
 * The explicit, lossy threshold to the existing binary selection mask (coverage >= threshold is selected), cropped to
 * its selected bounds by `encodeRasterSelectionMask` and positioned in document space. Threshold is an integer
 * 1..255. Never throws.
 */
export function toBinarySelection(
  coverage: BackgroundCoverage,
  threshold: number = DEFAULT_BINARY_THRESHOLD
): SemanticResult<PositionedRasterSelectionMask> {
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 255) return refuse('malformed', 'threshold');
  const read = readOnce(coverage, ['x', 'y', 'width', 'height', 'data']);
  if (!read) return refuse('malformed', 'coverage');
  const { x: cx, y: cy, width, height, data } = read;
  if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) return refuse('malformed', 'coverage');
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return refuse('malformed', 'coverage');
  }
  if (!isRasterSelectionSizeWithinBudget(width, height)) return refuse('too-large', 'coverage');
  if (typedArrayKind(data) !== 'Uint8Array' || typedArrayLengthOf(data) !== width * height) {
    return refuse('malformed', 'coverage');
  }
  const binary = new Uint8Array(width * height);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if ((data as Uint8Array)[i]! >= threshold) {
        binary[i] = 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return refuse('empty-selection', 'below-threshold');
  const bounds = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  const mask = encodeRasterSelectionMask(binary, width, height, bounds);
  if (!mask) return refuse('malformed', 'encode');
  return accept(Object.freeze({ ...mask, x: (cx as number) + minX, y: (cy as number) + minY }));
}
