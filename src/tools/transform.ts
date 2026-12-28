import type { AffineTransform } from '../contexts/affine-transform.ts';
import {
  getAffineBounds,
  isTransformReferencePoint,
  isTrapezoidOnlyTransform,
  rasterizeBounds,
  transformToolArgsToAffine,
  type TransformReferencePoint,
} from '../contexts/affine-transform.ts';
import type { BitmapSource, Point, Pos, Size } from '../contexts/general-types.ts';
import { invertHomography, solveHomography } from '../util/homography.ts';
import { resampleThroughHomographyRowByRow } from '../util/homography-resample.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

export type TransformToolArgs = {
  rotate: number;
  mirrorH: boolean;
  mirrorV: boolean;
  skewX: number;
  skewY: number;
  trapezoid: number;
  resizeX: number;
  resizeY: number;
  /** The point held still by scale, mirror, rotation and skew. Absent is the centre, which is never stored. */
  referencePoint?: TransformReferencePoint;

  toolName: 'transform';
};

export function getTransformDrawMatrix(transform: AffineTransform, bounds: Pos): AffineTransform {
  return Object.freeze({
    a: transform.a,
    b: transform.b,
    c: transform.c,
    d: transform.d,
    e: transform.e - bounds.x,
    f: transform.f - bounds.y,
  });
}

function sourceRectCorners(size: Size): Point[] {
  return [
    { x: 0, y: 0 },
    { x: size.width, y: 0 },
    { x: size.width, y: size.height },
    { x: 0, y: size.height },
  ];
}

export function getTrapezoidQuad(size: Size, trapezoid: number): Point[] {
  const factor = trapezoid / 100;

  return sourceRectCorners(size).map((corner) => {
    const progress = corner.y / size.height;
    const rowScale = factor > 0 ? 1 - factor * progress : 1 + factor * (1 - progress);
    return {
      x: corner.x * rowScale + (size.width - size.width * rowScale) / 2,
      y: corner.y,
    };
  });
}

function boundsOfPoints(points: readonly Point[]): Pos {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function renderAffine(bitmap: BitmapSource, size: Size, args: TransformToolArgs): ToolResult {
  const transform = transformToolArgsToAffine(args, size);
  if (!transform) throw new Error('Trapezoid cannot be combined with retained affine transforms');

  const bounds = getAffineBounds(transform, size);
  const { width, height } = rasterizeBounds(bounds);

  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('A 2D canvas context is required for affine transform');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const draw = getTransformDrawMatrix(transform, bounds);
    ctx.setTransform(draw.a, draw.b, draw.c, draw.d, draw.e, draw.f);
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }

  if (width === size.width && height === size.height) return [canvas];
  return [canvas, { width, height }];
}

function readSourcePixels(bitmap: BitmapSource, size: Size): ImageData {
  const sourceCanvas = new OffscreenCanvas(size.width, size.height);
  try {
    const context = sourceCanvas.getContext('2d');
    if (!context) throw new Error('A 2D canvas context is required for transform readback');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    return context.getImageData(0, 0, size.width, size.height);
  } finally {
    releaseCanvas(sourceCanvas);
  }
}

function renderTrapezoid(bitmap: BitmapSource, size: Size, trapezoid: number): ToolResult {
  if (Math.abs(trapezoid) >= 100) throw new Error('Trapezoid taper must stay within 100 percent');

  const absoluteQuad = getTrapezoidQuad(size, trapezoid);
  const bounds = boundsOfPoints(absoluteQuad);
  const { width, height } = rasterizeBounds(bounds);
  const quad = absoluteQuad.map((corner) => ({ x: corner.x - bounds.x, y: corner.y - bounds.y }));

  const forward = solveHomography(sourceRectCorners(size), quad);
  if (!forward) throw new Error('Trapezoid geometry is not invertible');
  const inverse = invertHomography(forward);
  if (!inverse) throw new Error('Trapezoid geometry is not invertible');

  const sourceImage = readSourcePixels(bitmap, size);

  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('A 2D canvas context is required for trapezoid transform');
    resampleThroughHomographyRowByRow(sourceImage, ctx, width, height, inverse);
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }

  if (width === size.width && height === size.height) return [canvas];
  return [canvas, { width, height }];
}

export const transform =
  ({ bitmap, size }: ProcessorToolParams) =>
  ({
    rotate = 0,
    mirrorH = false,
    mirrorV = false,
    skewX = 0,
    skewY = 0,
    trapezoid = 0,
    resizeX = 100,
    resizeY = 100,
    referencePoint,
  }: TransformToolArgs): ToolResult => {
    if (
      ![size.width, size.height, rotate, mirrorH, mirrorV, skewX, skewY, trapezoid, resizeX, resizeY].every(
        (value) => typeof value === 'boolean' || Number.isFinite(value)
      ) ||
      size.width < 1 ||
      size.height < 1
    ) {
      throw new Error('Invalid raster transform dimensions or values');
    }
    // Only checked here: the canvas is cropped to the result's bounds, so the pivot cannot change its pixels.
    if (referencePoint !== undefined && !isTransformReferencePoint(referencePoint)) {
      throw new Error('Transform reference point is not recognised');
    }
    const args: TransformToolArgs = {
      rotate,
      mirrorH,
      mirrorV,
      skewX,
      skewY,
      trapezoid,
      resizeX,
      resizeY,
      toolName: 'transform',
    };

    if (trapezoid === 0) return renderAffine(bitmap, size, args);
    if (!isTrapezoidOnlyTransform(args)) {
      throw new Error('Trapezoid cannot be combined with retained affine transforms');
    }
    return renderTrapezoid(bitmap, size, trapezoid);
  };
