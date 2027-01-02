import { retireCanvas } from '../contexts/retire-canvas.ts';
import type { Point } from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * Additive discriminator for the darkening arithmetic (PEWORK-564). Recorded history without
 * `algorithm` replays with the original arithmetic, byte for byte; new corrections record 2.
 */
export const RED_EYE_DARKEN_ALGORITHM = 2 as const;

export type RedEyeToolArgs = {
  pupilSize: number;
  darkenAmount: number;
  point: Point | null;
  toolName: 'red-eye';
  algorithm?: typeof RED_EYE_DARKEN_ALGORITHM;
};

export type RedEyeToolSettings = Omit<RedEyeToolArgs, 'point'>;

export const RED_EYE_PUPIL_SIZE_MIN = 0;
export const RED_EYE_PUPIL_SIZE_MAX = 100;
export const RED_EYE_DARKEN_AMOUNT_MIN = 0;
export const RED_EYE_DARKEN_AMOUNT_MAX = 100;
export const RED_EYE_DEFAULT_PUPIL_SIZE = 50;
export const RED_EYE_DEFAULT_DARKEN_AMOUNT = 50;
export const RED_EYE_MAX_PIXELS = 50_000;

export type RedEyeCorrection = { status: 'changed' | 'unchanged' | 'too-large'; pixelsChanged: number };
type RgbaImage = Pick<ImageData, 'width' | 'height' | 'data'>;

const clampPercent = (value: number): number => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);

type RasterSize = Pick<ImageData, 'width' | 'height'>;

/** `Pupil Size` scales the search radius with the raster, floored as the canvas that reads it is. */
const redEyeSearchRadius = (raster: RasterSize, pupilSize: number): number => {
  const shortSide = Math.min(Math.floor(raster.width), Math.floor(raster.height));
  return Math.max(2, Math.round(shortSide * (0.005 + (clampPercent(pupilSize) / 100) * 0.025)));
};

/**
 * The only pixels a click can read or change: the square holding the whole search circle, clipped to
 * the raster. Null when the click is outside it.
 */
export const redEyeSearchRegion = (raster: RasterSize, point: Point, pupilSize: number) => {
  const width = Math.floor(raster.width);
  const height = Math.floor(raster.height);
  if (!(point.x >= 0 && point.y >= 0 && point.x < width && point.y < height)) return null;

  const radius = redEyeSearchRadius(raster, pupilSize);
  const centerX = Math.round(point.x);
  const centerY = Math.round(point.y);
  const x = Math.max(0, centerX - radius);
  const y = Math.max(0, centerY - radius);
  return { x, y, width: Math.min(width, centerX + radius + 1) - x, height: Math.min(height, centerY + radius + 1) - y };
};

const isRedEyePixel = (data: Uint8ClampedArray, offset: number): boolean => {
  const red = data[offset];
  const green = data[offset + 1];
  const blue = data[offset + 2];
  return data[offset + 3] > 0 && red >= 40 && red - Math.max(green, blue) >= 24;
};

/**
 * Correct the connected red region around a click. `Pupil Size` scales the bounded search
 * radius with the image dimensions; only red-dominant pixels are changed, so nearby skin and
 * whites of the eye remain intact.
 *
 * When `image` is only the `redEyeSearchRegion` of a raster, `point` is relative to that region and
 * `raster` is the whole raster's size, which the search radius follows.
 */
