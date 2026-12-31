/**
 * The raster a History step's coordinates were recorded in, and how to run the step when the layer's raster is another
 * one at replay (PEWORK-2027).
 *
 * A raster step's args name points and masks in the layer's own raster. Switching an earlier step off or on can change
 * that raster's origin (a selection move or smudge that grew it). A resize or Image Size scales it. Each layer
 * therefore carries where its first raster now lies inside its current one, and each step records that with the
 * raster's size.
 * A whole-layer move changes neither, so the step travels with the layer.
 */
import type { BitmapSource, Pos, Size } from './general-types.ts';
import type { ProcessorToolParams, ToolResult } from '../tools/toolProcessors.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';

/** A point of the layer's first raster lies at `point * scale + (x, y)` of its current raster, in logical pixels. */
export type ContentFrame = Readonly<{ x: number; y: number; scaleX: number; scaleY: number }>;

/** The content frame and pixel size of the raster a step's args address. */
export type RasterFrame = ContentFrame & Readonly<{ width: number; height: number }>;

const IDENTITY: ContentFrame = Object.freeze({ x: 0, y: 0, scaleX: 1, scaleY: 1 });
const EPSILON = 1e-6;
const near = (left: number, right: number) => Math.abs(left - right) < EPSILON;

/** `frame` after the raster gained room before its origin: it was at `from` and is now at `to` in the document. */
export function contentFrameAfterGrowth(
  frame: ContentFrame | undefined,
  from: Pos,
  to: Partial<Pos> | undefined
): ContentFrame | undefined {
  const x = from.x - (to?.x ?? from.x);
  const y = from.y - (to?.y ?? from.y);
  if (near(x, 0) && near(y, 0)) return frame;
  const current = frame ?? IDENTITY;
  return Object.freeze({ ...current, x: current.x + x, y: current.y + y });
}

/** `frame` after the raster was scaled about its origin. */
export function contentFrameAfterScale(
  frame: ContentFrame | undefined,
  scaleX: number,
  scaleY: number
): ContentFrame | undefined {
  if (!(scaleX > 0 && scaleY > 0 && Number.isFinite(scaleX) && Number.isFinite(scaleY))) return frame;
  if (near(scaleX, 1) && near(scaleY, 1)) return frame;
  const current = frame ?? IDENTITY;
  return Object.freeze({
    x: current.x * scaleX,
    y: current.y * scaleY,
    scaleX: current.scaleX * scaleX,
    scaleY: current.scaleY * scaleY,
  });
}

/** Whole-layer adjustments name no raster coordinate unless a selection limits them. */
const WHOLE_LAYER_TOOLS: ReadonlySet<string> = new Set(['invert', 'curves', 'filter', 'transform']);

/** What a new step records; `undefined` when its args do not depend on the raster's place or size. */
export function recordRasterFrame(
  frame: ContentFrame | undefined,
  size: Size,
  args: Readonly<{ toolName: string; selection?: unknown }>
): RasterFrame | undefined {
  if (WHOLE_LAYER_TOOLS.has(args.toolName) && !args.selection) return undefined;
  return Object.freeze({ ...(frame ?? IDENTITY), width: size.width, height: size.height });
}

export function isRasterFrame(value: unknown): value is RasterFrame {
  if (value === null || typeof value !== 'object') return false;
  const { x, y, scaleX, scaleY, width, height } = value as Record<string, unknown>;
  return (
    [x, y, scaleX, scaleY, width, height].every((part) => Number.isFinite(part)) &&
    (scaleX as number) > 0 &&
    (scaleY as number) > 0 &&
    (width as number) > 0 &&
    (height as number) > 0
  );
}

/** The step cannot be moved to the layer's present raster without misplacing or cutting it: the replay is refused. */
export class RasterFrameMismatchError extends Error {
  constructor(reason: string) {
    super(`A later step no longer fits the layer's raster: ${reason}`);
    this.name = 'RasterFrameMismatchError';
  }
}

