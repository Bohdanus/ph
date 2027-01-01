/**
 * Where a raster step's coordinates belong when the layer's raster has another origin at replay (PEWORK-2027).
 *
 * A selection move or a Smudge can grow a layer before its origin. A later step then records its points and masks in
 * the grown raster, and switching the growth off (or on) moves that raster's origin under them. Each raster step
 * therefore records how far growth had moved the origin, and replay shifts the step's coordinates by the difference.
 *
 * Only growth is followed. A resize, Image Size, rotation, flip or taper starts the count again from the raster it
 * left, and a step is shifted only between rasters that grew from one of the same size. Everything else replays on its
 * recorded coordinates.
 */
import type { BitmapSource, Point, Pos, Size } from './general-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { pageView } from './open-physical-scope.ts';
import { retireScratch } from './retire-scratch.ts';

/** `x`, `y`: where the raster it grew from, of `baseWidth` by `baseHeight`, lies inside the one of this size. */
export type RasterFrame = Readonly<Pos & { baseWidth: number; baseHeight: number }>;

export function isRasterFrame(value: unknown): value is RasterFrame {
  if (value === null || typeof value !== 'object') return false;
  const { x, y, width, height, baseWidth, baseHeight } = value as Record<string, unknown>;
  return (
    [x, y].every((part) => Number.isSafeInteger(part)) &&
    [width, height, baseWidth, baseHeight].every((part) => Number.isSafeInteger(part) && (part as number) > 0)
  );
}

/**
 * The frame of the raster a step is about to edit. `grown` is what the last growth left on the layer, with the layer's
 * document size; another size since then, or a transform baked into this raster, means it no longer applies.
 */
export function rasterFrameOf(
  grown: RasterFrame | undefined,
  bounds: Size,
  raster: Size,
  transformed: boolean
): RasterFrame {
  const { width, height } = raster;
  return grown && !transformed && grown.width === bounds.width && grown.height === bounds.height
    ? { ...grown, width, height }
    : { x: 0, y: 0, width, height, baseWidth: width, baseHeight: height };
}

/** What the layer keeps after a step on `frame` that returned `patch`: `undefined` until something grows it. */
export function grownFrameAfter(
  frame: RasterFrame,
  bounds: Pos,
  patch: Partial<Pos> | undefined,
  toolName: string
): RasterFrame | undefined {
  // A taper leaves another raster, not a larger one.
  if (toolName === 'transform') return undefined;
  const { x, y, width, height } = { ...bounds, ...patch };
  const grew = frame.width !== frame.baseWidth || frame.height !== frame.baseHeight;
  if (!patch && !grew) return undefined;
  // A layer grows by whole pixels; only the subtraction can leave a fraction.
  return { ...frame, x: frame.x + Math.round(bounds.x - x), y: frame.y + Math.round(bounds.y - y), width, height };
}

/** Whether the two rasters differ by growth alone. */
const sameBase = (a: RasterFrame, b: RasterFrame) => a.baseWidth === b.baseWidth && a.baseHeight === b.baseHeight;

const POINT_KEYS = ['pos', 'point', 'from', 'to', 'source', 'sourceRect', 'donorPoint'] as const;

const isPoint = (value: unknown): value is Point =>
  typeof (value as Point | null)?.x === 'number' && typeof (value as Point | null)?.y === 'number';

/** `args` with every coordinate in the layer's raster moved by `by`. Document coordinates and offsets stay. */
function shiftedArgs(args: Record<string, unknown>, by: Point): Record<string, unknown> {
  const shift = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(shift);
    return isPoint(value) ? { ...value, x: value.x + by.x, y: value.y + by.y } : value;
  };
  const shifted = { ...args };
  for (const key of POINT_KEYS) if (key in args) shifted[key] = shift(args[key]);
  if (args.points) shifted.points = shift(args.points);
  if (args.rasterMask) shifted.rasterMask = shift(args.rasterMask);
  for (const key of ['selection', 'selectionMove']) {
    if (args[key]) shifted[key] = shiftedArgs(args[key] as Record<string, unknown>, by);
  }
  return shifted;
}

