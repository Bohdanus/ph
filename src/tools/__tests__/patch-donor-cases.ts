/**
 * Shared by the unit test and the real-Chrome spec for the Patch donor buffer (PEWORK-2075), so both judge the
 * processor against the same reference over the same geometry. It is not a test file.
 */
import { blendPixel, clampPointToSize, forEachPixelInRect, readRgba } from '../../util/pixels.ts';
import { correctionAt, solvePoissonCorrection } from '../../util/poisson-blend.ts';
import type { Size } from '../../contexts/general-types.ts';
import type { PatchToolArgs } from '../patch.ts';

export type Geometry = Pick<PatchToolArgs, 'sourceRect' | 'donorPoint'>;

/**
 * `copies` is how many whole copies of the raster read the processor may make; it is written by hand, not derived. An
 * overlapping donor sets aside only the box it is sampled from (PEWORK-2123), so one is left to geometry nothing bounds.
 */
export type DonorCase = Geometry & { name: string; copies: 0 | 1 };

export const CASE_SIZE: Size = { width: 40, height: 32 };

/** Columns 14..20, rows 12..17. */
const MIDDLE = { x: 14, y: 12, width: 7, height: 6 };

const middle = (x: number, y: number, copies: 0 | 1, name: string): DonorCase => ({
  name,
  sourceRect: MIDDLE,
  donorPoint: { x, y },
  copies,
});

const placed = (sourceRect: Geometry['sourceRect'], x: number, y: number, copies: 0 | 1, name: string): DonorCase => ({
  name,
  sourceRect,
  donorPoint: { x, y },
  copies,
});

const LEFT_CLIPPED = { x: -3, y: 12, width: 7, height: 6 };
const RIGHT_CLIPPED = { x: 36, y: 12, width: 7, height: 6 };
const TOP_CLIPPED = { x: 14, y: -2, width: 7, height: 6 };
const BOTTOM_CLIPPED = { x: 14, y: 29, width: 7, height: 6 };

export const DONOR_CASES: DonorCase[] = [
  middle(7, 12, 0, 'adjacent left'),
  middle(21, 12, 0, 'adjacent right'),
  middle(14, 6, 0, 'adjacent above'),
  middle(14, 18, 0, 'adjacent below'),
  middle(7, 6, 0, 'adjacent at the top left corner'),
  middle(21, 18, 0, 'adjacent at the bottom right corner'),
  middle(8, 12, 0, 'one column of overlap from the left'),
  middle(20, 12, 0, 'one column of overlap from the right'),
  middle(14, 7, 0, 'one row of overlap from above'),
  middle(14, 17, 0, 'one row of overlap from below'),
  middle(8, 7, 0, 'one pixel of overlap at the top left'),
  middle(20, 7, 0, 'one pixel of overlap at the top right'),
  middle(8, 17, 0, 'one pixel of overlap at the bottom left'),
  middle(20, 17, 0, 'one pixel of overlap at the bottom right'),
  middle(14, 12, 0, 'identical donor'),
  middle(11, 12, 0, 'horizontal overlap backward'),
  middle(17, 12, 0, 'horizontal overlap forward'),
  middle(14, 9, 0, 'vertical overlap backward'),
  middle(14, 15, 0, 'vertical overlap forward'),
  middle(7.4, 12, 0, 'fractional drag rounding to adjacent on the left'),
  middle(7.5, 12, 0, 'fractional drag rounding into the left column'),
  middle(20.4, 12, 0, 'fractional drag rounding into the right column'),
  middle(20.5, 12, 0, 'fractional drag rounding to adjacent on the right'),
  middle(-30, 12, 0, 'donor beyond the left edge'),
  middle(90, 12, 0, 'donor beyond the right edge'),
  middle(14, -30, 0, 'donor beyond the top edge'),
  middle(14, 90, 0, 'donor beyond the bottom edge'),
  placed({ x: 13.6, y: 12.4, width: 7.4, height: 5.6 }, 7, 12, 0, 'fractional selection'),
  placed(LEFT_CLIPPED, 1, 12, 0, 'clipped left, adjacent donor'),
  placed(LEFT_CLIPPED, 0, 12, 0, 'clipped left, one column of overlap'),
  placed(LEFT_CLIPPED, -30, 12, 0, 'clipped left, far donor clamped into the target'),
  placed(RIGHT_CLIPPED, 32, 12, 0, 'clipped right, adjacent donor'),
  placed(RIGHT_CLIPPED, 33, 12, 0, 'clipped right, one column of overlap'),
  placed(RIGHT_CLIPPED, 90, 12, 0, 'clipped right, far donor clamped into the target'),
  placed(TOP_CLIPPED, 14, 2, 0, 'clipped top, adjacent donor'),
  placed(TOP_CLIPPED, 14, 1, 0, 'clipped top, one row of overlap'),
  placed(TOP_CLIPPED, 14, -30, 0, 'clipped top, far donor clamped into the target'),
  placed(BOTTOM_CLIPPED, 14, 26, 0, 'clipped bottom, adjacent donor'),
  placed(BOTTOM_CLIPPED, 14, 27, 0, 'clipped bottom, one row of overlap'),
  placed(BOTTOM_CLIPPED, 10, 90, 0, 'clipped bottom, far donor clamped into the target'),
  placed({ x: 0, y: 0, width: 40, height: 32 }, 0, 0, 0, 'whole raster, no border to solve against'),
  placed({ x: 50, y: 40, width: 7, height: 6 }, 0, 0, 0, 'selection entirely off the raster'),
  placed({ ...MIDDLE, x: -7 }, 7, 12, 0, 'selection just off the left edge'),
  placed({ ...MIDDLE, x: 40 }, 7, 12, 0, 'selection just off the right edge'),
  placed({ ...MIDDLE, y: -6 }, 7, 12, 0, 'selection just off the top edge'),
  placed({ ...MIDDLE, y: 32 }, 7, 12, 0, 'selection just off the bottom edge'),
  placed({ x: -7.4, y: 12, width: 7, height: 6 }, 7, 12, 0, 'selection rounding off the left edge'),
  placed({ x: -6.4, y: 12, width: 7, height: 6 }, 7, 12, 0, 'selection rounding onto the first column'),
  placed({ x: 39.5, y: 12, width: 7, height: 6 }, 7, 12, 0, 'selection rounding off the right edge'),
  placed({ x: 39.4, y: 12, width: 7, height: 6 }, 7, 12, 0, 'selection rounding onto the last column'),
  placed({ x: 40, y: 5, width: 1, height: 9 }, 0, 0, 0, 'one column wide, off the raster'),
  placed({ x: 5, y: -1, width: 9, height: 1 }, 0, 0, 0, 'one row high, off the raster'),
  placed({ ...MIDDLE, x: Number.NaN }, 0, 0, 1, 'non-finite selection origin'),
  placed({ ...MIDDLE, width: Number.NaN }, 0, 0, 1, 'non-finite selection width'),
  placed({ ...MIDDLE, height: Number.POSITIVE_INFINITY }, 0, 0, 1, 'infinite selection height'),
  middle(Number.NaN, 0, 1, 'non-finite donor column'),
  middle(0, Number.POSITIVE_INFINITY, 1, 'infinite donor row'),
  middle(Number.NEGATIVE_INFINITY, 0, 1, 'infinite donor column'),
];

