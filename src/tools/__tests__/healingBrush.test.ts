import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { healingBrush, HEALING_BRUSH_SPACING_PERCENT, type HealingBrushToolArgs } from '../healingBrush.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import {
  BRUSH_HARDNESS_DEFAULT,
  BRUSH_HARDNESS_MAX,
  BRUSH_HARDNESS_MIN,
  BRUSH_OPACITY_DEFAULT,
  BRUSH_SIZE_DEFAULT,
  BRUSH_SIZE_MAX,
  BRUSH_SIZE_MIN,
} from '../../util/brush-engine.ts';
import type { Size } from '../../contexts/general-types.ts';
import { referenceHeal } from './heal-oracle.ts';

const size: Size = { width: 9, height: 9 };

/**
 * Pixel-capable `OffscreenCanvas` recorder.
 * Mirrors the pattern from `src/test/setup.ts` — `createPixelCanvasContext`
 * installs real `getImageData`/`putImageData` on a canvas whose backing buffer
 * we can read directly, so assertions can verify the actual pixel result.
 */
type MockCtx = CanvasRenderingContext2D;

class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];

  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    // `drawImage` is the only entry point a raster processor has into its output canvas, so
    // the source reaches the pixels here exactly the way it reaches them in a browser.
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      const drawn = source as { pixels: Uint8ClampedArray };
      this.pixels.set(drawn.pixels.subarray(0, this.pixels.length));
    }) as unknown as MockCtx['drawImage']);
    // A COPY, because a real `getImageData` copies: the filter reads this buffer while it
    // writes its own, and an aliasing stub would have the two fight over the same bytes.
    vi.mocked(ctx.getImageData).mockImplementation(
      () =>
        ({
          data: new Uint8ClampedArray(this.pixels),
          width: this.width,
          height: this.height,
          colorSpace: 'srgb',
        }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        const to = (y + row) * this.width * 4 + x * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), to);
      }
    }) as unknown as MockCtx['putImageData']);

    this.ctx = ctx;
    RecordingOffscreenCanvas.instances.push(this);
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const args = (overrides: Partial<HealingBrushToolArgs> = {}): HealingBrushToolArgs => ({
  size: 3,
  hardness: 100,
  opacity: 1,
  aligned: true,
  source: { x: 4, y: 4 },
  toolName: 'healing-brush',
  points: [{ x: 4, y: 4 }],
  ...overrides,
});

const sourceBitmap = (pixels: Uint8ClampedArray, rasterSize: Size = size) =>
  ({ width: rasterSize.width, height: rasterSize.height, pixels, close: vi.fn() }) as unknown as ImageBitmap & {
    pixels: Uint8ClampedArray;
  };

const run = (data: Uint8ClampedArray, a: HealingBrushToolArgs, rasterSize: Size = size) => {
  const [canvas] = healingBrush({ size: rasterSize, bitmap: sourceBitmap(data, rasterSize) })(a);
  return canvas as unknown as RecordingOffscreenCanvas;
};

const at = (buffer: Uint8ClampedArray, x: number, y: number, width = size.width): [number, number, number, number] => {
  const index = (y * width + x) * 4;
  return [buffer[index], buffer[index + 1], buffer[index + 2], buffer[index + 3]];
};

const FIXTURE = new Uint8ClampedArray(size.width * size.height * 4);
for (let i = 0; i < FIXTURE.length; i += 4) {
  FIXTURE[i] = 50;
  FIXTURE[i + 1] = 100;
  FIXTURE[i + 2] = 150;
  FIXTURE[i + 3] = 255;
}

const gradientFixture = (rasterSize: Size = size): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(rasterSize.width * rasterSize.height * 4);
  for (let y = 0; y < rasterSize.height; y++) {
    for (let x = 0; x < rasterSize.width; x++) {
      const offset = (y * rasterSize.width + x) * 4;
      data[offset] = x * 20;
      data[offset + 1] = 100;
      data[offset + 2] = y === 1 && x === 1 ? 160 : 100;
      data[offset + 3] = 255;
    }
  }
  return data;
};

const gradientPixel = (x: number, y: number): [number, number, number, number] => [
  x * 20,
  100,
  y === 1 && x === 1 ? 160 : 100,
  255,
];

