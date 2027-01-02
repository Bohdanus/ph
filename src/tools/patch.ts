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
      const geometry = [sourceRect.x, sourceRect.y, sourceRect.width, sourceRect.height, donorPoint.x, donorPoint.y];
      // Nothing is concluded from unproven geometry: it takes the whole-copy path below.
      const proven =
        geometry.every(Number.isFinite) &&
        Number.isInteger(size.width) &&
        Number.isInteger(size.height) &&
        Object.values(rect).every(Number.isSafeInteger);
      // A selection wholly off the raster writes nothing, so it needs no donor copy and no solve. The read is still written
      // back: the round trip through the canvas is what such a Patch has always done to the layer.
      if (proven && (target.left > target.right || target.top > target.bottom)) {
        ctx.putImageData(image, 0, 0);
        return [canvas];
      }
      // The rounding and clamping in donorPixel are monotone, so the donors of the two target corners bound every donor
      // read while writing; the drag distance alone does not, because clamping can bring a far donor back.
      const donorBounds = () => {
        if (!proven) return null;
        const first = donorPixel(target.left, target.top);
        const last = donorPixel(target.right, target.bottom);
        return { left: first.x, top: first.y, right: last.x, bottom: last.y };
      };
      const bounds = donorBounds();
      // Bounded geometry solves on the output buffer itself, before anything is written to it; anything else samples an
      // untouched copy throughout.
      let sampled = {
        data: bounds ? image.data : new Uint8ClampedArray(image.data),
        left: 0,
        top: 0,
        width: size.width,
      };

      const donorAt = (x: number, y: number) => {
        const point = donorPixel(x, y);
        return readRgba(sampled.data, point.x - sampled.left, point.y - sampled.top, sampled.width);
      };
      // Seamless (Poisson) cloning of the donor over the patch rectangle; the destination is read
      // before any pixel is written.
      const correction = solvePoissonCorrection({
        width: size.width,
        height: size.height,
        span: target,
        isInside: () => true,
        destination: sampled.data,
        guidance: (x, y, out) => {
          const donor = donorAt(x, y);
          out[0] = donor.r;
          out[1] = donor.g;
          out[2] = donor.b;
          out[3] = donor.a;
        },
      });

      // Writing changes the buffer, so donors the target overlaps are set aside first: only the box the written pixels
      // sample. A donor clear of the target is never written to and stays where it is.
      if (
        bounds &&
        bounds.right >= target.left &&
        bounds.left <= target.right &&
        bounds.bottom >= target.top &&
        bounds.top <= target.bottom
      ) {
        const width = bounds.right - bounds.left + 1;
        const snapshot = new Uint8ClampedArray(width * (bounds.bottom - bounds.top + 1) * 4);
        for (let y = bounds.top; y <= bounds.bottom; y++) {
          const start = (y * size.width + bounds.left) * 4;
          snapshot.set(image.data.subarray(start, start + width * 4), (y - bounds.top) * width * 4);
        }
        sampled = { data: snapshot, left: bounds.left, top: bounds.top, width };
      }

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
