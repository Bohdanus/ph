/**
 * PEWORK-2074: under a small packed selection the Gradient builds coverage and walks pixels over the selected region
 * only. Gradients are recorded in History, so the bytes must be the ones a whole-raster mask and walk gave. The oracle
 * below is that walk, written out: `createSelectionAlphaMask` over the whole raster, then every pixel of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gradient, type GradientToolArgs, type GradientType } from '../gradient.ts';
import type { BitmapSource, Point } from '../../contexts/general-types.ts';
import { blendPixel, fromHex } from '../../util/pixels.ts';
import * as pixels from '../../util/pixels.ts';
import * as selectionModule from '../../util/selection.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';
import { encodeRasterSelectionMask, MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';

type Size = { width: number; height: number };

const ALL_TYPES: readonly GradientType[] = ['linear', 'radial', 'angle', 'reflected', 'diamond'];

/** The processor's output surface, holding real bytes. */
let output: { data: Uint8ClampedArray; reads: number[][]; writes: number } | null = null;

/** Only the first canvas of a run has a context, so the polygon rasterizer takes its CPU path. */
class FirstCanvasOnly {
  static made = 0;
  private readonly first: boolean;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.first = FirstCanvasOnly.made++ === 0;
  }

  getContext() {
    if (!this.first) return null;
    const data = new Uint8ClampedArray(this.width * this.height * 4);
    const surface = { data, reads: [] as number[][], writes: 0 };
    output = surface;
    return {
      drawImage: (source: { data: Uint8ClampedArray }) => data.set(source.data),
      getImageData: (x: number, y: number, width: number, height: number) => {
        surface.reads.push([x, y, width, height]);
        return { data: new Uint8ClampedArray(data), width, height };
      },
      putImageData: (image: { data: Uint8ClampedArray }) => {
        surface.writes += 1;
        data.set(image.data);
      },
    };
  }
}

const freshRun = () => {
  FirstCanvasOnly.made = 0;
  output = null;
};

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', FirstCanvasOnly as unknown as typeof OffscreenCanvas);
  freshRun();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
};

/** Random colours; a quarter of the pixels transparent, a quarter opaque, the rest partly transparent. */
const sourceBytes = ({ width, height }: Size, seed = 11): Uint8ClampedArray => {
  const random = seeded(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = random() * 256;
    data[i + 1] = random() * 256;
    data[i + 2] = random() * 256;
    const kind = random();
    data[i + 3] = kind < 0.25 ? 0 : kind < 0.5 ? 255 : random() * 256;
  }
  return data;
};

/** A packed snapshot at `origin`, selected wherever `selected` says so inside a `width` x `height` box. */
const packed = (
  origin: Point,
  width: number,
  height: number,
  { featherRadius = 0, antiAlias = true } = {},
  selected: (x: number, y: number) => boolean = () => true
): SelectionProcessorSnapshot => {
  const bits = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) bits[y * width + x] = selected(x, y) ? 1 : 0;
  const encoded = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height });
  if (!encoded) throw new Error('the fixture mask selects nothing');
  return { points: [], rasterMask: { ...encoded, ...origin }, featherRadius, antiAlias };
};

const baseArgs: GradientToolArgs = {
  type: 'linear',
  from: { x: 3.25, y: -7.5 },
  to: { x: 51.5, y: 33 },
  colorA: '#c81e5a',
  colorB: '#0a9bf0',
  alpha: 0.85,
  toolName: 'gradient',
};

const clamp01 = (t: number) => (t > 0 ? (t < 1 ? t : 1) : 0);

const positionAt = (type: GradientType, { from, to }: GradientToolArgs, x: number, y: number): number => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  const px = x - from.x;
  const py = y - from.y;
  const along = px * dx + py * dy;
  const across = px * dy - py * dx;
  switch (type) {
    case 'radial':
      return Math.sqrt(px * px + py * py) / Math.sqrt(lengthSquared);
    case 'angle': {
      if (Math.abs(across) <= along * 1e-9) return 0;
      const angle = Math.atan2(across, along);
      return (angle < 0 ? angle + 2 * Math.PI : angle) / (2 * Math.PI);
    }
    case 'reflected':
      return Math.abs(along) / lengthSquared;
    case 'diamond':
      return (Math.abs(along) + Math.abs(across)) / lengthSquared;
    default:
      return along / lengthSquared;
  }
};

