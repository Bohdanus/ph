import type { BitmapSource, Point, Pos, Selection, Size } from '../contexts/general-types.ts';
import { MAX_RASTER_FILTER_PIXELS } from '../util/raster-filter-limit.ts';
import { createSelectionRegionMask, type SelectionProcessorSnapshot } from '../util/selection.ts';
import type { ToolResult } from './toolProcessors.ts';

/**
 * The Move tool dragged inside an active selection (PEWORK-1308): the selected pixels of one raster
 * layer move and leave transparency behind, and the selection outline moves with them. One history
 * entry carries both, so undo, redo and replay cannot separate the pixels from their outline.
 *
 * It is recorded under the Move tool's own name, `reposition`, with this record in place of `move`
 * or `resize`; `commitKindForArgs` reads that and commits it as a raster edit.
 */
export type SelectionMove = {
  /** The selection whose outline follows the pixels. */
  selectionId: string;
  /** The selection at press, in the staged raster's local pixels. */
  selection: SelectionProcessorSnapshot;
  /** Whole pixels, so moved pixels are copied and never resampled. */
  delta: Point;
  /** Where the staged raster sits in the document. The layer grows from here when pixels leave it. */
  layerBounds: Pos;
  /** Where the outline ends up, in document coordinates. Absolute, so applying it twice is harmless. */
  outlineOrigin: Point;
};

/** The largest layer a selection move stages or grows to: the same limit as the other whole-layer raster commands. */
export const MAX_SELECTION_MOVE_PIXELS = MAX_RASTER_FILTER_PIXELS;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The selection move in a tool's args, or `null` for every other edit, whole-layer moves included. */
export const readSelectionMove = (args: unknown): SelectionMove | null =>
  isRecord(args) && args.toolName === 'reposition' && isRecord(args.selectionMove)
    ? (args.selectionMove as unknown as SelectionMove)
    : null;

/** Throws for a stored selection move that cannot be replayed. Args without one pass. */
export const validateSelectionMoveArgs = (args: unknown): void => {
  const move = readSelectionMove(args);
  if (!move) return;
  const { delta, layerBounds, outlineOrigin, selection } = move;
  const valid =
    typeof move.selectionId === 'string' &&
    Number.isSafeInteger(delta?.x) &&
    Number.isSafeInteger(delta?.y) &&
    [layerBounds?.x, layerBounds?.y, layerBounds?.width, layerBounds?.height].every(Number.isFinite) &&
    [outlineOrigin?.x, outlineOrigin?.y].every(Number.isFinite) &&
    Array.isArray(selection?.points) &&
    Number.isFinite(selection.featherRadius) &&
    typeof selection.antiAlias === 'boolean';
  if (!valid) throw new TypeError('A selection move carries malformed arguments');
};

/** The selections after `args` is applied: the moved one at its new origin, or the same array. */
export function selectionsAfterToolArgs<T extends readonly Selection[] | undefined>(selections: T, args: unknown): T {
  const move = readSelectionMove(args);
  if (!move || !selections?.some(({ id }) => id === move.selectionId)) return selections;
  return selections.map((selection) =>
    selection.id === move.selectionId
      ? { ...selection, pos: { ...selection.pos, x: move.outlineOrigin.x, y: move.outlineOrigin.y } }
      : selection
  ) as readonly Selection[] as T;
}

/** The two halves of the selected area, cut once from the source and placed at any offset. */
export type SelectionLift = Readonly<{
  region: Pos;
  /** The region with the selected share of each pixel's alpha removed. */
  rest: ImageData;
  moved: OffscreenCanvas;
  /** Where `moved` came from: the selected pixels that are not fully transparent. */
  box: Pos;
}>;

const context2d = (canvas: OffscreenCanvas, options?: CanvasRenderingContext2DSettings) => {
  const ctx = canvas.getContext('2d', options);
  if (!ctx) throw new Error('Moving selected pixels requires a 2D canvas context');
  return ctx;
};

/**
 * Cut the selected pixels out of `bitmap` without changing it, or `null` when the selection covers
 * no visible pixel. A partly selected pixel is divided: the alpha that moves and the alpha that
 * stays always add up to the original.
 */