const context2d = (canvas: OffscreenCanvas) => {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Replaying a step in its recorded raster requires a 2D canvas context');
  return ctx;
};

const pixelsOf = (canvas: OffscreenCanvas) => context2d(canvas).getImageData(0, 0, canvas.width, canvas.height).data;

/** A selected-pixel move and a Smudge grow the layer to hold what they carry past its edges; no other step does. */
const growsLayer = (args: unknown): boolean =>
  readSelectionMove(args) !== null || (args as { toolName?: unknown }).toolName === 'smudge';

/**
 * Run a raster step on the raster it was recorded in. When the present raster is that one (or only extends past its
 * right or bottom edge), `run` gets `params` unchanged. When its origin or extent differ, `run` gets a raster of the
 * recorded size laid over the same document content, and what it changed there is copied back; a selection move or
 * Smudge grows the present raster to hold it. Any other change outside the present raster refuses with
 * {@link RasterFrameMismatchError}. A scale alone is not remapped: the step runs on its args unless it would then do
 * nothing.
 */
export function runInRecordedFrame(
  recorded: RasterFrame | undefined,
  current: ContentFrame | undefined,
  params: ProcessorToolParams,
  args: unknown,
  run: (params: ProcessorToolParams) => ToolResult
): ToolResult {
  if (!recorded) return run(params);
  const now = current ?? IDENTITY;
  const { size, bitmap } = params;
  const sameSize = size.width === recorded.width && size.height === recorded.height;
  // Where the recorded raster's origin lies in the present one.
  const dx = now.x - recorded.x;
  const dy = now.y - recorded.y;
  const sameOrigin = near(dx, 0) && near(dy, 0);
  if (!near(now.scaleX, recorded.scaleX) || !near(now.scaleY, recorded.scaleY)) {
    // A fractional resize can leave the pixel grid as it was, and then nothing addressed on it has moved.
    if (sameOrigin && sameSize) return run(params);
    if (
      !near(now.x / now.scaleX, recorded.x / recorded.scaleX) ||
      !near(now.y / now.scaleY, recorded.y / recorded.scaleY)
    )
      throw new RasterFrameMismatchError('its origin moved and it was scaled');
    // Scale alone does not remap a step (its args stay in layer pixels), but it must not vanish off a smaller raster.
    return runUnlessLost(params, run);
  }
  if (sameOrigin && size.width >= recorded.width && size.height >= recorded.height) return run(params);

  const offsetX = Math.round(dx);
  const offsetY = Math.round(dy);
  if (!near(dx, offsetX) || !near(dy, offsetY))
    throw new RasterFrameMismatchError('its origin moved by part of a pixel');
  if (params.backing) throw new RasterFrameMismatchError('its full-resolution pixels cannot be moved');
  const grows = growsLayer(args);
  const origin = params.layerOrigin;
  const windowOrigin = origin && { x: origin.x + offsetX, y: origin.y + offsetY };

  const { width, height } = recorded;
  let window: OffscreenCanvas | undefined;
  let output: BitmapSource | undefined;
  try {
    window = new OffscreenCanvas(width, height);
    context2d(window).drawImage(bitmap, -offsetX, -offsetY);
    const before = pixelsOf(window);
    const [processed, patch] = run({
      ...params,
      bitmap: window,
      size: { width, height },
      ...(windowOrigin ? { layerOrigin: windowOrigin } : {}),
      layerExtent: { width, height },
    });
    output = processed;
    // How far the step's own output starts before the recorded raster.
    const beforeLeft = (windowOrigin?.x ?? 0) - (patch?.x ?? windowOrigin?.x ?? 0);
    const beforeTop = (windowOrigin?.y ?? 0) - (patch?.y ?? windowOrigin?.y ?? 0);
    const ownSize = processed.width === width && processed.height === height;
    if (!grows && (patch || !ownSize)) throw new RasterFrameMismatchError('it would grow the layer');
    return copyBack(
      params,
      before,
      processed === window ? pixelsOf(window) : copyPixels(processed),
      { width, height },
      {
        width: processed.width,
        height: processed.height,
        x: offsetX - beforeLeft,
        y: offsetY - beforeTop,
        beforeLeft,
        beforeTop,
      },
      grows
    );
  } finally {
    if (output && output !== window && output !== bitmap) releaseCanvas(output as OffscreenCanvas);
    if (window) releaseCanvas(window);
  }
}

