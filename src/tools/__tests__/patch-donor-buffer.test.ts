import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { patch, type PatchToolArgs } from '../patch.ts';
import { CASE_SIZE, DONOR_CASES, countCopiesOf, fullClonePatch, texture } from './patch-donor-cases.ts';

type MockCtx = CanvasRenderingContext2D;

class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;
  readonly reads: ImageData[] = [];
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    this.ctx = createPixelCanvasContext(this);
    vi.mocked(this.ctx.drawImage).mockImplementation(((source: { pixels: Uint8ClampedArray }) => {
      this.pixels.set(source.pixels);
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(this.ctx.getImageData).mockImplementation(() => {
      const image = { data: new Uint8ClampedArray(this.pixels), width, height, colorSpace: 'srgb' } as ImageData;
      this.reads.push(image);
      return image;
    });
    vi.mocked(this.ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.pixels.set(image.data);
    }) as unknown as MockCtx['putImageData']);
    canvases.push(this);
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

let canvases: PixelCanvas[] = [];

beforeEach(() => {
  canvases = [];
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const bitmapOf = (pixels: Uint8ClampedArray) => ({ ...CASE_SIZE, pixels, close: vi.fn() }) as unknown as ImageBitmap;

const runBoth = (pixels: Uint8ClampedArray, args: PatchToolArgs) => {
  const bitmap = bitmapOf(pixels);
  const expected = fullClonePatch({ bitmap, size: CASE_SIZE })(args) as unknown as PixelCanvas;
  canvases = [];
  let actual: PixelCanvas | undefined;
  const copies = countCopiesOf(
    () => canvases[0]?.reads[0]?.data,
    () => {
      actual = patch({ bitmap, size: CASE_SIZE })(args)[0] as unknown as PixelCanvas;
    }
  );
  return { actual: actual!, expected, copies };
};

describe.each([0, 3, 7])('patch donor buffer, diffusion %i', (diffusion) => {
  it.each(DONOR_CASES)('$name: full-clone bytes, $copies whole copies', ({ sourceRect, donorPoint, copies }) => {
    for (const pixels of [texture(CASE_SIZE), texture(CASE_SIZE, sourceRect)]) {
      const result = runBoth(pixels, { toolName: 'patch', sourceRect, donorPoint, diffusion });

      expect(result.actual.pixels).toEqual(result.expected.pixels);
      expect(result.copies).toBe(copies);
      expect(result.actual.reads).toHaveLength(1);
      expect(result.actual.ctx.getImageData).toHaveBeenCalledExactlyOnceWith(0, 0, CASE_SIZE.width, CASE_SIZE.height);
      expect(result.actual.ctx.putImageData).toHaveBeenCalledExactlyOnceWith(result.actual.reads[0], 0, 0);
    }
  });
});

describe('patch donor buffer reference', () => {
  it('is not vacuous: an adjacent donor changes the target and nothing outside it', () => {
    const pixels = texture(CASE_SIZE);
    const { sourceRect, donorPoint } = DONOR_CASES[0];
    const { actual } = runBoth(pixels, { toolName: 'patch', sourceRect, donorPoint, diffusion: 0 });
    const changed = new Set<string>();
    for (let i = 0; i < pixels.length; i += 1)
      if (pixels[i] !== actual.pixels[i])
        changed.add(`${(i >> 2) % CASE_SIZE.width},${Math.floor((i >> 2) / CASE_SIZE.width)}`);

    expect(changed.size).toBeGreaterThan(30);
    for (const key of changed) {
      const [x, y] = key.split(',').map(Number);
      expect(x >= 14 && x <= 20 && y >= 12 && y <= 17).toBe(true);
    }
  });

  it('makes no read and no copy for an empty selection', () => {
    for (const empty of [{ width: 0 }, { height: 0 }, { width: -4 }]) {
      const sourceRect = { x: 14, y: 12, width: 7, height: 6, ...empty };
      const result = runBoth(texture(CASE_SIZE), {
        toolName: 'patch',
        sourceRect,
        donorPoint: { x: 0, y: 0 },
        diffusion: 0,
      });

      expect(result.actual.pixels).toEqual(result.expected.pixels);
      expect(result.actual.reads).toHaveLength(0);
      expect(result.copies).toBe(0);
    }
  });
});