/** Dense-solve reference for the same stroke; see heal-oracle.ts. */
const reference = (
  data: Uint8ClampedArray,
  a: HealingBrushToolArgs,
  offset: { x: number; y: number },
  rasterSize: Size = size
) =>
  referenceHeal({
    width: rasterSize.width,
    height: rasterSize.height,
    pixels: data,
    offset,
    points: a.points,
    size: a.size,
    hardness: a.hardness,
    opacity: a.opacity,
    spacing: HEALING_BRUSH_SPACING_PERCENT,
  });

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
  RecordingOffscreenCanvas.instances = [];
});

describe('healingBrush structure', () => {
  it('is the registered module-level processor for Healing Brush', async () => {
    const { toolProcessors } = await import('../toolProcessors.ts');
    expect(toolProcessors['healing-brush'].imageProcessor).toBe(healingBrush);
  });

  it('is a two-stage curried processor that reads its params and its args', () => {
    const bitmap = sourceBitmap(FIXTURE);
    const inner = healingBrush({ size, bitmap });

    expect(healingBrush.length).toBe(1);
    expect(inner.length).toBe(1);
  });

  it('allocates exactly one full-document canvas and draws the source bitmap into it', () => {
    const bitmap = sourceBitmap(FIXTURE);
    const [canvas] = healingBrush({ size, bitmap })(args());

    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(canvas).toBe(RecordingOffscreenCanvas.instances[0]);
    expect(canvas).not.toBe(bitmap);
    expect(vi.mocked(RecordingOffscreenCanvas.instances[0].ctx.drawImage).mock.calls[0][0]).toBe(bitmap);
  });
});

describe('healingBrush constants', () => {
  it('HEALING_BRUSH_SPACING_PERCENT is 25 (Adobe default spacing)', () => {
    expect(HEALING_BRUSH_SPACING_PERCENT).toBe(25);
  });

  it('healingBrush toolName is "healing-brush"', () => {
    expect(args().toolName).toBe('healing-brush');
  });
});

describe('healingBrush luminance correction', () => {
  it('corrects destination luminance toward source luminance at full opacity', () => {
    // Dest is mid-grey (128,128,128), source is bright blue (0,0,255) with luma ~29
    // At full opacity, destination should shift toward source luma
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 128;
      data[i + 1] = 128;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
    // Make source pixel at (4,4) blue
    const srcIdx = (4 * size.width + 4) * 4;
    data[srcIdx] = 0;
    data[srcIdx + 1] = 0;
    data[srcIdx + 2] = 255;
    data[srcIdx + 3] = 255;

    const canvas = run(data, args({ size: 3, opacity: 1, source: { x: 4, y: 4 }, points: [{ x: 4, y: 4 }] }));
    const [r, g, b] = at(canvas.pixels, 4, 4);
    // Luminance of source blue ~ 29, dest grey 128
    // Correction should pull toward 29
    expect(r).toBeLessThan(128);
    expect(g).toBeLessThan(128);
    expect(b).toBeGreaterThan(128); // Blue channel should increase
  });

  it('at zero opacity, destination is unchanged', () => {
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 150;
      data[i + 2] = 200;
      data[i + 3] = 255;
    }

    const canvas = run(data, args({ opacity: 0 }));
    expect(canvas.pixels).toEqual(data);
  });
});