/** The processor as it was: coverage for the whole raster, and every pixel visited. */
const wholeRaster = (source: Uint8ClampedArray, size: Size, args: GradientToolArgs): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(source);
  const selection = args.selection;
  const mask = selection ? selectionModule.createSelectionAlphaMask(selection, size, selection) : null;
  const a = fromHex(args.reverse ? args.colorB : args.colorA);
  const b = fromHex(args.reverse ? args.colorA : args.colorB);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const coverage = mask ? mask[y * size.width + x]! / 255 : 1;
      if (!(coverage > 0)) continue;
      const t = clamp01(positionAt(args.type, args, x, y));
      const stop = { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: 255 };
      blendPixel(data, (y * size.width + x) * 4, stop, args.alpha * coverage);
    }
  }
  return data;
};

const run = (source: Uint8ClampedArray, size: Size, args: GradientToolArgs) => {
  freshRun();
  gradient({ size, bitmap: { ...size, data: source } as unknown as BitmapSource })(args);
  if (!output) throw new Error('the processor made no canvas');
  return output;
};

const differingBytes = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let differing = Math.abs(a.length - b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differing++;
  return differing;
};

/** Runs the processor and says which mask it built and what it walked, then checks the bytes against the oracle. */
const check = (size: Size, args: GradientToolArgs) => {
  const source = sourceBytes(size);
  const whole = vi.spyOn(selectionModule, 'createSelectionAlphaMask');
  const region = vi.spyOn(selectionModule, 'createSelectionRegionMask');
  const walk = vi.spyOn(pixels, 'forEachPixelInSize');
  const surface = run(source, size, args);
  const taken = { whole: whole.mock.calls.length, region: region.mock.calls.length, walked: walk.mock.calls[0]?.[0] };
  vi.restoreAllMocks();
  const expected = wholeRaster(source, size, args);
  expect(differingBytes(surface.data, expected), 'bytes differing from the whole-raster walk').toBe(0);
  // The raster itself is still read and written whole.
  expect(surface.reads).toEqual([[0, 0, size.width, size.height]]);
  expect(surface.writes).toBe(1);
  return { ...taken, changed: differingBytes(source, expected) };
};

const SIZE = { width: 64, height: 48 };

/** Holed, notched and speckled, with every edge of the box selected somewhere. */
const ring = (x: number, y: number) => !(x > 2 && x < 9 && y > 2 && y < 7) && (x * 7 + y * 13) % 11 !== 0;

