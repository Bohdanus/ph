import { blendPixel, clampPointToSize, forEachPixelInRect, readRgba } from '../util/pixels.ts';
import { correctionAt, solvePoissonCorrection } from '../util/poisson-blend.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { Point, Pos } from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

export type PatchToolArgs = {
  sourceRect: Pos;
  donorPoint: Point;
  diffusion: number;
  toolName: 'patch';
};

const clampChannel = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

export const patch =
  ({ bitmap, size }: ProcessorToolParams) =>
  ({ sourceRect, donorPoint, diffusion }: PatchToolArgs): ToolResult => {
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Patch could not create a 2D canvas context');
      ctx.drawImage(bitmap, 0, 0);
      if (
        sourceRect.width <= 0 ||
        sourceRect.height <= 0 ||
        typeof ctx.getImageData !== 'function' ||
        typeof ctx.putImageData !== 'function'
      )
        return [canvas];

      const image = ctx.getImageData(0, 0, size.width, size.height);
      const feather = Math.max(0, Math.min(7, Math.round(diffusion))) / 7;
      const rect = {
        left: Math.round(sourceRect.x),
        top: Math.round(sourceRect.y),
        right: Math.round(sourceRect.x) + Math.max(1, Math.round(sourceRect.width)) - 1,
        bottom: Math.round(sourceRect.y) + Math.max(1, Math.round(sourceRect.height)) - 1,
      };

      // The part of the rectangle on the raster: the only pixels the solver solves for and the only ones written.
      const target = {
        left: Math.max(0, rect.left),
        top: Math.max(0, rect.top),
        right: Math.min(size.width - 1, rect.right),
        bottom: Math.min(size.height - 1, rect.bottom),
      };
      const donorPixel = (x: number, y: number) =>
        clampPointToSize(
          { x: Math.round(donorPoint.x + (x - rect.left)), y: Math.round(donorPoint.y + (y - rect.top)) },
          size
        );
      // Writing may sample the output buffer itself only if no written pixel is ever a donor. The rounding and
      // clamping in donorPixel are monotone, so the donors of the two target corners bound every donor read
      // while writing; the drag distance alone does not, because clamping can bring a far donor back. Anything
      // unproven samples an untouched copy.
      const donorMissesTarget = (): boolean => {
        const geometry = [sourceRect.x, sourceRect.y, sourceRect.width, sourceRect.height, donorPoint.x, donorPoint.y];
        if (!geometry.every(Number.isFinite) || !Number.isInteger(size.width) || !Number.isInteger(size.height))
          return false;
        if (target.left > target.right || target.top > target.bottom) return false;
        const first = donorPixel(target.left, target.top);
        const last = donorPixel(target.right, target.bottom);
        return last.x < target.left || first.x > target.right || last.y < target.top || first.y > target.bottom;
      };
      const sourceData = donorMissesTarget() ? image.data : new Uint8ClampedArray(image.data);

      const donorAt = (x: number, y: number) => {
        const point = donorPixel(x, y);
        return readRgba(sourceData, point.x, point.y, size.width);
      };
      // Seamless (Poisson) cloning of the donor over the patch rectangle; the destination is read
      // before any pixel is written.
      const correction = solvePoissonCorrection({
        width: size.width,
        height: size.height,
        span: target,
        isInside: () => true,
        destination: sourceData,
        guidance: (x, y, out) => {
          const donor = donorAt(x, y);
          out[0] = donor.r;
          out[1] = donor.g;
          out[2] = donor.b;
          out[3] = donor.a;
        },
      });

      forEachPixelInRect(size, rect, (x, y, byteOffset) => {
        const localX = x - rect.left;
        const localY = y - rect.top;
        const source = donorAt(x, y);
        const weight =
          1 -
          feather *
            Math.min(1, Math.min(localX, localY, rect.right - rect.left - localX, rect.bottom - rect.top - localY) / 4);
        blendPixel(
          image.data,
          byteOffset,
          {
            r: clampChannel(source.r + (correction ? correctionAt(correction, x, y, 0) : 0)),
            g: clampChannel(source.g + (correction ? correctionAt(correction, x, y, 1) : 0)),
            b: clampChannel(source.b + (correction ? correctionAt(correction, x, y, 2) : 0)),
            a: source.a,
          },
          weight
        );
      });
      ctx.putImageData(image, 0, 0);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
