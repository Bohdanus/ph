import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invert, invertPixels } from '../invert.ts';
import { curves } from '../curves.ts';
import { IDENTITY_CURVES, applyCurvesLuts, buildCurvesLuts, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { createSelectionAlphaMask, createSelectionRegionMask } from '../../util/selection.ts';
import { encodeRasterSelectionMask, MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import type { BitmapSource, PositionedRasterSelectionMask, Size } from '../../contexts/general-types.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

/**
 * PEWORK-2073: Invert and Curves build a packed selection's coverage over its bounds only. The oracle is the processor
 * they replaced: the same pixel function over the whole raster with the whole-raster mask.
 */
vi.mock('../../util/selection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/selection.ts')>();
  return {
    ...actual,
    createSelectionAlphaMask: vi.fn(actual.createSelectionAlphaMask),
    createSelectionRegionMask: vi.fn(actual.createSelectionRegionMask),
  };
});

type Selection = {
  points: { x: number; y: number }[][];
  rasterMask?: PositionedRasterSelectionMask;
  featherRadius: number;
  antiAlias: boolean;
};

class PixelOffscreenCanvas {
  static seed: Uint8ClampedArray = new Uint8ClampedArray();
  static instances: PixelOffscreenCanvas[] = [];

  buffer = PixelOffscreenCanvas.seed.slice();
  readonly ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn((..._rect: number[]) => ({ data: this.buffer.slice() })),
    putImageData: vi.fn((imageData: { data: Uint8ClampedArray }, ..._at: number[]) => this.buffer.set(imageData.data)),
  };

  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    PixelOffscreenCanvas.instances.push(this);
  }

  /** Only the output has a context, so a polygon mask is rasterized on the CPU. */
  getContext() {
    return PixelOffscreenCanvas.instances[0] === this ? this.ctx : null;
  }
}

/** Asymmetric colours with opaque, transparent and partly transparent pixels. */
const pattern = ({ width, height }: Size) => {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 11;
  for (let offset = 0; offset < data.length; offset += 1) {
    seed = (seed * 48271) % 2147483647;
    data[offset] = seed % 256;
    if (offset % 4 === 3 && seed % 3 !== 0) data[offset] = seed % 3 === 1 ? 255 : 0;
  }
  return data;
};

/** A slanted, holed shape that reaches all four edges of its own rectangle. */
const shapedMask = (x: number, y: number, width = 23, height = 17): PositionedRasterSelectionMask => {
  const bytes = new Uint8Array(width * height);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const inside = column / width + row / height <= 1.1;
      const hole = (column - width / 3) ** 2 + (row - height / 3) ** 2 < (height / 6) ** 2;
      const corner = column === width - 1 && row === height - 1;
      bytes[row * width + column] = (inside && !hole) || corner ? 1 : 0;
    }
  }
  return { ...encodeRasterSelectionMask(bytes, width, height, { x: 0, y: 0, width, height })!, x, y };
};

const adjustment: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0.1],
    [0.4, 0.7],
    [1, 0.9],
  ],
  red: [
    [0, 1],
    [1, 0],
  ],
  blue: [
    [0, 0],
    [0.5, 0.2],
    [1, 1],
  ],
};
const luts = buildCurvesLuts(adjustment);

const tools = [
  { name: 'invert', processor: invert, args: {}, pixels: invertPixels },
  {
    name: 'curves',
    processor: curves,
    args: { curves: adjustment },
    pixels: (data: Uint8ClampedArray, mask: Uint8Array | null) => applyCurvesLuts(data, luts, mask),
  },
] as const;
type Tool = (typeof tools)[number];

const run = (tool: Tool, size: Size, source: Uint8ClampedArray, selection?: Selection) => {
  PixelOffscreenCanvas.seed = source;
  PixelOffscreenCanvas.instances = [];
  const bitmap = createMockImageBitmap(size.width, size.height) as unknown as BitmapSource;
  const args = { toolName: tool.name, ...tool.args, ...(selection ? { selection } : {}) };
  tool.processor({ size, bitmap })(args as unknown as ToolArgs);
  return PixelOffscreenCanvas.instances[0]!;
};

const wholeRaster = (tool: Tool, size: Size, source: Uint8ClampedArray, selection?: Selection) => {
  const data = source.slice();
  tool.pixels(data, selection ? createSelectionAlphaMask(selection, size, selection) : null);
  return data;
};

const bytes = (data: Uint8ClampedArray) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

