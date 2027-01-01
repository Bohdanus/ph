import type { CreatorToolParams, ToolResult } from '../../tools/toolProcessors.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';

type PreviewFrame = {
  /** CSS size of the thumbnail. */
  width: number;
  height: number;
  dpr: number;
  /** The workspace contain fit (CSS px per document px). 0 until it is known. */
  brushScale: number;
};

/** The document length that `brushScale` turns back into `deviceLength`, never short of it by a rounding error. */
const documentLength = (deviceLength: number, brushScale: number) => {
  const length = deviceLength / brushScale;
  // The surface constructor truncates, so a product just under the whole number would lose a pixel.
  return length * brushScale < deviceLength ? length * (1 + Number.EPSILON) : length;
};

/**
 * The dash pattern for a thumbnail drawn with its stroke width times `dpr`. A dash and a gap are lengths like the
 * width, so they take the ratio too; a solid stroke has no pattern and keeps none.
 */
export const previewLineDash = (lineDash: number[] | null | undefined, dpr: number) =>
  lineDash && lineDash.map((length) => length * dpr);

/**
 * Draws one options-bar thumbnail: a miniature of the stroke or figure at the size it will have on the canvas.
 *
 * `render` is given a surface in DOCUMENT units (`size`) drawn through the contain fit (`backingScale`), so the
 * surface is exactly the thumbnail's own device size at every fit. Allocated in document units instead, it is
 * `width * dpr / brushScale` wide: under one pixel for a tiny image, which truncates to 0 and makes `drawImage`
 * throw, and hundreds of times the thumbnail for a large photo.
 *
 * The thumbnail is left blank when `render` is null, or the fit or the display ratio gives no surface to make.
 */
export const drawToolPreview = (
  target: HTMLCanvasElement,
  { width, height, dpr, brushScale }: PreviewFrame,
  render: ((params: CreatorToolParams) => ToolResult[0]) | null
) => {
  const ctx = target.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low'; // For better performance and sharpness
  ctx.clearRect(0, 0, target.width, target.height);

  const deviceWidth = width * dpr;
  const deviceHeight = height * dpr;
  if (!render || !Number.isFinite(brushScale) || brushScale <= 0 || !(deviceWidth >= 1) || !(deviceHeight >= 1)) return;

  const size = {
    width: documentLength(deviceWidth, brushScale),
    height: documentLength(deviceHeight, brushScale),
  };
  // Catches an infinite ratio, and a fit so small that its inverse overflows.
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return;

  const toolCanvas = render({ size, backingScale: brushScale });
  try {
    // 1:1, because the surface is already at the thumbnail's device size.
    ctx.drawImage(toolCanvas, 0, 0, deviceWidth, deviceHeight);
  } finally {
    // The surface was made for this one drawing and nothing else holds it, whether the draw succeeded or not.
    releaseCanvas(toolCanvas);
  }
};