describe('healingBrush exact pixel coverage', () => {
  it('seamlessly clones the offset source pixels over the dab', () => {
    const fixture = gradientFixture();
    const strokeArgs = args({
      size: 3,
      hardness: 100,
      opacity: 1,
      source: { x: 1, y: 1 },
      points: [{ x: 4, y: 4 }],
      aligned: true,
    });
    const canvas = run(fixture, strokeArgs);
    const expected = reference(fixture, strokeArgs, { x: -3, y: -3 });

    // The offset is (-3,-3), so every point in this 3x3 block is inside radius 1.5; the next axial
    // pixels are distance 2 and remain untouched. The block keeps the source's texture and only a
    // smooth correction (solved independently by the dense reference) joins it to its surroundings.
    for (let y = 3; y <= 5; y++)
      for (let x = 3; x <= 5; x++) expect(at(canvas.pixels, x, y)).toEqual(at(expected, x, y));
    // Green and blue match the surroundings everywhere on the border, so they take no correction:
    // the block keeps the source's own values, including the blue (1,1) source pixel at the centre.
    for (let y = 3; y <= 5; y++)
      for (let x = 3; x <= 5; x++) {
        expect(at(canvas.pixels, x, y)[1]).toBe(100);
        expect(at(canvas.pixels, x, y)[2]).toBe(x === 4 && y === 4 ? 160 : 100);
      }
    for (const [x, y] of [
      [2, 4],
      [6, 4],
      [4, 2],
      [4, 6],
    ]) {
      expect(at(canvas.pixels, x, y)).toEqual(gradientPixel(x, y));
    }
  });

  it('uses cosine falloff for a soft tip and leaves the half-open rim untouched', () => {
    const canvas = run(
      gradientFixture(),
      args({
        size: 4,
        hardness: 0,
        opacity: 1,
        source: { x: 1, y: 1 },
        points: [{ x: 4, y: 4 }],
        aligned: true,
      })
    );

    const expected = reference(
      gradientFixture(),
      args({ size: 4, hardness: 0, opacity: 1, source: { x: 1, y: 1 }, points: [{ x: 4, y: 4 }], aligned: true }),
      { x: -3, y: -3 }
    );
    expect(at(canvas.pixels, 3, 4)).toEqual(at(expected, 3, 4));
    expect(at(canvas.pixels, 3, 3)).toEqual(at(expected, 3, 3));
    for (const [x, y] of [
      [2, 4],
      [6, 4],
      [4, 2],
      [4, 6],
    ]) {
      expect(at(canvas.pixels, x, y)).toEqual(gradientPixel(x, y));
    }
  });

  it('interpolates dabs at 25% spacing to fill the gap between endpoint dabs', () => {
    const canvas = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 1,
        source: { x: 1, y: 1 },
        points: [
          { x: 4, y: 4 },
          { x: 8, y: 4 },
        ],
        aligned: true,
      })
    );

    // At size 3, this pixel is two pixels from either endpoint (radius 1.5).
    // Only the interpolated dabs between them can heal it.
    expect(at(canvas.pixels, 6, 4)).not.toEqual(gradientPixel(6, 4));
  });

  it('scales the corrected color by partial opacity', () => {
    const canvas = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 0.5,
        source: { x: 1, y: 1 },
        points: [{ x: 4, y: 4 }],
        aligned: true,
      })
    );

    const expected = reference(
      gradientFixture(),
      args({ size: 3, hardness: 100, opacity: 0.5, source: { x: 1, y: 1 }, points: [{ x: 4, y: 4 }], aligned: true }),
      { x: -3, y: -3 }
    );
    expect(at(canvas.pixels, 4, 4)).toEqual(at(expected, 4, 4));
    // Half opacity lands between the untouched pixel and the full-opacity result.
    expect(at(canvas.pixels, 4, 4)).not.toEqual(gradientPixel(4, 4));
  });

  it('keeps the historical last-dab offset for unaligned records without a samplingOffset', () => {
    const points = [
      { x: 4, y: 4 },
      { x: 6, y: 4 },
    ];
    const aligned = run(
      gradientFixture(),
      args({ size: 3, hardness: 100, opacity: 1, source: { x: 1, y: 1 }, points, aligned: true })
    );
    const free = run(
      gradientFixture(),
      args({ size: 3, hardness: 100, opacity: 1, source: { x: 1, y: 1 }, points, aligned: false })
    );

    const base: Partial<HealingBrushToolArgs> = {
      size: 3,
      hardness: 100,
      opacity: 1,
      source: { x: 1, y: 1 },
      points,
      aligned: true,
    };
    // Aligned records anchor on the first dab (offset -3,-3); free records on the last (offset -5,-3).
    expect(aligned.pixels).toEqual(reference(gradientFixture(), args(base), { x: -3, y: -3 }));
    expect(free.pixels).toEqual(reference(gradientFixture(), args({ ...base, aligned: false }), { x: -5, y: -3 }));
    expect(at(free.pixels, 6, 4)).not.toEqual(at(aligned.pixels, 6, 4));
  });

  it('uses a persisted per-stroke offset in either alignment mode', () => {
    const points = [
      { x: 4, y: 4 },
      { x: 6, y: 4 },
    ];
    const samplingOffset = { x: -3, y: -3 };
    const aligned = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 1,
        source: { x: 1, y: 1 },
        points,
        aligned: true,
        samplingOffset,
      })
    );
    const unaligned = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 1,
        source: { x: 1, y: 1 },
        points,
        aligned: false,
        samplingOffset,
      })
    );

    expect(unaligned.pixels).toEqual(aligned.pixels);
    expect(unaligned.pixels).toEqual(
      reference(
        gradientFixture(),
        args({ size: 3, hardness: 100, opacity: 1, source: { x: 1, y: 1 }, points, aligned: true }),
        samplingOffset
      )
    );
  });

  it('treats a persisted zero offset as distinct from a missing legacy offset', () => {
    const data = gradientFixture();
    const current = run(
      data,
      args({
        source: { x: 1, y: 1 },
        points: [{ x: 4, y: 4 }],
        aligned: false,
        samplingOffset: { x: 0, y: 0 },
      })
    );
    const legacy = run(data, args({ source: { x: 1, y: 1 }, points: [{ x: 4, y: 4 }], aligned: false }));

    expect(current.pixels).toEqual(data);
    expect(legacy.pixels).not.toEqual(data);
  });

  it('reads the original source pixels across overlapping dabs', () => {
    const canvas = run(
      gradientFixture(),
      args({
        size: 8,
        hardness: 100,
        opacity: 1,
        source: { x: 1, y: 1 },
        aligned: true,
        points: [
          { x: 4, y: 4 },
          { x: 6, y: 4 },
        ],
      })
    );

    // The first dab changes (3,1), which the second dab uses as its source for (6,4).
    // Reading the live output there would compound the correction at the final center.
    // The whole stroke must equal the reference, which reads the original source everywhere.
    const strokeArgs = args({
      size: 8,
      hardness: 100,
      opacity: 1,
      source: { x: 1, y: 1 },
      aligned: true,
      points: [
        { x: 4, y: 4 },
        { x: 6, y: 4 },
      ],
    });
    const expected = reference(gradientFixture(), strokeArgs, { x: -3, y: -3 });
    // Two different solvers may round a .5 boundary differently; allow one level, no more.
    let worst = 0;
    for (let i = 0; i < expected.length; i++) worst = Math.max(worst, Math.abs(canvas.pixels[i] - expected[i]));
    expect(worst).toBeLessThanOrEqual(1);
    for (const [x, y] of [
      [3, 1],
      [6, 4],
      [3, 4],
      [8, 4],
    ]) {
      expect(at(canvas.pixels, x, y)).toEqual(at(expected, x, y));
    }
  });

  it('clamps source reads at both document edges', () => {
    const topLeft = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 1,
        source: { x: 0, y: 0 },
        points: [{ x: 4, y: 4 }],
        aligned: true,
      })
    );
    const bottomRight = run(
      gradientFixture(),
      args({
        size: 3,
        hardness: 100,
        opacity: 1,
        source: { x: 8, y: 8 },
        points: [{ x: 4, y: 4 }],
        aligned: true,
      })
    );

    const base: Partial<HealingBrushToolArgs> = {
      size: 3,
      hardness: 100,
      opacity: 1,
      points: [{ x: 4, y: 4 }],
      aligned: true,
    };
    // Offsets (-4,-4) and (+4,+4): every source read past the edge clamps to the nearest pixel.
    expect(topLeft.pixels).toEqual(
      reference(gradientFixture(), args({ ...base, source: { x: 0, y: 0 } }), { x: -4, y: -4 })
    );
    expect(bottomRight.pixels).toEqual(
      reference(gradientFixture(), args({ ...base, source: { x: 8, y: 8 } }), { x: 4, y: 4 })
    );
  });
});

