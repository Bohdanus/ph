/**
 * PEWORK-2102: the Dodge, Burn and Sponge hold a stroke's coverage for the dabs' own rectangle and walk only that. The
 * oracle is what they did before: the whole-raster field from `buildStrokeCoverage` and `clipCoverageToSelection`, and
 * each tool's per-pixel arithmetic over every pixel of it. Fields and buffers are compared byte for byte.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { burn, dodge, tonalAmount, DODGE_BURN_EXPOSURE_MAX, type DodgeBurnToolArgs } from '../dodgeBurn.ts';
import { chromaScale, sponge, spongeAmount, type SpongeToolArgs } from '../sponge.ts';
import {
  buildRegionalStrokeCoverage,
  buildStrokeCoverage,
  clipCoverageToSelection,
  clipRegionalCoverageToSelection,
  type RegionalStrokeCoverage,
} from '../../util/stroke-coverage.ts';
import { BRUSH_SPACING_DEFAULT, clampBrushTipSettings } from '../../util/brush-engine.ts';
import { computeLuma } from '../../util/magneticLasso.ts';
import { applyToneToRgba8, MAX_EXPOSURE_EV, type ToneOperation } from '../../util/scene-linear-tonal.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { BitmapSource, Point, Size } from '../../contexts/general-types.ts';

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Random = () => number;

const tip = (size: number, hardness: number) =>
  clampBrushTipSettings({ size, hardness, opacity: 1, spacing: BRUSH_SPACING_DEFAULT });

const packed = (random: Random, size: Size, featherRadius: number): SelectionProcessorSnapshot => {
  const width = 1 + Math.floor(random() * size.width);
  const height = 1 + Math.floor(random() * size.height);
  const bytes = new Uint8Array(Math.ceil((width * height) / 8));
  for (let bit = 0; bit < width * height; bit++) if (bit === 0 || random() < 0.6) bytes[bit >>> 3]! |= 1 << (bit & 7);
  const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  const x = Math.floor(random() * size.width) - 4;
  const y = Math.floor(random() * size.height) - 4;
  return { points: [], rasterMask: { width, height, data, x, y }, featherRadius, antiAlias: true };
};

const outline = (random: Random, size: Size, featherRadius: number): SelectionProcessorSnapshot => {
  const point = () => ({ x: random() * size.width, y: random() * size.height });
  return { points: [[point(), point(), point(), point()]], featherRadius, antiAlias: true };
};

const selectionFor = (random: Random, size: Size, kind: number): SelectionProcessorSnapshot | undefined => {
  if (kind === 0) return undefined;
  const feather = kind % 2 === 0 ? 0 : 1 + Math.floor(random() * 3);
  return kind <= 2 ? packed(random, size, feather) : outline(random, size, feather);
};

const stroke = (random: Random, size: Size) => {
  const coordinate = (extent: number) => Math.round((random() * 1.6 - 0.3) * extent * 4) / 4;
  const points: Point[] = Array.from({ length: 1 + Math.floor(random() * 4) }, () => ({
    x: coordinate(size.width),
    y: coordinate(size.height),
  }));
  return { points, size: 1 + Math.floor(random() * 14), hardness: Math.floor(random() * 101) };
};

/** The regional field laid back over the whole raster, as bytes, so that any difference at all shows. */
const spread = (size: Size, field: RegionalStrokeCoverage | null): Float32Array | null => {
  if (!field) return null;
  const { coverage, bounds } = field;
  const whole = new Float32Array(size.width * size.height);
  for (let row = 0; row < bounds.height; row++) {
    whole.set(
      coverage.subarray(row * bounds.width, (row + 1) * bounds.width),
      (bounds.y + row) * size.width + bounds.x
    );
  }
  return whole;
};

const firstDifference = (actual: ArrayBufferView, expected: ArrayBufferView): number => {
  const left = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
  const right = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
  return left.length === right.length ? left.findIndex((byte, index) => byte !== right[index]) : 0;
};