describe('PEWORK-2074 the Gradient under a small packed selection', () => {
  const placements: [string, Point][] = [
    ['inside', { x: 21, y: 17 }],
    ['over the top left', { x: -5, y: -4 }],
    ['over the bottom right', { x: 57, y: 41 }],
    ['against the far corner', { x: 52, y: 38 }],
    ['at the origin', { x: 0, y: 0 }],
  ];

  describe.each(ALL_TYPES)('%s', (type) => {
    it.each(placements)('gives the whole-raster bytes with a mask %s', (_name, origin) => {
      for (const [featherRadius, antiAlias] of [
        [0, true],
        [0, false],
        [1, true],
        [3.5, false],
        [250, true],
      ] as const) {
        for (const reverse of [undefined, true] as const) {
          const selection = packed(origin, 12, 10, { featherRadius, antiAlias }, ring);
          const taken = check(SIZE, { ...baseArgs, type, reverse, selection });
          expect(taken).toMatchObject({ region: 1, whole: 0 });
          expect(taken.changed).toBeGreaterThan(0);
        }
      }
    });
  });

  it('walks the selected box and nothing else', () => {
    const taken = check(SIZE, { ...baseArgs, selection: packed({ x: 21, y: 17 }, 12, 10) });
    expect(taken.walked).toEqual({ x: 21, y: 17, width: 12, height: 10 });
    // Every pixel of a fully selected box changes, so a walk one pixel short or shifted would leave some behind.
    expect(taken.changed).toBeGreaterThan(12 * 10);
  });

  it.each(ALL_TYPES)('keeps a %s feather halo of 250 px on a raster larger than its reach', (type) => {
    const size = { width: 640, height: 600 };
    const selection = packed({ x: 40, y: 30 }, 16, 12, { featherRadius: 250 });
    const taken = check(size, {
      ...baseArgs,
      type,
      from: { x: 900, y: -40 },
      to: { x: 610.5, y: 577.25 },
      selection,
    });
    expect(taken).toMatchObject({ region: 1, whole: 0 });
    expect(taken.walked).toEqual({ x: 0, y: 0, width: 306, height: 292 });
    expect(taken.changed).toBeGreaterThan(0);
  });

  it('agrees over random masks, placements and drags', () => {
    const random = seeded(2074);
    const between = (low: number, high: number) => low + Math.floor(random() * (high - low));
    for (let index = 0; index < 120; index++) {
      const size = { width: between(1, 40), height: between(1, 40) };
      const width = between(1, 14);
      const height = between(1, 14);
      const bits = Array.from({ length: width * height }, () => random() < 0.6);
      bits[0] = true;
      const selection = packed(
        { x: between(-16, 44), y: between(-16, 44) },
        width,
        height,
        { featherRadius: [0, 0.5, 1, 2.25, 5, 250][index % 6]!, antiAlias: index % 4 < 2 },
        (x, y) => bits[y * width + x]!
      );
      const taken = check(size, {
        ...baseArgs,
        type: ALL_TYPES[index % ALL_TYPES.length]!,
        from: { x: random() * 80 - 20, y: random() * 80 - 20 },
        to: { x: random() * 80 - 20, y: random() * 80 - 20 },
        alpha: random(),
        selection,
      });
      expect(taken).toMatchObject({ region: 1, whole: 0 });
    }
  });

  it('paints nothing and builds no whole-raster mask when the box misses the raster', () => {
    const selection = packed({ x: 200, y: 10 }, 12, 10, { featherRadius: 250 });
    const taken = check(SIZE, { ...baseArgs, selection });
    expect(taken).toMatchObject({ region: 1, whole: 0, changed: 0 });
    expect(taken.walked).toMatchObject({ width: 0, height: 0 });
  });

  it('leaves the raster alone, without a mask, for a zero-length drag or an unreadable stop', () => {
    const selection = packed({ x: 21, y: 17 }, 12, 10);
    const source = sourceBytes(SIZE);
    const region = vi.spyOn(selectionModule, 'createSelectionRegionMask');
    for (const args of [
      { ...baseArgs, selection, to: baseArgs.from },
      { ...baseArgs, selection, colorB: 'nonsense' },
    ]) {
      const surface = run(source, SIZE, args);
      expect(differingBytes(surface.data, source)).toBe(0);
      expect(surface.writes).toBe(0);
    }
    expect(region).not.toHaveBeenCalled();
  });
});

// PEWORK-2117: the ordinary marquee, one rectangle on whole pixels.
describe('the Gradient inside one rectangle on whole pixels', () => {
  const rectangle = (x: number, y: number, featherRadius = 0, antiAlias = true): SelectionProcessorSnapshot => ({
    points: [
      [
        { x, y },
        { x: x + 20, y },
        { x: x + 20, y: y + 14 },
        { x, y: y + 14 },
      ],
    ],
    featherRadius,
    antiAlias,
  });

  describe.each(ALL_TYPES)('%s', (type) => {
    it.each([
      ['inside', 21, 17, true],
      ['off the top left', -7, -5, true],
      ['off the bottom right', 55, 40, true],
      ['far outside', 100, 100, false],
    ])('gives the whole-raster bytes for one %s, walking only its reach', (_name, x, y, reaches) => {
      for (const featherRadius of [0, 2.25, 250]) {
        for (const antiAlias of [true, false]) {
          for (const reverse of [undefined, true] as const) {
            const selection = rectangle(x, y, featherRadius, antiAlias);
            const taken = check(SIZE, { ...baseArgs, type, reverse, selection });
            expect(taken).toMatchObject({ region: reaches ? 1 : 0, whole: 0 });
            if (reaches) expect(taken.changed).toBeGreaterThan(0);
            else expect(taken.changed).toBe(0);
          }
        }
      }
    });
  });

  it('walks the rectangle and nothing else', () => {
    const taken = check(SIZE, { ...baseArgs, selection: rectangle(21, 17) });
    expect(taken.walked).toEqual({ x: 21, y: 17, width: 20, height: 14 });
  });

  const slanted = rectangle(9, 11, 2);
  slanted.points[0]![2] = { x: 40, y: 39 };

  it.each<[string, SelectionProcessorSnapshot]>([
    ['a corner between pixels', rectangle(9.5, 11, 2)],
    ['an outline that is not a rectangle', slanted],
    ['no anti-alias flag', { ...rectangle(9, 11, 2), antiAlias: undefined as unknown as boolean }],
    ['no feather radius', { ...rectangle(9, 11), featherRadius: undefined as unknown as number }],
    ['a negative feather', rectangle(9, 11, -3)],
    ['a feather past any distance', rectangle(9, 11, 3_000_000)],
  ])('builds the whole mask for %s', (_name, selection) => {
    const taken = check(SIZE, { ...baseArgs, selection });
    expect(taken).toMatchObject({ region: 0, whole: 1, walked: { x: 0, y: 0, ...SIZE } });
  });
});