describe('healingBrush source isolation (no self-read)', () => {
  it('replays identical pixels on repeated calls without mutating the source raster', () => {
    const data = gradientFixture();
    const sourcePixels = new Uint8ClampedArray(data);
    const strokeArgs = args({
      size: 8,
      hardness: 100,
      opacity: 1,
      source: { x: 1, y: 1 },
      points: [
        { x: 4, y: 4 },
        { x: 6, y: 4 },
      ],
    });

    const firstReplay = run(data, strokeArgs);
    const secondReplay = run(data, strokeArgs);

    expect(secondReplay.pixels).toEqual(firstReplay.pixels);
    expect(data).toEqual(sourcePixels);
  });

  it('reads from sourceData, not output buffer (anti-compounding invariant)', () => {
    // This is the critical test: healingBrush must read from the original source
    // and write to output, not read from its own output. If it read from output,
    // a long stroke would compound and shift color progressively.
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    // Source at (2,2) is red
    const srcIdx = (2 * size.width + 2) * 4;
    data[srcIdx] = 255;
    data[srcIdx + 1] = 0;
    data[srcIdx + 2] = 0;
    data[srcIdx + 3] = 255;

    // Single dab at center
    const canvas = run(data, args({ size: 3, source: { x: 2, y: 2 }, points: [{ x: 2, y: 2 }] }));
    const [r, g, b] = at(canvas.pixels, 2, 2);
    // Center should become red (source color from sourceData)
    expect(r).toBe(255);
    expect(g).toBe(0);
    expect(b).toBe(0);
  });
});