export function liftSelectionPixels(
  bitmap: BitmapSource,
  size: Size,
  selection: SelectionProcessorSnapshot
): SelectionLift | null {
  const mask = createSelectionRegionMask(selection, size);
  if (!mask) return null;
  const { bounds: region, alpha } = mask;

  const ctx = context2d(new OffscreenCanvas(region.width, region.height), { willReadFrequently: true });
  ctx.drawImage(bitmap, -region.x, -region.y, size.width, size.height);
  const rest = ctx.getImageData(0, 0, region.width, region.height);
  const movedAlpha = new Uint8Array(alpha.length);
  let left = region.width;
  let top = region.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0, pixel = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1, pixel += 1) {
      const share = Math.round((rest.data[pixel * 4 + 3] * alpha[pixel]) / 255);
      if (share === 0) continue;
      movedAlpha[pixel] = share;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0) return null;

  const box = { x: region.x + left, y: region.y + top, width: right - left + 1, height: bottom - top + 1 };
  const moved = new OffscreenCanvas(box.width, box.height);
  const movedContext = context2d(moved);
  const pixels = movedContext.createImageData(box.width, box.height);
  for (let y = 0; y < box.height; y += 1) {
    for (let x = 0; x < box.width; x += 1) {
      const pixel = (top + y) * region.width + left + x;
      const share = movedAlpha[pixel];
      if (share === 0) continue;
      const from = pixel * 4;
      const to = (y * box.width + x) * 4;
      pixels.data[to] = rest.data[from];
      pixels.data[to + 1] = rest.data[from + 1];
      pixels.data[to + 2] = rest.data[from + 2];
      pixels.data[to + 3] = share;
      const kept = rest.data[from + 3] - share;
      if (kept === 0) rest.data.fill(0, from, from + 4);
      else rest.data[from + 3] = kept;
    }
  }
  movedContext.putImageData(pixels, 0, 0);
  return { region, rest, moved, box };
}

/**
 * Draw the lifted pixels at `delta` over what they left behind. Pixels that land outside the layer
 * grow it, inside the document or not, so moving them away and back loses nothing.
 */
export function placeSelectionLift(
  bitmap: BitmapSource,
  size: Size,
  { region, rest, moved, box }: SelectionLift,
  { delta, layerBounds }: Pick<SelectionMove, 'delta' | 'layerBounds'>
): ToolResult {
  const targetX = box.x + delta.x;
  const targetY = box.y + delta.y;
  const left = Math.min(0, targetX);
  const top = Math.min(0, targetY);
  const width = Math.max(size.width, targetX + box.width) - left;
  const height = Math.max(size.height, targetY + box.height) - top;
  if (!Number.isSafeInteger(width * height) || width * height > MAX_SELECTION_MOVE_PIXELS) {
    throw new RangeError(
      `Moving the selected pixels there needs a ${width}x${height} layer. Maximum is ${MAX_SELECTION_MOVE_PIXELS} pixels.`
    );
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = context2d(canvas);
  ctx.drawImage(bitmap, -left, -top, size.width, size.height);
  ctx.putImageData(rest, region.x - left, region.y - top);
  ctx.drawImage(moved, targetX - left, targetY - top);
  if (width === size.width && height === size.height) return [canvas];

  return [
    canvas,
    {
      x: layerBounds.x + left,
      y: layerBounds.y + top,
      // Added to the logical size, which can be a fraction smaller than its whole-pixel raster.
      width: layerBounds.width + width - size.width,
      height: layerBounds.height + height - size.height,
    },
  ];
}

/**
 * Move the selected pixels of `bitmap`. `liftOnce` lets a live preview reuse one cut for the whole
 * drag; a commit and a replay never pass it. A replay whose earlier entries were disabled can find
 * nothing selected, which changes nothing rather than failing the navigation.
 */
export function moveSelectionPixels(
  { bitmap, size, liftOnce }: { bitmap: BitmapSource; size: Size; liftOnce?: LiftOnce },
  move: SelectionMove
): ToolResult {
  const cut = () => liftSelectionPixels(bitmap, size, move.selection);
  const lift = liftOnce ? liftOnce(move.selection, cut) : cut();
  return lift ? placeSelectionLift(bitmap, size, lift, move) : [bitmap];
}

export type LiftOnce = (selection: SelectionProcessorSnapshot, cut: () => SelectionLift | null) => SelectionLift | null;