describe('a stroke field held for its own rectangle', () => {
  it('has the weights of the whole-raster field, with and without a selection', () => {
    const random = seeded(2102);
    const outcomes = { covered: 0, empty: 0, smaller: 0 };
    const coveredByKind = [0, 0, 0, 0, 0];

    for (let trial = 0; trial < 600; trial++) {
      const size = { width: 1 + Math.floor(random() * 40), height: 1 + Math.floor(random() * 30) };
      const { points, size: diameter, hardness } = stroke(random, size);
      const selection = selectionFor(random, size, trial % 5);
      const settings = tip(diameter, hardness);

      const whole = clipCoverageToSelection(buildStrokeCoverage(size, points, settings), size, selection);
      const field = clipRegionalCoverageToSelection(
        buildRegionalStrokeCoverage(size, points, settings),
        size,
        selection
      );

      expect(field === null, `trial ${trial}: null`).toBe(whole === null);
      if (!field) {
        outcomes.empty += 1;
        continue;
      }
      outcomes.covered += 1;
      coveredByKind[trial % 5]! += 1;
      if (field.coverage.length < size.width * size.height) outcomes.smaller += 1;
      expect(field.coverage.length, `trial ${trial}`).toBe(field.bounds.width * field.bounds.height);
      expect(firstDifference(spread(size, field)!, whole!), `trial ${trial}: weights`).toBe(-1);
    }

    expect(outcomes.covered).toBeGreaterThan(200);
    expect(outcomes.empty).toBeGreaterThan(50);
    expect(outcomes.smaller).toBeGreaterThan(100);
    for (const count of coveredByKind) expect(count).toBeGreaterThan(30);
  });

  it('is null for no points, an empty raster, dabs off the raster and coordinates that are not numbers', () => {
    const settings = tip(5, 50);
    const size = { width: 10, height: 10 };

    expect(buildRegionalStrokeCoverage(size, [], settings)).toBeNull();
    expect(buildRegionalStrokeCoverage({ width: 0, height: 10 }, [{ x: 1, y: 1 }], settings)).toBeNull();
    expect(buildRegionalStrokeCoverage(size, [{ x: 40, y: 1 }], settings)).toBeNull();
    expect(buildRegionalStrokeCoverage(size, [{ x: Number.NaN, y: 1 }], settings)).toBeNull();
  });

  it('leaves out a dab that is not a number and keeps the others', () => {
    const settings = tip(5, 50);
    const size = { width: 10, height: 10 };
    const points = [
      { x: Number.NaN, y: 1 },
      { x: 5, y: 5 },
    ];

    const field = buildRegionalStrokeCoverage(size, points, settings);
    const whole = buildStrokeCoverage(size, points, settings);

    expect(whole).not.toBeNull();
    expect(firstDifference(spread(size, field)!, whole!)).toBe(-1);
  });

  it('reads the extents of a size that computes them, and not an origin it carries', () => {
    const settings = tip(3, 100);
    const plain = buildStrokeCoverage({ width: 4, height: 4 }, [{ x: 1, y: 1 }], settings)!;
    class Computed {
      get width() {
        return 4;
      }
      get height() {
        return 4;
      }
    }

    for (const size of [new Computed(), { x: 2, y: 1, width: 4, height: 4 }]) {
      expect(firstDifference(buildStrokeCoverage(size, [{ x: 1, y: 1 }], settings)!, plain)).toBe(-1);
    }
  });
});

/** A canvas that reads back what was drawn on it and keeps what is put. */
class Surface {
  static made: Surface[] = [];
  readonly width: number;
  readonly height: number;
  readonly buffer: Uint8ClampedArray;
  readonly ctx: CanvasRenderingContext2D;
  private drawn = false;

  constructor(width: number, height: number) {
    // As a real canvas does with a fractional extent.
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    this.buffer = new Uint8ClampedArray(this.width * this.height * 4);
    this.ctx = createPixelCanvasContext(this);
    vi.mocked(this.ctx.drawImage).mockImplementation(((source: { pixels: Uint8ClampedArray }) => {
      this.buffer.set(source.pixels);
      this.drawn = true;
    }) as unknown as CanvasRenderingContext2D['drawImage']);
    vi.mocked(this.ctx.getImageData).mockImplementation(() => {
      // Only the tool's own surface is drawn on. This fake cannot fill an outline, so reading any other surface must
      // fail, which sends the selection to its own rasterizer instead of to an empty mask.
      if (!this.drawn) throw new Error('This surface cannot rasterize');
      return { data: this.buffer.slice(), width: this.width, height: this.height, colorSpace: 'srgb' } as ImageData;
    });
    vi.mocked(this.ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.buffer.set(image.data);
    }) as unknown as CanvasRenderingContext2D['putImageData']);
    Surface.made.push(this);
  }

  getContext() {
    return this.ctx;
  }
}