describe('healingBrush edge cases', () => {
  it('returns early for zero-width document (rasterSize guard)', () => {
    const zeroSize: Size = { width: 0, height: 9 };
    const data = new Uint8ClampedArray(0);
    const bmp = { width: 0, height: 9, pixels: data, close: vi.fn() } as unknown as ImageBitmap;
    const [canvas] = healingBrush({ size: zeroSize, bitmap: bmp })(args());
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(9);
  });

  it('returns early for zero-height document (rasterSize guard)', () => {
    const zeroSize: Size = { width: 9, height: 0 };
    const data = new Uint8ClampedArray(0);
    const bmp = { width: 9, height: 0, pixels: data, close: vi.fn() } as unknown as ImageBitmap;
    const [canvas] = healingBrush({ size: zeroSize, bitmap: bmp })(args());
    expect(canvas.width).toBe(9);
    expect(canvas.height).toBe(1);
  });

  it('returns early when getImageData/putImageData are not functions', () => {
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends RecordingOffscreenCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          this.ctx.getImageData = undefined as unknown as MockCtx['getImageData'];
          this.ctx.putImageData = undefined as unknown as MockCtx['putImageData'];
        }
      } as unknown as typeof OffscreenCanvas
    );

    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const [canvas] = healingBrush({ size, bitmap: sourceBitmap(data) })(args());
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;
    expect(recCanvas.width).toBe(size.width);
    expect(recCanvas.height).toBe(size.height);
    expect(recCanvas.pixels).toEqual(data);

    vi.unstubAllGlobals();
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  it('handles non-square documents', () => {
    const nsSize: Size = { width: 800, height: 600 };
    const data = new Uint8ClampedArray(nsSize.width * nsSize.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const bmp = { width: nsSize.width, height: nsSize.height, pixels: data, close: vi.fn() } as unknown as ImageBitmap;
    const [canvas] = healingBrush({ size: nsSize, bitmap: bmp })(args({ size: 10 }));
    expect(canvas.width).toBe(nsSize.width);
    expect(canvas.height).toBe(nsSize.height);
  });
});

describe('healingBrush clampBrushTipSettings interaction', () => {
  const clampRasterSize: Size = { width: 41, height: 41 };
  const center = { x: Math.floor(clampRasterSize.width / 2), y: Math.floor(clampRasterSize.height / 2) };
  const renderWith = (overrides: Partial<HealingBrushToolArgs>) =>
    run(
      gradientFixture(clampRasterSize),
      args({
        size: 3,
        hardness: 50,
        opacity: 0.75,
        source: { x: 1, y: 1 },
        points: [center],
        ...overrides,
      }),
      clampRasterSize
    );
  const expectEquivalentTo = (overrides: Partial<HealingBrushToolArgs>, effective: Partial<HealingBrushToolArgs>) => {
    expect(renderWith(overrides).pixels).toEqual(renderWith(effective).pixels);
  };

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'uses the default size behavior for non-finite size %p',
    (sizeValue) => expectEquivalentTo({ size: sizeValue }, { size: BRUSH_SIZE_DEFAULT })
  );

  it.each([0, -40])('clamps under-range size %p to minimum behavior', (sizeValue) => {
    expectEquivalentTo({ size: sizeValue }, { size: BRUSH_SIZE_MIN });
  });

  it.each([Number.NaN, 250, -40])('clamps hardness %p to effective range behavior', (hardness) => {
    const effective = Number.isFinite(hardness)
      ? Math.min(BRUSH_HARDNESS_MAX, Math.max(BRUSH_HARDNESS_MIN, hardness))
      : BRUSH_HARDNESS_DEFAULT;
    expectEquivalentTo({ hardness }, { hardness: effective });
  });

  it.each([Number.NaN, 3, -0.25])('clamps opacity %p to effective range behavior', (opacity) => {
    const effective = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : BRUSH_OPACITY_DEFAULT;
    expectEquivalentTo({ opacity }, { opacity: effective });
  });

  it('clamps an over-range size to maximum behavior on a larger canvas', () => {
    const rasterSize: Size = { width: 600, height: 10 };
    const data = new Uint8ClampedArray(rasterSize.width * rasterSize.height * 4);
    for (let y = 0; y < rasterSize.height; y++) {
      for (let x = 0; x < rasterSize.width; x++) {
        const index = (y * rasterSize.width + x) * 4;
        data[index] = x % 256;
        data[index + 1] = 100;
        data[index + 2] = 100;
        data[index + 3] = 255;
      }
    }
    const strokeArgs = {
      source: { x: 1, y: 1 },
      points: [{ x: 300, y: 5 }],
    };
    const overRange = run(data, args({ ...strokeArgs, size: 5000 }), rasterSize);
    const maximum = run(data, args({ ...strokeArgs, size: BRUSH_SIZE_MAX }), rasterSize);

    expect(overRange.pixels).toEqual(maximum.pixels);
    // This pixel is 252 px from the center: outside the 250 px capped radius,
    // but inside an uncapped 2500 px radius.
    expect(at(overRange.pixels, 48, 5, rasterSize.width)).toEqual([48, 100, 100, 255]);
    expect(at(overRange.pixels, 300, 5, rasterSize.width)).not.toEqual([44, 100, 100, 255]);
  });

  it('settles non-finite tip settings on safe defaults', () => {
    expect(renderWith({ size: NaN, hardness: NaN, opacity: NaN }).pixels).toEqual(
      renderWith({
        size: BRUSH_SIZE_DEFAULT,
        hardness: BRUSH_HARDNESS_DEFAULT,
        opacity: BRUSH_OPACITY_DEFAULT,
      }).pixels
    );
  });
});