/** Compare one run with the oracle and report which of the two mask builders the processor used. */
const compare = (tool: Tool, size: Size, source: Uint8ClampedArray, selection?: Selection) => {
  const expected = wholeRaster(tool, size, source, selection);
  vi.mocked(createSelectionAlphaMask).mockClear();
  vi.mocked(createSelectionRegionMask).mockClear();
  const output = run(tool, size, source, selection);
  expect(output.ctx.getImageData.mock.calls).toEqual([[0, 0, size.width, size.height]]);
  expect(output.ctx.putImageData.mock.calls.map(([, ...at]) => at)).toEqual([[0, 0]]);
  expect(bytes(output.buffer).equals(bytes(expected)), `${tool.name} ${JSON.stringify(selection)}`).toBe(true);
  return {
    changed: !bytes(output.buffer).equals(bytes(source)),
    region: vi.mocked(createSelectionRegionMask).mock.calls.length,
    whole: vi.mocked(createSelectionAlphaMask).mock.calls.length,
  };
};

const triangle = [
  [
    { x: 2.5, y: 3 },
    { x: 40, y: 8.25 },
    { x: 11, y: 39 },
  ],
];

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(tools)('$name inside a packed selection', (tool) => {
  const size = { width: 61, height: 47 };
  const source = pattern(size);

  it.each([
    ['on the pixel grid', 9, 11, true],
    ['between pixels', 9.25, 11.5, true],
    ['at the near corner', 0, 0, true],
    ['at the far corner', 38, 30, true],
    ['off the top left', -7, -5, true],
    ['off the top left between pixels', -7.4, -5.6, true],
    ['off the bottom right', 50.75, 40.3, true],
    ['half a pixel inside the left edge', -22.5, 3, true],
    ['against the outside of the left edge', -23, 3, false],
    ['against the outside of the right edge', 61, 10, false],
    ['far outside', 100, 100, false],
  ])('gives the whole-raster bytes for a mask %s', (_name, x, y, reaches) => {
    for (const featherRadius of [0, 0.4, 1, 2.5, 7, 250]) {
      for (const antiAlias of [true, false]) {
        const used = compare(tool, size, source, {
          points: [],
          rasterMask: shapedMask(x, y),
          featherRadius,
          antiAlias,
        });
        expect([used.region, used.whole]).toEqual([1, 0]);
        if (!reaches) expect(used.changed).toBe(false);
        else if (featherRadius < 7) expect(used.changed).toBe(true);
      }
    }
  });

  it('gives the whole-raster bytes for a wide feather whose halo stays inside the raster', () => {
    const large = { width: 700, height: 620 };
    const used = compare(tool, large, pattern(large), {
      points: [],
      rasterMask: shapedMask(300.5, 290.25, 61, 53),
      featherRadius: 250,
      antiAlias: true,
    });
    expect([used.region, used.whole, used.changed]).toEqual([1, 0, true]);
  });

  it.each<[string, Selection]>([
    ['a polygon', { points: triangle, featherRadius: 3, antiAlias: true }],
    [
      'unreadable packed data, which falls back to its outline',
      {
        points: triangle,
        rasterMask: { width: 23, height: 17, x: 4, y: 4, data: 'AAAA' },
        featherRadius: 2,
        antiAlias: true,
      },
    ],
    ['a negative feather', { points: [], rasterMask: shapedMask(9, 11), featherRadius: -1, antiAlias: true }],
    [
      'a feather past the distance transform',
      { points: [], rasterMask: shapedMask(100, 100), featherRadius: 2_000_000, antiAlias: true },
    ],
  ])('keeps the whole-raster mask for %s', (_name, selection) => {
    const used = compare(tool, size, source, selection);
    expect([used.region, used.whole]).toEqual([0, 1]);
    expect(used.changed).toBe(true);
  });

  it('builds no mask without a selection', () => {
    const used = compare(tool, size, source);
    expect([used.region, used.whole, used.changed]).toEqual([0, 0, true]);
  });
});

/** One rectangle on whole pixels, as the marquee commits it, 20 by 14 unless told. */
const rectangle = (x: number, y: number, featherRadius = 0, antiAlias = true, width = 20, height = 14): Selection => ({
  points: [
    [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ],
  ],
  featherRadius,
  antiAlias,
});

