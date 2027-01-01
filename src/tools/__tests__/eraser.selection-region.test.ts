import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eraser, type EraserToolArgs } from '../eraser.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import { createSelectionAlphaMask, createSelectionRegionMask } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

vi.mock('../../util/selection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/selection.ts')>();
  return {
    ...actual,
    createSelectionAlphaMask: vi.fn(actual.createSelectionAlphaMask),
    createSelectionRegionMask: vi.fn(actual.createSelectionRegionMask),
  };
});

/**
 * A selected stroke may compute its coverage over the selection's own rectangle, packed (PEWORK-2080) or an outline on
 * whole pixels (PEWORK-2118). It must erase exactly what the whole-raster mask erased, so every case here is compared
 * with that mask applied to the unselected stroke.
 */
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    // A canvas holds whole pixels.
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: { pixels: Uint8ClampedArray }) => {
      this.pixels.set(source.pixels);
    }) as unknown as CanvasRenderingContext2D['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(((x: number, y: number, wide: number, high: number) => {
      // A canvas truncates a fractional read.
      const columns = Math.trunc(wide);
      const rows = Math.trunc(high);
      const data = new Uint8ClampedArray(columns * rows * 4);
      for (let row = 0; row < rows; row++) {
        const from = ((y + row) * this.width + x) * 4;
        data.set(this.pixels.subarray(from, from + columns * 4), row * columns * 4);
      }
      return { data, width: columns, height: rows, colorSpace: 'srgb' } as ImageData;
    }) as unknown as CanvasRenderingContext2D['getImageData']);
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), ((y + row) * this.width + x) * 4);
      }
    }) as unknown as CanvasRenderingContext2D['putImageData']);
    // Enough of a path rasterizer for a selection mask: the pixels whose centre is inside the outline, even-odd.
    let outlines: { x: number; y: number }[][] = [];
    vi.mocked(ctx.beginPath).mockImplementation(() => {
      outlines = [];
    });
    vi.mocked(ctx.moveTo).mockImplementation((x, y) => {
      outlines.push([{ x, y }]);
    });
    vi.mocked(ctx.lineTo).mockImplementation((x, y) => {
      outlines.at(-1)!.push({ x, y });
    });
    vi.mocked(ctx.fill).mockImplementation(() => {
      for (let row = 0; row < this.height; row++) {
        for (let column = 0; column < this.width; column++) {
          let inside = false;
          for (const outline of outlines) {
            outline.forEach((from, index) => {
              const to = outline[(index + 1) % outline.length]!;
              const y = row + 0.5;
              if (from.y > y === to.y > y) return;
              if (column + 0.5 < from.x + ((y - from.y) / (to.y - from.y)) * (to.x - from.x)) inside = !inside;
            });
          }
          if (inside) this.pixels[(row * this.width + column) * 4 + 3] = 255;
        }
      }
    });
    // The processor's only fill is the opaque white sheet under the Background's stroke.
    vi.mocked(ctx.fillRect).mockImplementation(() => {
      this.pixels.fill(255);
    });
    this.ctx = ctx;
  }

  getContext(): CanvasRenderingContext2D {
    return this.ctx;
  }
}

const SIZE = { width: 96, height: 72 };
const BACKGROUND: [number, number, number] = [10, 200, 90];

/** Seeded bytes, with fully transparent and fully opaque pixels among them. */
const source = () => {
  const canvas = new PixelCanvas(SIZE.width, SIZE.height);
  let seed = 12345;
  for (let i = 0; i < canvas.pixels.length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    canvas.pixels[i] = (seed >>> 16) & 255;
    if (i % 4 === 3 && i % 28 === 3) canvas.pixels[i] = 0;
    if (i % 4 === 3 && i % 44 === 3) canvas.pixels[i] = 255;
  }
  return canvas;
};

/** A packed mask with an off-centre hole, so a shifted or solid rectangle cannot pass for it. */
const packed = (x: number, y: number, width: number, height: number) => {
  const data = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const hole = column > width / 3 && column < width / 2 && row > height / 3 && row < height / 2;
      data[row * width + column] = hole ? 0 : 1;
    }
  }
  return { ...encodeRasterSelectionMask(data, width, height, { x: 0, y: 0, width, height })!, x, y };
};