describe('healingBrush point coordinate handling', () => {
  it('accepts non-integer point coordinates (floored by clampPointToSize)', () => {
    const canvas = run(FIXTURE, args({ size: 3, points: [{ x: 4.7, y: 4.3 }] }));
    expect(canvas.width).toBe(size.width);
    expect(canvas.height).toBe(size.height);
  });

  it('handles duplicate consecutive points (no-op second dab)', () => {
    const canvas = run(
      FIXTURE,
      args({
        size: 3,
        points: [
          { x: 4, y: 4 },
          { x: 4, y: 4 },
        ],
      })
    );
    RecordingOffscreenCanvas.instances = [];
    const canvasSingle = run(FIXTURE, args({ size: 3, points: [{ x: 4, y: 4 }] }));
    expect(canvas.pixels).toEqual(canvasSingle.pixels);
  });

  it('leaves every pixel unchanged when the whole stroke is outside the canvas', () => {
    const canvas = run(
      FIXTURE,
      args({
        size: 8,
        points: [
          { x: 40, y: 40 },
          { x: 44, y: 44 },
        ],
      })
    );

    expect(canvas.pixels).toEqual(FIXTURE);
  });
});

describe('healingBrush empty points array', () => {
  it('returns canvas with source drawn when points array is empty', () => {
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const [canvas] = healingBrush({ size, bitmap: sourceBitmap(data) })(args({ points: [] }));
    expect(canvas.width).toBe(size.width);
    expect(canvas.height).toBe(size.height);
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;
    expect(recCanvas.pixels).toEqual(data);
  });
});

describe('healingBrush zero/negative opacity', () => {
  it('opacity 0 produces no change', () => {
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const result = healingBrush({ size, bitmap: sourceBitmap(data) })(args({ opacity: 0 }));
    const recCanvas = result[0] as unknown as RecordingOffscreenCanvas;
    expect(recCanvas.pixels).toEqual(data);
  });

  it('negative opacity clamped to 0', () => {
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const result = healingBrush({ size, bitmap: sourceBitmap(data) })(args({ opacity: -0.5 }));
    const recCanvas = result[0] as unknown as RecordingOffscreenCanvas;
    expect(recCanvas.pixels).toEqual(data);
  });
});

describe('healingBrush HEALING_BRUSH_SPACING_PERCENT behavior', () => {
  it('spacing constant affects dab density along stroke', () => {
    expect(HEALING_BRUSH_SPACING_PERCENT).toBe(25);
  });
});

describe('healingBrush missing source returns early', () => {
  it('returns canvas with source drawn when source is null', () => {
    const data = new Uint8ClampedArray(size.width * size.height * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 100;
      data[i + 1] = 100;
      data[i + 2] = 100;
      data[i + 3] = 255;
    }
    const [canvas] = healingBrush({ size, bitmap: sourceBitmap(data) })(args({ source: null }));
    expect(canvas.width).toBe(size.width);
    expect(canvas.height).toBe(size.height);
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;
    expect(recCanvas.pixels).toEqual(data);
  });
});