describe('PEWORK-2074 selections that keep the whole-raster path', () => {
  const triangle = [
    [
      { x: 5, y: 4 },
      { x: 50, y: 9 },
      { x: 20, y: 40 },
    ],
  ];
  const good = packed({ x: 21, y: 17 }, 12, 10, { featherRadius: 2 }, ring);

  it.each<[string, SelectionProcessorSnapshot]>([
    ['a polygon', { points: triangle, featherRadius: 2, antiAlias: true }],
    ['unreadable packed data', { ...good, points: triangle, rasterMask: { ...good.rasterMask!, data: 'AAAA' } }],
    ['a fractional origin', { ...good, rasterMask: { ...good.rasterMask!, x: 21.5, y: 16.7 } }],
    ['no feather radius', { ...good, featherRadius: undefined as unknown as number }],
    ['a negative feather radius', { ...good, featherRadius: -3 }],
    ['a feather past any distance', { ...good, featherRadius: 3_000_000 }],
    ['no anti-alias flag', { ...good, antiAlias: undefined as unknown as boolean }],
  ])('builds the whole mask for %s', (_name, selection) => {
    for (const type of ALL_TYPES) {
      const taken = check(SIZE, { ...baseArgs, type, selection });
      expect(taken).toMatchObject({ region: 0, whole: 1, walked: { x: 0, y: 0, ...SIZE } });
    }
  });

  it('builds the whole mask when the region is over the selection pixel limit', () => {
    // One row, so that nothing here needs the raster the dimensions describe.
    const size = { width: MAX_RASTER_SELECTION_PIXELS + 8, height: 1 };
    const selection = packed({ x: 0, y: 0 }, 1, 1);
    const walk = vi.spyOn(pixels, 'forEachPixelInSize').mockImplementation(() => {});
    const whole = vi.spyOn(selectionModule, 'createSelectionAlphaMask').mockReturnValue(new Uint8Array(0));
    const region = vi.spyOn(selectionModule, 'createSelectionRegionMask');
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { drawImage: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData() {} };
        }
      }
    );
    const wide = packed({ x: 0, y: 0 }, MAX_RASTER_SELECTION_PIXELS, 1, { featherRadius: 1 }, (x) => x === 0);
    for (const [snapshot, built] of [
      [wide, 'whole'],
      [selection, 'region'],
    ] as const) {
      whole.mockClear();
      region.mockClear();
      gradient({ size, bitmap: {} as BitmapSource })({ ...baseArgs, selection: snapshot });
      expect(whole.mock.calls.length).toBe(built === 'whole' ? 1 : 0);
      expect(region.mock.calls.length).toBe(built === 'region' ? 1 : 0);
    }
    expect(walk).toHaveBeenCalledTimes(2);
  });

  it('builds no mask at all without a selection', () => {
    for (const type of ALL_TYPES) {
      const taken = check(SIZE, { ...baseArgs, type });
      expect(taken).toMatchObject({ region: 0, whole: 0, walked: { x: 0, y: 0, ...SIZE } });
    }
  });
});