const selectionOf = (rasterMask: ReturnType<typeof packed>, featherRadius: number, antiAlias = true) => ({
  points: [
    [
      { x: rasterMask.x, y: rasterMask.y },
      { x: rasterMask.x + rasterMask.width, y: rasterMask.y },
      { x: rasterMask.x + rasterMask.width, y: rasterMask.y + rasterMask.height },
    ],
  ],
  rasterMask,
  featherRadius,
  antiAlias,
});

const stroke = (extra: Partial<EraserToolArgs>): ToolArgs =>
  ({
    toolName: 'eraser',
    mode: 'brush',
    // A tip wider than the raster, so every pixel is erased some and coverage shows wherever it is.
    lineWidth: 320,
    alpha: 0.8,
    hardness: 40,
    spacing: 25,
    flow: 70,
    points: [
      { x: 0, y: 0 },
      { x: 95, y: 71 },
      { x: 10, y: 60 },
    ],
    ...extra,
  }) as unknown as ToolArgs;

const run = (bitmap: PixelCanvas, args: ToolArgs, size = SIZE) => {
  const result = eraser({ bitmap: bitmap as unknown as ImageBitmap, size })(args);
  return (result as unknown as [PixelCanvas])[0].pixels;
};

/** The whole-raster blend the processor used for every selection, applied to the stroke without one. */
const reference = (
  bitmap: PixelCanvas,
  selection: NonNullable<EraserToolArgs['selection']>,
  paint?: string,
  mode: Partial<EraserToolArgs> = {}
) => {
  const erased = run(bitmap, stroke(mode));
  // The same stroke erased out of an opaque sheet, whose missing alpha is the Background paint's weight.
  const sheet = new PixelCanvas(SIZE.width, SIZE.height);
  sheet.pixels.fill(255);
  const sheetAlpha = run(sheet, stroke(mode));
  const mask = createSelectionAlphaMask(selection, SIZE, selection);
  const from = bitmap.pixels;
  const out = new Uint8ClampedArray(erased);
  for (let index = 0; index < mask.length; index++) {
    const offset = index * 4;
    if (paint === undefined) {
      const gone = from[offset + 3]! - erased[offset + 3]!;
      out[offset + 3] = Math.round(from[offset + 3]! - gone * (mask[index]! / 255));
      out.set(from.subarray(offset, offset + 3), offset);
      continue;
    }
    const weight = ((255 - sheetAlpha[offset + 3]!) / 255) * (mask[index]! / 255);
    const kept = (from[offset + 3]! / 255) * (1 - weight);
    const alpha = weight + kept;
    if (!(weight > 0)) {
      out.set(from.subarray(offset, offset + 4), offset);
      continue;
    }
    for (let channel = 0; channel < 3; channel++) {
      out[offset + channel] = Math.round((BACKGROUND[channel]! * weight + from[offset + channel]! * kept) / alpha);
    }
    out[offset + 3] = Math.round(alpha * 255);
  }
  return out;
};