/** `run(params)`, refused when it leaves the raster as it found it: the step's work lies wholly outside it. */
function runUnlessLost(params: ProcessorToolParams, run: (params: ProcessorToolParams) => ToolResult): ToolResult {
  const before = copyPixels(params.bitmap);
  const result = run(params);
  const [processed, patch] = result;
  if (patch || processed.width !== params.size.width || processed.height !== params.size.height) return result;
  const after = copyPixels(processed);
  if (after.some((value, at) => value !== before[at])) return result;
  if (processed !== params.bitmap) releaseCanvas(processed as OffscreenCanvas);
  throw new RasterFrameMismatchError('a later edit would have no effect');
}

function copyPixels(source: BitmapSource): Uint8ClampedArray {
  const copy = new OffscreenCanvas(source.width, source.height);
  try {
    context2d(copy).drawImage(source, 0, 0);
    return pixelsOf(copy);
  } finally {
    releaseCanvas(copy);
  }
}

/**
 * The present raster with the step's work on the recorded one. `out` places the step's output in the present raster;
 * `before` is what the recorded raster held, so a pixel the step left alone outside the present raster is not one of
 * the layer's.
 */
function copyBack(
  { bitmap, size, layerOrigin, layerExtent }: ProcessorToolParams,
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  recorded: Size,
  out: Size & Readonly<{ x: number; y: number; beforeLeft: number; beforeTop: number }>,
  grows: boolean
): ToolResult {
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < size.width && y < size.height;
  const changed = (column: number, row: number) => {
    const x = column - out.beforeLeft;
    const y = row - out.beforeTop;
    const was = x >= 0 && y >= 0 && x < recorded.width && y < recorded.height ? (y * recorded.width + x) * 4 : -1;
    const is = (row * out.width + column) * 4;
    for (let channel = 0; channel < 4; channel += 1) {
      if (after[is + channel] !== (was < 0 ? 0 : before[was + channel])) return true;
    }
    return false;
  };
  let left = 0;
  let top = 0;
  let right = size.width;
  let bottom = size.height;
  for (let row = 0; row < out.height; row += 1) {
    for (let column = 0; column < out.width; column += 1) {
      const x = out.x + column;
      const y = out.y + row;
      if (inside(x, y) || !changed(column, row)) continue;
      if (!grows) throw new RasterFrameMismatchError('it reaches pixels the layer no longer has');
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
    }
  }

  const result = new OffscreenCanvas(right - left, bottom - top);
  try {
    const ctx = context2d(result);
    ctx.drawImage(bitmap, -left, -top);
    const pixels = ctx.getImageData(0, 0, result.width, result.height);
    for (let row = 0; row < out.height; row += 1) {
      for (let column = 0; column < out.width; column += 1) {
        const x = out.x + column;
        const y = out.y + row;
        if (!inside(x, y) && !changed(column, row)) continue;
        const from = (row * out.width + column) * 4;
        pixels.data.set(after.subarray(from, from + 4), ((y - top) * result.width + x - left) * 4);
      }
    }
    ctx.putImageData(pixels, 0, 0);
    const grew = left < 0 || top < 0 || right > size.width || bottom > size.height;
    if (!grew || !layerOrigin || !layerExtent) return [result];
    return [
      result,
      {
        x: layerOrigin.x + left,
        y: layerOrigin.y + top,
        width: layerExtent.width - left + (right - size.width),
        height: layerExtent.height - top + (bottom - size.height),
      },
    ];
  } catch (error) {
    releaseCanvas(result);
    throw error;
  }
}
