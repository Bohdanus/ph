import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { patch, type PatchToolArgs } from '../patch.ts';
import { CASE_SIZE, DONOR_CASES, countCopiesOf, fullClonePatch, texture } from './patch-donor-cases.ts';

const solver = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../util/poisson-blend.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/poisson-blend.ts')>();
  return {
    ...actual,
    solvePoissonCorrection: (...args: Parameters<typeof actual.solvePoissonCorrection>) => {
      solver.calls += 1;
      return actual.solvePoissonCorrection(...args);
    },
  };
});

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

/** The pixel buffers of a given length that `act` allocates; the canvas mock copies arrays and is not counted. */
const buffersAllocated = (act: () => void): number[] => {
  const native = globalThis.Uint8ClampedArray;
  const lengths: number[] = [];
  globalThis.Uint8ClampedArray = new Proxy(native, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number') lengths.push(args[0]);
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  try {
    act();
  } finally {
    globalThis.Uint8ClampedArray = native;
  }
  return lengths;
};

/** The bytes of the box around every donor pixel the written rectangle samples, found pixel by pixel; 0 when apart. */
const sampledBoxBytes = ({ sourceRect, donorPoint }: Pick<PatchToolArgs, 'sourceRect' | 'donorPoint'>): number => {
  const left = Math.round(sourceRect.x);
  const top = Math.round(sourceRect.y);
  const columns: number[] = [];
  const rows: number[] = [];
  let overlaps = false;
  const inRect = (x: number, y: number) =>
    x >= Math.max(0, left) &&
    y >= Math.max(0, top) &&
    x < Math.min(CASE_SIZE.width, left + Math.round(sourceRect.width)) &&
    y < Math.min(CASE_SIZE.height, top + Math.round(sourceRect.height));
  for (let y = 0; y < CASE_SIZE.height; y += 1) {
    for (let x = 0; x < CASE_SIZE.width; x += 1) {
      if (!inRect(x, y)) continue;
      const column = Math.min(CASE_SIZE.width - 1, Math.max(0, Math.round(donorPoint.x + x - left)));
      const row = Math.min(CASE_SIZE.height - 1, Math.max(0, Math.round(donorPoint.y + y - top)));
      columns.push(column);
      rows.push(row);
      overlaps ||= inRect(column, row);
    }
  }
  if (!overlaps) return 0;
  return (Math.max(...columns) - Math.min(...columns) + 1) * (Math.max(...rows) - Math.min(...rows) + 1) * 4;
};

// PEWORK-2123
describe('patch donor snapshot', () => {
  const bounded = DONOR_CASES.filter(({ copies }) => copies === 0);

  it.each(bounded)('$name: sets aside exactly the sampled box, and nothing when apart', (geometry) => {
    const bitmap = bitmapOf(texture(CASE_SIZE));
    const lengths = buffersAllocated(() =>
      patch({ bitmap, size: CASE_SIZE })({ toolName: 'patch', diffusion: 3, ...geometry })
    );
    const box = sampledBoxBytes(geometry);
    // The canvas mock allocates its backing pixels first, one raster's worth.
    expect(lengths).toEqual([CASE_SIZE.width * CASE_SIZE.height * 4, ...(box ? [box] : [])]);
  });

  it('covers overlapping cases, most of them on far less than the raster', () => {
    const boxes = bounded.map(sampledBoxBytes).filter(Boolean);
    expect(boxes.length).toBeGreaterThan(20);
    expect(boxes.filter((bytes) => bytes <= 7 * 6 * 4).length).toBeGreaterThan(20);
  });
});

describe('patch donor buffer reference', () => {
  // PEWORK-2205
  it('does not solve for a selection wholly off the raster, and does for one that reaches it', () => {
    const run = (x: number) => {
      solver.calls = 0;
      const sourceRect = { x, y: 12, width: 7, height: 6 };
      patch({ bitmap: bitmapOf(texture(CASE_SIZE)), size: CASE_SIZE })({
        toolName: 'patch',
        sourceRect,
        donorPoint: { x: 7, y: 12 },
        diffusion: 3,
      });
      return solver.calls;
    };

    expect(run(CASE_SIZE.width)).toBe(0);
    expect(run(-7)).toBe(0);
    expect(run(CASE_SIZE.width - 1)).toBe(1);
  });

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