describe('Eraser coverage over a packed selection', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas);
    vi.mocked(createSelectionAlphaMask).mockClear();
    vi.mocked(createSelectionRegionMask).mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  const cases: [string, ReturnType<typeof packed>, number, boolean?][] = [
    ['inside, hard', packed(20, 18, 30, 24), 0],
    ['inside, feathered', packed(30, 25, 22, 16), 6],
    ['fractional origin', packed(20.5, 17.25, 25, 20), 3],
    ['fractional origin, hard', packed(20.3, 17.7, 25, 20), 0],
    ['aliased', packed(20.3, 17.5, 25, 20), 4, false],
    ['negative fractional origin', packed(-7.6, -3.5, 30, 24), 2],
    ['clipped by the top left corner', packed(-12, -9, 30, 24), 4],
    ['clipped by the bottom right corner', packed(80, 60, 30, 24), 4],
    ['wholly outside the raster', packed(300, 300, 20, 20), 2],
  ];

  describe.each([
    ['erasing to transparency', undefined],
    ['painting the Background colour', '#0ac85a'],
  ])('%s', (_name, paint) => {
    it.each(cases)('matches the whole-raster mask: %s', (_case, rasterMask, featherRadius, antiAlias) => {
      const bitmap = source();
      const selection = selectionOf(rasterMask, featherRadius, antiAlias);
      const expected = reference(bitmap, selection, paint);
      vi.mocked(createSelectionAlphaMask).mockClear();

      const actual = run(bitmap, stroke({ selection, backgroundPaint: paint }));

      expect(createSelectionRegionMask).toHaveBeenCalledTimes(1);
      expect(createSelectionAlphaMask).not.toHaveBeenCalled();
      expect(Array.from(actual)).toEqual(Array.from(expected));
    });
  });

  it('allocates coverage for the selected rectangle and halo, not the raster', () => {
    run(source(), stroke({ selection: selectionOf(packed(30, 25, 10, 8), 2) }));
    const region = vi.mocked(createSelectionRegionMask).mock.results[0]!.value as { alpha: Uint8Array };
    expect(region.alpha.length).toBe(14 * 12);
  });

  it('changes something inside the selection, so the comparisons are not of two untouched rasters', () => {
    const bitmap = source();
    const actual = run(bitmap, stroke({ selection: selectionOf(packed(20, 18, 30, 24), 0) }));
    expect(Array.from(actual)).not.toEqual(Array.from(bitmap.pixels));
  });

  it('does not read the outline of a packed selection', () => {
    const bitmap = source();
    const selection = selectionOf(packed(20, 18, 30, 24), 2);
    const expected = reference(bitmap, selection);

    const actual = run(bitmap, stroke({ selection: { ...selection, points: undefined } as never }));

    expect(Array.from(actual)).toEqual(Array.from(expected));
  });

  it.each<[string, EraserToolArgs['selection']]>([
    ['a packed mask', selectionOf(packed(20, 18, 30, 24), 2)],
    [
      'an outline',
      {
        points: [
          [
            { x: 5, y: 5 },
            { x: 80, y: 5 },
            { x: 80, y: 60 },
          ],
        ],
        featherRadius: 0,
        antiAlias: true,
      },
    ],
  ])('erases a raster given a fractional size as the whole pixels of it: %s', (_case, selection) => {
    const bitmap = source();
    const expected = run(bitmap, stroke({ selection }));

    const actual = run(bitmap, stroke({ selection }), { width: SIZE.width + 0.5, height: SIZE.height + 0.5 });

    expect(Array.from(actual)).toEqual(Array.from(expected));
  });

  it.each([
    [
      'a packed mask whose data cannot be read',
      {
        ...selectionOf(packed(10, 10, 8, 8), 0),
        rasterMask: { x: 10, y: 10, width: 8, height: 8, data: 'not base64!=' },
      },
    ],
    [
      'no packed mask',
      {
        points: [
          [
            { x: 5, y: 5 },
            { x: 40, y: 5 },
            { x: 40, y: 30 },
          ],
        ],
        featherRadius: 0,
        antiAlias: true,
      },
    ],
    ['a packed mask as large as the raster', selectionOf(packed(0, 0, SIZE.width, SIZE.height), 0)],
    ['a halo that reaches as far as the raster', selectionOf(packed(20, 20, 20, 20), 250)],
  ])('keeps the whole-raster mask for %s', (_case, selection) => {
    run(source(), stroke({ selection }));
    expect(createSelectionAlphaMask).toHaveBeenCalledTimes(1);
    expect(createSelectionRegionMask).not.toHaveBeenCalled();
  });
});