// PEWORK-2117: the ordinary marquee is read only where it can reach.
describe.each(tools)('$name inside one rectangle on whole pixels', (tool) => {
  const size = { width: 61, height: 47 };
  const source = pattern(size);

  it.each([
    ['inside', 9, 11, true],
    ['off the top left', -7, -5, true],
    ['off the bottom right', 50, 40, true],
    ['far outside', 100, 100, false],
  ])('gives the whole-raster bytes for one %s', (_name, x, y, reaches) => {
    for (const featherRadius of [0, 0.4, 2.5, 7, 250]) {
      for (const antiAlias of [true, false]) {
        const used = compare(tool, size, source, rectangle(x, y, featherRadius, antiAlias));
        expect(used.whole).toBe(0);
        expect(used.region).toBe(reaches ? 1 : 0);
        if (!reaches) expect(used.changed).toBe(false);
        else if (featherRadius < 7) expect(used.changed).toBe(true);
      }
    }
  });

  const slanted = rectangle(9, 11, 2);
  slanted.points[0]![2] = { x: 40, y: 39 };

  it.each<[string, Selection]>([
    ['a corner between pixels', rectangle(9.5, 11, 2)],
    ['an outline that is not a rectangle', slanted],
    ['no anti-alias flag', { ...rectangle(9, 11, 2), antiAlias: undefined as unknown as boolean }],
    ['no feather radius', { ...rectangle(9, 11), featherRadius: undefined as unknown as number }],
    ['a negative feather', rectangle(9, 11, -1)],
    ['a feather past the distance transform', rectangle(9, 11, 2_000_000)],
  ])('keeps the whole-raster mask for %s', (_name, selection) => {
    const used = compare(tool, size, source, selection);
    expect([used.region, used.whole]).toEqual([0, 1]);
  });
});

describe('the memory a small selection on a large raster takes', () => {
  /** The longest byte or float array allocated while `work` runs. */
  const longestAllocation = (work: () => void) => {
    let longest = 0;
    const recording = <T extends Uint8ArrayConstructor | Float32ArrayConstructor>(Base: T): T =>
      new Proxy(Base, {
        construct(target, args, newTarget) {
          const array = Reflect.construct(target, args, newTarget) as { length: number };
          longest = Math.max(longest, array.length);
          return array;
        },
      });
    const originals = { Uint8Array, Float32Array };
    vi.stubGlobal('Uint8Array', recording(originals.Uint8Array));
    vi.stubGlobal('Float32Array', recording(originals.Float32Array));
    try {
      work();
    } finally {
      vi.stubGlobal('Uint8Array', originals.Uint8Array);
      vi.stubGlobal('Float32Array', originals.Float32Array);
    }
    return longest;
  };

  it('follows the selection and its halo, not the raster', () => {
    const size = { width: 1600, height: 1200 };
    const source = new Uint8ClampedArray(size.width * size.height * 4).fill(200);
    const selection = { points: [], rasterMask: shapedMask(700, 500, 128, 128), featherRadius: 250, antiAlias: true };

    expect(longestAllocation(() => run(tools[0], size, source, selection))).toBe(628 * 628);
    // The same measurement sees the whole-raster mask a polygon still takes.
    const polygon = { points: triangle, featherRadius: 250, antiAlias: true };
    expect(longestAllocation(() => run(tools[0], size, source, polygon))).toBe(size.width * size.height);
  });
});

describe('a selection at the selection pixel limit', () => {
  /** One row of `width` selected pixels. */
  const strip = (width: number): PositionedRasterSelectionMask => {
    const packed = Buffer.alloc(Math.ceil(width / 8), 0xff);
    if (width % 8) packed[packed.length - 1] = (1 << (width % 8)) - 1;
    return { width, height: 1, x: 1, y: 0, data: packed.toString('base64') };
  };

  it.each([
    ['takes the region path up to the limit', MAX_RASTER_SELECTION_PIXELS - 2, [1, 0]],
    ['keeps the whole-raster mask past it', MAX_RASTER_SELECTION_PIXELS - 1, [0, 1]],
  ])(
    '%s',
    (_name, width, builders) => {
      const size = { width: MAX_RASTER_SELECTION_PIXELS + 4, height: 1 };
      const selection = { points: [], rasterMask: strip(width), featherRadius: 0, antiAlias: true };
      const used = compare(tools[0], size, new Uint8ClampedArray(size.width * 4).fill(90), selection);
      expect([used.region, used.whole, used.changed]).toEqual([...builders, true]);
    },
    60_000
  );
});