export const correctRedEyePixels = (
  image: RgbaImage,
  point: Point,
  pupilSize: number,
  darkenAmount: number,
  algorithm?: number,
  raster: RasterSize = image
): RedEyeCorrection => {
  const { width, height, data } = image;
  if (
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x >= width ||
    point.y >= height
  ) {
    return { status: 'unchanged', pixelsChanged: 0 };
  }

  const radius = redEyeSearchRadius(raster, pupilSize);
  const radiusSquared = radius * radius;
  const centerX = Math.round(point.x);
  const centerY = Math.round(point.y);
  const seedRadius = Math.min(3, radius);
  let seed = -1;
  let bestRedDifference = -1;

  for (let y = Math.max(0, centerY - seedRadius); y <= Math.min(height - 1, centerY + seedRadius); y++) {
    for (let x = Math.max(0, centerX - seedRadius); x <= Math.min(width - 1, centerX + seedRadius); x++) {
      if ((x - centerX) ** 2 + (y - centerY) ** 2 > seedRadius * seedRadius) continue;
      const offset = (y * width + x) * 4;
      if (!isRedEyePixel(data, offset)) continue;
      const difference = data[offset] - Math.max(data[offset + 1], data[offset + 2]);
      if (difference > bestRedDifference) {
        seed = y * width + x;
        bestRedDifference = difference;
      }
    }
  }

  if (seed < 0) return { status: 'unchanged', pixelsChanged: 0 };

  // The flood stays inside the circle, so one visited bit per pixel of its square and a queue no longer than that
  // square or the cap hold it. The queue keeps image pixel indices, in the order they were found.
  const left = Math.max(0, centerX - radius);
  const top = Math.max(0, centerY - radius);
  const span = Math.min(width - 1, centerX + radius) - left + 1;
  const area = span * (Math.min(height - 1, centerY + radius) - top + 1);
  const visited = new Uint8Array(Math.ceil(area / 8));
  const queue = new Int32Array(Math.min(area, RED_EYE_MAX_PIXELS));
  let count = 0;
  const seedBit = (Math.floor(seed / width) - top) * span + ((seed % width) - left);
  visited[seedBit >> 3] = 1 << (seedBit & 7);
  queue[count++] = seed;
  for (let index = 0; index < count; index++) {
    const pixel = queue[index];
    const x = pixel % width;
    const y = Math.floor(pixel / width);

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nextX = x + dx;
        const nextY = y + dy;
        if (
          nextX < 0 ||
          nextY < 0 ||
          nextX >= width ||
          nextY >= height ||
          (nextX - centerX) ** 2 + (nextY - centerY) ** 2 > radiusSquared
        ) {
          continue;
        }

        const next = nextY * width + nextX;
        const bit = (nextY - top) * span + (nextX - left);
        if (visited[bit >> 3] & (1 << (bit & 7)) || !isRedEyePixel(data, next * 4)) continue;
        if (count >= RED_EYE_MAX_PIXELS) return { status: 'too-large', pixelsChanged: 0 };
        visited[bit >> 3] |= 1 << (bit & 7);
        queue[count++] = next;
      }
    }
  }

  const darken = clampPercent(darkenAmount) / 100;
  let pixelsChanged = 0;

  for (let index = 0; index < count; index++) {
    const offset = queue[index] * 4;
    const red = data[offset];
    const green = data[offset + 1];
    const blue = data[offset + 2];
    const neutralRed = Math.max(green, blue);
    // Legacy arithmetic: red is always set to neutralRed (red > neutralRed for every accepted
    // pixel), so Darken Amount never touched red and 100% left a red residue. Algorithm 2
    // scales it like green and blue, which also keeps red equal to max(green, blue).
    const correctedRed =
      algorithm === RED_EYE_DARKEN_ALGORITHM
        ? Math.round(neutralRed * (1 - darken))
        : Math.round(neutralRed + (Math.min(red, neutralRed) - neutralRed) * darken);
    const correctedGreen = Math.round(green * (1 - darken));
    const correctedBlue = Math.round(blue * (1 - darken));
    if (red === correctedRed && green === correctedGreen && blue === correctedBlue) continue;

    data[offset] = correctedRed;
    data[offset + 1] = correctedGreen;
    data[offset + 2] = correctedBlue;
    pixelsChanged++;
  }

  return { status: pixelsChanged ? 'changed' : 'unchanged', pixelsChanged };
};

export const redEye =
  ({ size, bitmap }: ProcessorToolParams) =>
  (args: RedEyeToolArgs): ToolResult => {
    if (!args.point) return [bitmap];

    const width = Math.max(0, Math.floor(size.width));
    const height = Math.max(0, Math.floor(size.height));
    if (!width || !height) return [bitmap];

    // A click can read or change only the square around it (PEWORK-1766). A click that lies outside the raster has no such
    // square, and nothing is allocated for it: the source is the result.
    const search = redEyeSearchRegion({ width, height }, args.point, args.pupilSize);
    if (!search) return [bitmap];

    const canvas = new OffscreenCanvas(width, height);
    let outputReady = false;
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Red Eye could not create a 2D canvas context');

      // The output is the whole raster, drawn as it always was; only the square is read back and written again, so the frame is
      // never copied into script memory a second time.
      context.drawImage(bitmap, 0, 0, width, height);
      const image = context.getImageData(search.x, search.y, search.width, search.height);
      const correction = correctRedEyePixels(
        image,
        { x: args.point.x - search.x, y: args.point.y - search.y },
        args.pupilSize,
        args.darkenAmount,
        args.algorithm,
        { width, height }
      );
      if (correction.status === 'too-large') {
        throw new Error(`Red Eye region exceeds ${RED_EYE_MAX_PIXELS} pixels`);
      }
      if (correction.status === 'unchanged') return [bitmap];

      context.putImageData(image, search.x, search.y);
      outputReady = true;
      return [canvas];
    } finally {
      if (!outputReady) retireCanvas(canvas);
    }
  };