/**
 * Asymmetric bytes with partial alpha, so a donor read from an already written pixel shows. With `clearRing`, the
 * pixels around the selection are transparent, which leaves the solver no border to anchor on.
 */
export const texture = (size: Size, clearRing?: Geometry['sourceRect']): Uint8ClampedArray<ArrayBuffer> => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0, at = 0; y < size.height; y += 1) {
    for (let x = 0; x < size.width; x += 1, at += 4) {
      data[at] = (x * 37 + y * 11) % 256;
      data[at + 1] = (x * 5 + y * 53) % 256;
      data[at + 2] = (x * x + y * 3) % 256;
      data[at + 3] = 64 + ((x * 13 + y * 29) % 192);
    }
  }
  if (clearRing) {
    const { x: left, y: top, width, height } = clearRing;
    // Walk the raster, not the selection: some cases have a non-finite size.
    for (let y = 0; y < size.height; y += 1) {
      for (let x = 0; x < size.width; x += 1) {
        const near = x >= left - 1 && x <= left + width && y >= top - 1 && y <= top + height;
        if (near && !(x >= left && x < left + width && y >= top && y < top + height))
          data[(y * size.width + x) * 4 + 3] = 0;
      }
    }
  }
  return data;
};

/**
 * The processor as it was when it always sampled a full copy of the raster. This is the reference the current
 * processor must match byte for byte; do not make it share the current processor's buffer choice.
 */
export const fullClonePatch =
  ({ bitmap, size }: { bitmap: ImageBitmap; size: Size }) =>
  ({ sourceRect, donorPoint, diffusion }: PatchToolArgs): OffscreenCanvas => {
    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    if (sourceRect.width <= 0 || sourceRect.height <= 0) return canvas;

    const image = ctx.getImageData(0, 0, size.width, size.height);
    const sourceData = new Uint8ClampedArray(image.data);
    const feather = Math.max(0, Math.min(7, Math.round(diffusion))) / 7;
    const rect = {
      left: Math.round(sourceRect.x),
      top: Math.round(sourceRect.y),
      right: Math.round(sourceRect.x) + Math.max(1, Math.round(sourceRect.width)) - 1,
      bottom: Math.round(sourceRect.y) + Math.max(1, Math.round(sourceRect.height)) - 1,
    };
    const donorAt = (x: number, y: number) => {
      const point = clampPointToSize(
        { x: Math.round(donorPoint.x + (x - rect.left)), y: Math.round(donorPoint.y + (y - rect.top)) },
        size
      );
      return readRgba(sourceData, point.x, point.y, size.width);
    };
    const correction = solvePoissonCorrection({
      width: size.width,
      height: size.height,
      span: {
        left: Math.max(0, rect.left),
        top: Math.max(0, rect.top),
        right: Math.min(size.width - 1, rect.right),
        bottom: Math.min(size.height - 1, rect.bottom),
      },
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
    const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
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
          r: channel(source.r + (correction ? correctionAt(correction, x, y, 0) : 0)),
          g: channel(source.g + (correction ? correctionAt(correction, x, y, 1) : 0)),
          b: channel(source.b + (correction ? correctionAt(correction, x, y, 2) : 0)),
          a: source.a,
        },
        weight
      );
    });
    ctx.putImageData(image, 0, 0);
    return canvas;
  };

/** Runs `act` and counts the typed-array copies it makes of the buffer `source` names at the time of the copy. */
export const countCopiesOf = (source: () => Uint8ClampedArray | undefined, act: () => void): number => {
  const native = globalThis.Uint8ClampedArray;
  let copies = 0;
  globalThis.Uint8ClampedArray = new Proxy(native, {
    construct(target, args, newTarget) {
      if (args[0] !== undefined && args[0] === source()) copies += 1;
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  try {
    act();
  } finally {
    globalThis.Uint8ClampedArray = native;
  }
  return copies;
};