/** The args to run a step with on the raster `present`, or `args` itself unless growth alone moved its origin. */
export function argsInFrame(
  args: ToolArgs,
  recorded: RasterFrame | undefined,
  present: RasterFrame,
  dense: boolean
): ToolArgs {
  if (!recorded || dense || !sameBase(recorded, present)) return args;
  const by = { x: present.x - recorded.x, y: present.y - recorded.y };
  if (by.x === 0 && by.y === 0) return args;
  return shiftedArgs(args as unknown as Record<string, unknown>, by) as unknown as ToolArgs;
}

/** One replayed raster step that cannot grow the layer, as a History switch checks it. */
export type ReplayedRasterStep = Readonly<{
  historyId: string;
  recorded: RasterFrame | undefined;
  present: RasterFrame;
  dense: boolean;
  before: BitmapSource;
  after: BitmapSource;
}>;

/** Whether a step changes nothing on a raster that lacks part of the one it was made on. */
export function isIdleOnSmallerRaster(step: ReplayedRasterStep): boolean {
  const { recorded, present, dense } = step;
  if (!recorded || dense || !sameBase(recorded, present)) return false;
  const x = present.x - recorded.x;
  const y = present.y - recorded.y;
  const hasAll = x >= 0 && y >= 0 && x + recorded.width <= present.width && y + recorded.height <= present.height;
  return !hasAll && !changesWithin(step, { x: 0, y: 0, width: present.width, height: present.height });
}

/** Whether a step changes pixels, and every one of them lies outside `other`. */
export function worksOnlyOutside(step: ReplayedRasterStep, other: RasterFrame): boolean {
  const { present, dense } = step;
  if (dense || !sameBase(present, other)) return false;
  const { width, height } = other;
  if (changesWithin(step, { x: present.x - other.x, y: present.y - other.y, width, height })) return false;
  return changesWithin(step, { x: 0, y: 0, width: present.width, height: present.height });
}

/** Pixels compared at once, per side: a 4 MB readback whatever the layer's size. */
const COMPARE_TILE = 1024;

/** Whether the step left another pixel anywhere in `area` of its input raster. Stops at the first tile that differs. */
function changesWithin({ before, after }: ReplayedRasterStep, area: Pos): boolean {
  // Memory the page is still owed, an earlier tile among it, stops the next comparison before it allocates (PEWORK-2187).
  if (pageView().hasUnsettledMemory()) throw new RasterFrameMismatchError(true);
  const tile = new OffscreenCanvas(Math.min(area.width, COMPARE_TILE), Math.min(area.height, COMPARE_TILE));
  try {
    const context = tile.getContext('2d', { willReadFrequently: true });
    // No answer either way: the switch that asked is refused.
    if (!context) throw new Error('No 2D context to compare a History step');
    const read = (source: BitmapSource, x: number, y: number) => {
      context.clearRect(0, 0, tile.width, tile.height);
      context.drawImage(source, -x, -y);
      const { data } = context.getImageData(0, 0, tile.width, tile.height);
      return new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
    };
    // A tile past the area's edge would read pixels that are not asked about, so the last ones overlap instead.
    for (let row = 0; row < area.height; row += COMPARE_TILE) {
      const y = area.y + Math.min(row, area.height - tile.height);
      for (let column = 0; column < area.width; column += COMPARE_TILE) {
        const x = area.x + Math.min(column, area.width - tile.width);
        const was = read(before, x, y);
        const is = read(after, x, y);
        if (is.some((pixel, at) => pixel !== was[at])) return true;
      }
    }
    return false;
  } finally {
    // The answer stands. A reset that does not take stays owed to the page.
    retireScratch(tile);
  }
}

/**
 * A History switch would leave a later step's whole work outside the layer's raster, or, when `unchecked`, the pixels
 * that would show it could not be compared.
 */
export class RasterFrameMismatchError extends Error {
  readonly unchecked: boolean;

  constructor(unchecked = false) {
    super(
      unchecked
        ? "Could not check that a later step's work stays on the layer"
        : "A later step's work would lie wholly outside the layer's raster"
    );
    this.name = 'RasterFrameMismatchError';
    this.unchecked = unchecked;
  }
}
