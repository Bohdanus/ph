import type { BitmapSource, Point, Pos, Selection, Size } from '../contexts/general-types.ts';
import { MAX_RASTER_FILTER_PIXELS } from '../util/raster-filter-limit.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { createSelectionRegionMask, type SelectionProcessorSnapshot } from '../util/selection.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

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

/**
 * The pixels to edit and the logical `size` they cover. The raster is the layer's full-resolution
 * backing when it has one (drawn strokes, scaled-down photos): cutting the logical copy instead
 * leaves behind the detail that copy does not show.
 */
export type SelectionMoveSource = { raster: BitmapSource; size: Size };

/** The two halves of the selected area in raster pixels, cut once and placed at any offset. */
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

/** Raster pixels per logical pixel on each axis. */
const rasterScale = ({ raster, size }: SelectionMoveSource): Point => ({
  x: raster.width / size.width,
  y: raster.height / size.height,
});

/** The share of a pixel's alpha that moves. */
const movedShare = (present: number, coverage: number): number => Math.round((present * coverage) / 255);

/** The selected area's pixels, in raster coordinates, and the selection's coverage of each. The source is only read. */
function readSelectedRegion(
  source: SelectionMoveSource,
  selection: SelectionProcessorSnapshot,
  retire: (surface: OffscreenCanvas) => void
) {
  const mask = createSelectionRegionMask(selection, source.size);
  if (!mask) return null;
  const { bounds, alpha } = mask;
  const { raster } = source;
  const scale = rasterScale(source);
  const x0 = Math.floor(bounds.x * scale.x);
  const y0 = Math.floor(bounds.y * scale.y);
  const region = {
    x: x0,
    y: y0,
    width: Math.min(raster.width, Math.ceil((bounds.x + bounds.width) * scale.x)) - x0,
    height: Math.min(raster.height, Math.ceil((bounds.y + bounds.height) * scale.y)) - y0,
  };
  /** The logical column or row a raster one belongs to, or -1 outside the mask. */
  const columnAt = (x: number): number => {
    const column = Math.floor((region.x + x + 0.5) / scale.x) - bounds.x;
    return column < 0 || column >= bounds.width ? -1 : column;
  };
  const rowAt = (y: number): number => {
    const row = Math.floor((region.y + y + 0.5) / scale.y) - bounds.y;
    return row < 0 || row >= bounds.height ? -1 : row;
  };
  const coverageOf = (column: number, row: number): number =>
    column < 0 || row < 0 ? 0 : alpha[row * bounds.width + column];
  /** Selection coverage of the logical cell a raster pixel belongs to. */
  const coverageAt = (x: number, y: number): number => coverageOf(columnAt(x), rowAt(y));
  /**
   * The same answers from a table of columns and one of rows, for a caller that asks about most pixels twice. A thin
   * region, whose two tables would take as many bytes as a plane of answers, is worked out directly instead.
   */
  const tabledCoverageAt = () => {
    const { width, height } = region;
    if ((width + height) * Int32Array.BYTES_PER_ELEMENT >= width * height) return coverageAt;
    const columns = Int32Array.from({ length: width }, (_, x) => columnAt(x));
    const rows = Int32Array.from({ length: height }, (_, y) => rowAt(y));
    return (x: number, y: number): number => coverageOf(columns[x], rows[y]);
  };

  // Only the pixels read from it go on, so the surface is given back straight away.
  const read = new OffscreenCanvas(region.width, region.height);
  let rest: ImageData;
  try {
    const ctx = context2d(read, { willReadFrequently: true });
    ctx.drawImage(raster, -region.x, -region.y);
    rest = ctx.getImageData(0, 0, region.width, region.height);
  } finally {
    retire(read);
  }
  return { region, rest, coverageAt, tabledCoverageAt };
}

/**
 * Whether `liftSelectionPixels` would find anything, answered without cutting: no surface is made for the pixels that
 * would move. `retire` receives the one private surface the question needs.
 */
export function hasSelectedPixels(
  source: SelectionMoveSource,
  selection: SelectionProcessorSnapshot,
  retire: (surface: OffscreenCanvas) => void = releaseCanvas
): boolean {
  const selected = readSelectedRegion(source, selection, retire);
  if (!selected) return false;
  const { region, rest, coverageAt } = selected;
  for (let y = 0, pixel = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1, pixel += 1) {
      const present = rest.data[pixel * 4 + 3];
      if (present !== 0 && movedShare(present, coverageAt(x, y)) !== 0) return true;
    }
  }
  return false;
}

/**
 * Cut the selected pixels out of the source without changing it, or `null` when the selection covers
 * no visible pixel. A partly selected pixel is divided: the alpha that moves and the alpha that
 * stays always add up to the original.
 */