beforeEach(() => {
  Surface.made = [];
  vi.stubGlobal('OffscreenCanvas', Surface as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Random colours; a tenth of the pixels fully transparent and a tenth partly. */
const pixels = (random: Random, size: Size) => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    const kind = random();
    data[offset] = random() * 256;
    data[offset + 1] = random() * 256;
    data[offset + 2] = random() * 256;
    data[offset + 3] = kind < 0.1 ? 0 : kind < 0.2 ? random() * 256 : 255;
  }
  return data;
};

const bitmapOf = (size: Size, data: Uint8ClampedArray) =>
  ({ ...size, pixels: data, close: vi.fn() }) as unknown as BitmapSource;

type Common = Pick<DodgeBurnToolArgs, 'size' | 'hardness' | 'points' | 'selection'>;

type Tool = {
  name: string;
  run: (size: Size, data: Uint8ClampedArray, common: Common) => void;
  /** The whole-raster arithmetic, in place. */
  oracle: (data: Uint8ClampedArray, size: Size, coverage: Float32Array) => void;
};

const forEachCovered = (coverage: Float32Array, visit: (offset: number, weight: number) => void) => {
  coverage.forEach((weight, index) => {
    if (weight > 0) visit(index * 4, weight);
  });
};

const dodgeBurnTool = (towardWhite: boolean, protectTones: boolean): Tool => {
  const toolName = towardWhite ? 'dodge' : 'burn';
  const args = (common: Common): DodgeBurnToolArgs => ({
    ...common,
    exposure: 70,
    range: 'midtones',
    protectTones,
    toolName,
  });
  return {
    name: `${toolName}${protectTones ? ', protecting tones' : ''}`,
    run: (size, data, common) => {
      (towardWhite ? dodge : burn)({ size, bitmap: bitmapOf(size, data) })(args(common));
    },
    oracle: (data, size, coverage) => {
      if (protectTones) {
        const operation: ToneOperation = {
          kind: 'dodgeBurn',
          tool: toolName,
          range: 'midtones',
          exposureEV: (70 / DODGE_BURN_EXPOSURE_MAX) * MAX_EXPOSURE_EV,
        };
        applyToneToRgba8(data, size, coverage, operation);
        return;
      }
      forEachCovered(coverage, (offset, weight) => {
        const luma = computeLuma(data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!);
        const amount = tonalAmount(luma, 'midtones', 70, weight);
        if (!(amount > 0)) return;
        for (let channel = offset; channel < offset + 3; channel++) {
          const value = data[channel]!;
          data[channel] = Math.round(towardWhite ? value + (255 - value) * amount : value - value * amount);
        }
      });
    },
  };
};

const spongeTool = (mode: SpongeToolArgs['mode'], sceneLinear: boolean): Tool => {
  const args = (common: Common): SpongeToolArgs => ({
    ...common,
    mode,
    flow: 80,
    vibrance: true,
    protectSkin: true,
    sceneLinear,
    toolName: 'sponge',
  });
  return {
    name: `sponge ${mode}${sceneLinear ? ', scene-linear' : ''}`,
    run: (size, data, common) => {
      sponge({ size, bitmap: bitmapOf(size, data) })(args(common));
    },
    oracle: (data, size, coverage) => {
      if (sceneLinear) {
        applyToneToRgba8(data, size, coverage, {
          kind: 'sponge',
          mode,
          avoidClipping: mode === 'saturate',
          protectSkin: mode === 'saturate',
          strength: spongeAmount(80, 1),
        });
        return;
      }
      forEachCovered(coverage, (offset, weight) => {
        const rgba = { r: data[offset]!, g: data[offset + 1]!, b: data[offset + 2]!, a: data[offset + 3]! };
        const next = chromaScale(rgba, mode, spongeAmount(80, weight), true, true);
        data.set([next.r, next.g, next.b, next.a], offset);
      });
    },
  };
};

const tools: Tool[] = [
  ...[true, false].flatMap((towardWhite) => [false, true].map((protect) => dodgeBurnTool(towardWhite, protect))),
  ...(['saturate', 'desaturate'] as const).flatMap((mode) => [false, true].map((linear) => spongeTool(mode, linear))),
];

describe.each(tools)('$name', (tool) => {
  it('leaves the buffer the whole-raster walk leaves', () => {
    const random = seeded(41);
    let changed = 0;
    const changedByKind = [0, 0, 0, 0, 0];

    for (let trial = 0; trial < 60; trial++) {
      const size = { width: 8 + Math.floor(random() * 40), height: 8 + Math.floor(random() * 30) };
      // The layer's own extent is fractional every third time; its pixels are the whole ones.
      const layer = trial % 3 === 0 ? { width: size.width + 0.5, height: size.height + 0.25 } : size;
      const source = pixels(random, size);
      const common: Common = { ...stroke(random, size), selection: selectionFor(random, size, trial % 5) };

      const expected = source.slice();
      const coverage = clipCoverageToSelection(
        buildStrokeCoverage(size, common.points, tip(common.size, common.hardness)),
        size,
        common.selection
      );
      if (coverage) tool.oracle(expected, size, coverage);

      Surface.made.length = 0;
      tool.run(layer, source.slice(), common);

      expect(firstDifference(Surface.made[0]!.buffer, expected), `trial ${trial}`).toBe(-1);
      if (firstDifference(expected, source) !== -1) {
        changed += 1;
        changedByKind[trial % 5]! += 1;
      }
    }

    // Strokes off the raster, or that the selection or the tonal range leaves alone, change nothing.
    expect(changed).toBeGreaterThan(15);
    for (const count of changedByKind) expect(count).toBeGreaterThan(0);
  });

  it('allocates a field for one dab, not for the raster', () => {
    const lengths: number[] = [];
    const Native = Float32Array;
    // `subarray` also constructs, over an existing buffer; only a length allocates.
    class Counted extends Native {
      constructor(first: number | ArrayBuffer, byteOffset?: number, length?: number) {
        super(first as ArrayBuffer, byteOffset, length);
        if (typeof first === 'number') lengths.push(first);
      }
    }
    const size = { width: 1200, height: 900 };
    const source = new Uint8ClampedArray(size.width * size.height * 4).fill(90);
    vi.stubGlobal('Float32Array', Counted);

    tool.run(size, source, { size: 20, hardness: 50, points: [{ x: 600.5, y: 450.5 }] });

    expect(lengths).toEqual([20 * 20]);
  });
});