/** One rectangle's four corners, from any of them and wound either way. */
const corners = (x: number, y: number, width: number, height: number, start = 0, reversed = false) => {
  const around = [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
  if (reversed) around.reverse();
  return around.map((_, index) => around[(index + start) % 4]!);
};

const outline = (points: { x: number; y: number }[], featherRadius = 0, antiAlias = true) => ({
  points: [points],
  featherRadius,
  antiAlias,
});

describe('Eraser coverage over a rectangle on whole pixels', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas);
    vi.mocked(createSelectionAlphaMask).mockClear();
    vi.mocked(createSelectionRegionMask).mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  const reaching: [string, NonNullable<EraserToolArgs['selection']>][] = [
    ['inside, hard', outline(corners(20, 18, 30, 24))],
    ['wound the other way from its third corner', outline(corners(20, 18, 30, 24, 2, true))],
    ['feathered', outline(corners(30, 25, 22, 16), 6)],
    ['feathered, aliased', outline(corners(30, 25, 22, 16, 1), 4, false)],
    ['clipped by the top left corner', outline(corners(-12, -9, 30, 24), 4)],
    ['clipped by the bottom right corner', outline(corners(80, 60, 30, 24, 3, true), 4)],
    ['one column wide', outline(corners(40, 10, 1, 40))],
    ['one row high, feathered', outline(corners(10, 40, 50, 1), 3)],
    ['one column of it on the raster', outline(corners(-10, 10, 11, 20))],
  ];
  const missing: [string, NonNullable<EraserToolArgs['selection']>][] = [
    ['far outside', outline(corners(300, 300, 20, 20), 2)],
    ['abutting the left edge', outline(corners(-20, 10, 20, 20), 6)],
    ['just past the right edge, halo over the raster', outline(corners(96, 0, 10, 10), 250)],
  ];
  const modes: [string, Partial<EraserToolArgs>][] = [
    ['Brush Flow', {}],
    ['Brush', { flow: undefined }],
    ['Pencil Flow', { mode: 'pencil' }],
  ];

  describe.each(modes)('%s', (_mode, mode) => {
    describe.each([
      ['erasing to transparency', undefined],
      ['painting the Background colour', '#0ac85a'],
    ])('%s', (_name, paint) => {
      it.each(reaching)('matches the whole-raster mask: %s', (_case, selection) => {
        const bitmap = source();
        const expected = reference(bitmap, selection, paint, mode);
        vi.mocked(createSelectionAlphaMask).mockClear();

        const actual = run(bitmap, stroke({ ...mode, selection, backgroundPaint: paint }));

        expect(createSelectionRegionMask).toHaveBeenCalledTimes(1);
        expect(createSelectionAlphaMask).not.toHaveBeenCalled();
        expect(Array.from(actual)).toEqual(Array.from(expected));
        expect(Array.from(actual)).not.toEqual(Array.from(bitmap.pixels));
      });

      it.each(missing)('erases nothing, and builds no mask, for a rectangle %s', (_case, selection) => {
        const bitmap = source();
        const expected = reference(bitmap, selection, paint, mode);
        vi.mocked(createSelectionAlphaMask).mockClear();

        const actual = run(bitmap, stroke({ ...mode, selection, backgroundPaint: paint }));

        expect(createSelectionRegionMask).not.toHaveBeenCalled();
        expect(createSelectionAlphaMask).not.toHaveBeenCalled();
        expect(Array.from(actual)).toEqual(Array.from(bitmap.pixels));
        expect(Array.from(expected)).toEqual(Array.from(bitmap.pixels));
      });
    });
  });

  it('still erases everywhere the stroke goes when nothing is selected', () => {
    const bitmap = source();
    const actual = run(bitmap, stroke({}));
    // The opposite corner from any rectangle above.
    const last = (SIZE.height - 1) * SIZE.width;
    const row = (pixels: Uint8ClampedArray) => Array.from(pixels.subarray(last * 4));
    expect(row(actual)).not.toEqual(row(bitmap.pixels));
  });

  it('allocates coverage for the rectangle and halo, not the raster', () => {
    run(source(), stroke({ selection: outline(corners(30, 25, 10, 8), 2) }));
    const region = vi.mocked(createSelectionRegionMask).mock.results[0]!.value as { alpha: Uint8Array };
    expect(region.alpha.length).toBe(14 * 12);
  });

  const triangle = corners(20, 18, 30, 24).slice(1);
  const plain = corners(20, 18, 30, 24);
  it.each<[string, unknown, typeof SIZE?]>([
    ['a corner off whole pixels', outline(corners(20.5, 18, 30, 24))],
    ['a fifth vertex', outline([plain[0]!, { x: 30, y: 18 }, ...plain.slice(1)])],
    ['a triangle', outline(triangle, 2)],
    ['a bowtie', outline([plain[0]!, plain[2]!, plain[1]!, plain[3]!])],
    ['two rectangles', { points: [plain, corners(60, 40, 10, 10)], featherRadius: 0, antiAlias: true }],
    ['an unbounded feather', outline(plain, 1_000_000)],
    ['no feather radius', { points: [plain], antiAlias: true }],
    ['no anti-alias flag', { points: [plain], featherRadius: 2 }],
    ['a fractional raster size', outline(plain, 2), { width: SIZE.width + 0.5, height: SIZE.height + 0.5 }],
  ])('keeps the whole-raster mask, and its bytes, for %s', (_case, selection, size) => {
    const bitmap = source();
    const chosen = selection as NonNullable<EraserToolArgs['selection']>;
    const expected = reference(bitmap, chosen);
    vi.mocked(createSelectionAlphaMask).mockClear();

    const actual = run(bitmap, stroke({ selection: chosen }), size);

    expect(createSelectionAlphaMask).toHaveBeenCalledTimes(1);
    expect(createSelectionRegionMask).not.toHaveBeenCalled();
    expect(Array.from(actual)).toEqual(Array.from(expected));
  });
});