export function liftSelectionPixels(
  source: SelectionMoveSource,
  selection: SelectionProcessorSnapshot
): SelectionLift | null {
  const selected = readSelectedRegion(source, selection, releaseCanvas);
  if (!selected) return null;
  const { region, rest } = selected;
  const coverageAt = selected.tabledCoverageAt();
  let left = region.width;
  let top = region.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0, pixel = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1, pixel += 1) {
      const present = rest.data[pixel * 4 + 3];
      if (present === 0 || movedShare(present, coverageAt(x, y)) === 0) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0) return null;

  const box = { x: region.x + left, y: region.y + top, width: right - left + 1, height: bottom - top + 1 };
  const moved = new OffscreenCanvas(box.width, box.height);
  try {
    const movedContext = context2d(moved);
    const pixels = movedContext.createImageData(box.width, box.height);
    for (let y = 0; y < box.height; y += 1) {
      for (let x = 0; x < box.width; x += 1) {
        const from = ((top + y) * region.width + left + x) * 4;
        // Worked out again rather than kept in a plane of its own. This pixel has not been divided yet and is visited
        // once, so it gives the share the first pass saw.
        const present = rest.data[from + 3];
        if (present === 0) continue;
        const share = movedShare(present, coverageAt(left + x, top + y));
        if (share === 0) continue;
        const to = (y * box.width + x) * 4;
        pixels.data[to] = rest.data[from];
        pixels.data[to + 1] = rest.data[from + 1];
        pixels.data[to + 2] = rest.data[from + 2];
        pixels.data[to + 3] = share;
        const kept = present - share;
        if (kept === 0) rest.data.fill(0, from, from + 4);
        else rest.data[from + 3] = kept;
      }
    }
    movedContext.putImageData(pixels, 0, 0);
  } catch (error) {
    // Nobody holds a cut that was not returned.
    releaseCanvas(moved);
    throw error;
  }
  return { region, rest, moved, box };
}

/**
 * Growth belongs to the staged logical bounds. Callers without those bounds retain the older
 * inference from the recorded size and the logical raster grid.
 */
const logicalExtent = (staged: number | undefined, recorded: number, grid: number): number => {
  if (staged !== undefined && Number.isFinite(staged) && staged > 0) return staged;
  return Math.ceil(recorded) === grid ? recorded : grid;
};

/**
 * Draw the lifted pixels at `delta` over what they left behind. Pixels that land outside the layer
 * grow it, inside the document or not, so moving them away and back loses nothing. The layer grows by
 * whole logical pixels, and its raster by the same amount at the raster's own scale.
 */
export function placeSelectionLift(
  source: SelectionMoveSource,
  { region, rest, moved, box }: SelectionLift,
  { delta, layerBounds, layerExtent }: Pick<SelectionMove, 'delta' | 'layerBounds'> & { layerExtent?: Size }
): ToolResult {
  const { raster, size } = source;
  const scale = rasterScale(source);
  const targetX = box.x + Math.round(delta.x * scale.x);
  const targetY = box.y + Math.round(delta.y * scale.y);
  const growLeft = Math.max(0, Math.ceil(-targetX / scale.x));
  const growTop = Math.max(0, Math.ceil(-targetY / scale.y));
  const growRight = Math.max(0, Math.ceil((targetX + box.width - raster.width) / scale.x));
  const growBottom = Math.max(0, Math.ceil((targetY + box.height - raster.height) / scale.y));
  const originX = Math.round(growLeft * scale.x);
  const originY = Math.round(growTop * scale.y);
  const width = originX + raster.width + Math.round(growRight * scale.x);
  const height = originY + raster.height + Math.round(growBottom * scale.y);
  if (!Number.isSafeInteger(width * height) || width * height > MAX_SELECTION_MOVE_PIXELS) {
    throw new RangeError(
      `Moving the selected pixels there needs a ${width}x${height} layer. Maximum is ${MAX_SELECTION_MOVE_PIXELS} pixels.`
    );
  }

  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = context2d(canvas);
    ctx.drawImage(raster, originX, originY);
    ctx.putImageData(rest, region.x + originX, region.y + originY);
    ctx.drawImage(moved, targetX + originX, targetY + originY);
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }
  if (!(growLeft || growTop || growRight || growBottom)) return [canvas];

  return [
    canvas,
    {
      x: layerBounds.x - growLeft,
      y: layerBounds.y - growTop,
      width: logicalExtent(layerExtent?.width, layerBounds.width, size.width) + growLeft + growRight,
      height: logicalExtent(layerExtent?.height, layerBounds.height, size.height) + growTop + growBottom,
    },
  ];
}

/**
 * Move the selected pixels of the layer. `liftOnce` lets a live preview reuse one cut for the whole
 * drag; a commit and a replay never pass it. A replay whose earlier entries were disabled can find
 * nothing selected, which changes nothing rather than failing the navigation.
 */
export function moveSelectionPixels(
  {
    bitmap,
    size,
    backing,
    liftOnce,
    layerOrigin,
    layerExtent,
  }: Pick<ProcessorToolParams, 'bitmap' | 'size' | 'backing' | 'liftOnce' | 'layerOrigin' | 'layerExtent'>,
  move: SelectionMove
): ToolResult {
  const source = { raster: backing ?? bitmap, size };
  const cut = () => liftSelectionPixels(source, move.selection);
  const lift = liftOnce ? liftOnce(move.selection, cut) : cut();
  // The layer grows from where it sits now. A replay whose earlier entries were switched off can hold the layer
  // somewhere else than at press, and the recorded position would drag the whole layer back there.
  const layerBounds = layerOrigin ? { ...move.layerBounds, x: layerOrigin.x, y: layerOrigin.y } : move.layerBounds;
  if (!lift) return [source.raster];
  try {
    return placeSelectionLift(source, lift, { delta: move.delta, layerBounds, layerExtent });
  } finally {
    // A cut made for this call alone has been drawn into the result. A held one belongs to whoever holds it.
    if (!liftOnce) releaseCanvas(lift.moved);
  }
}

export type LiftOnce = (selection: SelectionProcessorSnapshot, cut: () => SelectionLift | null) => SelectionLift | null;
