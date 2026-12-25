import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { burn, dodge, tonalAmount, type DodgeBurnToolArgs } from '../dodgeBurn.ts';
import { chromaScale, sponge, spongeAmount, type SpongeToolArgs } from '../sponge.ts';
import { gradient, type GradientToolArgs } from '../gradient.ts';
import { findToolProcessor } from '../toolProcessors.ts';
import { computeLuma } from '../../util/magneticLasso.ts';
import { applyToneToRgba8 } from '../../util/scene-linear-tonal.ts';
import { blendPixel, clampChannel, fromHex, type Rgba } from '../../util/pixels.ts';
import { createSelectionAlphaMask, type SelectionProcessorSnapshot } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

/**
 * PEWORK-78: with an active selection, the Gradient, Dodge, Burn and Sponge processors must
 * leave every pixel outside the selection byte for byte, change the pixels inside, and apply a
 * feathered edge's coverage exactly ONCE. The Eraser (`src/tools/eraser.ts`) is the reference.
 *
 * The harness is a pixel-capable `OffscreenCanvas` whose FIRST instance per run is the
 * processor's output canvas; every later instance (the selection rasterizer's scratch canvas)
 * answers `getContext` with null, so the selection takes `rasterizePolygonMask`'s CPU fallback
 * exactly as it does in `eraser.brush.test.ts`.
 */
const SIZE = { width: 40, height: 40 };
const PIXELS = SIZE.width * SIZE.height;

type Ctx = {
  drawImage: (source: { pixels: Uint8ClampedArray }) => void;
  getImageData: () => ImageData;
  putImageData: (image: ImageData) => void;
};

class PixelCanvas {
  static instances: PixelCanvas[] = [];
  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  private readonly ctx: Ctx | null;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    this.ctx =
      PixelCanvas.instances.length === 0
        ? {
            drawImage: (source) => this.pixels.set(source.pixels.subarray(0, this.pixels.length)),
            getImageData: () =>
              ({
                data: new Uint8ClampedArray(this.pixels),
                width: this.width,
                height: this.height,
                colorSpace: 'srgb',
              }) as ImageData,
            putImageData: (image) => this.pixels.set(image.data.subarray(0, this.pixels.length)),
          }
        : null;
    PixelCanvas.instances.push(this);
  }

  getContext() {
    return this.ctx;
  }
}

beforeEach(() => {
  PixelCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A varied, semi-transparent source so a tonal or chroma change is visible at every pixel. */
const source = (): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(PIXELS * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) {
      const offset = (y * SIZE.width + x) * 4;
      data[offset] = 70 + x * 3;
      data[offset + 1] = 100 + y * 2;
      data[offset + 2] = 150;
      data[offset + 3] = 200;
    }
  }
  return data;
};

const bitmapOf = (pixels: Uint8ClampedArray) =>
  ({ width: SIZE.width, height: SIZE.height, pixels, close: vi.fn() }) as unknown as ImageBitmap;

const readPixel = (data: Uint8ClampedArray, index: number): Rgba => ({
  r: data[index * 4],
  g: data[index * 4 + 1],
  b: data[index * 4 + 2],
  a: data[index * 4 + 3],
});

const square = (left: number, top: number, right: number, bottom: number) => [
  [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ],
];

const HARD: SelectionProcessorSnapshot = { points: square(10, 10, 30, 30), featherRadius: 0, antiAlias: false };
const FEATHERED: SelectionProcessorSnapshot = { points: square(10, 10, 30, 30), featherRadius: 4, antiAlias: true };
/** Lies wholly off the raster, so nothing on the layer is selected. */
const OFF_RASTER: SelectionProcessorSnapshot = {
  points: square(100, 100, 120, 120),
  featherRadius: 0,
  antiAlias: false,
};

/** One pixel byte written the way a `Uint8ClampedArray` stores it. */
const store = (rgba: Rgba): Rgba => {
  const bytes = new Uint8ClampedArray([rgba.r, rgba.g, rgba.b, rgba.a]);
  return { r: bytes[0], g: bytes[1], b: bytes[2], a: bytes[3] };
};

/** The coverage a Float32 stroke field holds after a full-strength tip is scaled by `mask`. */
const scaledCoverage = (mask: number) => Math.fround(mask / 255);

type Case = {
  name: 'dodge' | 'burn' | 'sponge' | 'gradient';
  /** The describe title; the Protect Tones variants share a processor name with the legacy ones. */
  label: string;
  /** Args covering the whole 40x40 raster at full tip strength. */
  args: (selection?: SelectionProcessorSnapshot) => ToolArgs;
  /** Args whose stroke lands only in the top-left corner, outside the 10..30 square. */
  cornerArgs?: (selection?: SelectionProcessorSnapshot) => ToolArgs;
  run: (pixels: Uint8ClampedArray, args: ToolArgs) => Uint8ClampedArray;
  /** The independent oracle: the processor's per-pixel rule at selection coverage `mask` (0-255). */
  expected: (src: Rgba, mask: number) => Rgba;
  preservesAlpha: boolean;
};

const runProcessor =
  (processor: typeof dodge | typeof burn | typeof sponge | typeof gradient) =>
  (pixels: Uint8ClampedArray, args: ToolArgs): Uint8ClampedArray => {
    PixelCanvas.instances = [];
    const params = {
      size: SIZE,
      bitmap: bitmapOf(pixels),
    };
    const [canvas] = (processor as (p: typeof params) => (a: ToolArgs) => [unknown])(params)(args);
    return new Uint8ClampedArray((canvas as PixelCanvas).pixels);
  };

const tonalArgs =
  (toolName: 'dodge' | 'burn', point: { x: number; y: number }, size: number, protectTones?: boolean) =>
  (selection?: SelectionProcessorSnapshot): ToolArgs =>
    ({
      toolName,
      ...(protectTones === undefined ? {} : { protectTones }),
      exposure: 60,
      range: 'midtones',
      size,
      hardness: 100,
      points: [point],
      ...(selection ? { selection } : {}),
    }) as DodgeBurnToolArgs as unknown as ToolArgs;

const tonalExpected = (towardWhite: boolean) => (src: Rgba, mask: number) => {
  if (mask === 0) return src;
  const amount = tonalAmount(computeLuma(src.r, src.g, src.b, src.a), 'midtones', 60, scaledCoverage(mask));
  if (!(amount > 0)) return src;
  const shift = (c: number) => clampChannel(towardWhite ? c + (255 - c) * amount : c - c * amount);
  return store({ r: shift(src.r), g: shift(src.g), b: shift(src.b), a: src.a });
};

/**
 * The Protect Tones oracle: the module's per-pixel rule at the mask's coverage, once. Exposure 60
 * is 60 % of the 2 EV cap, which is written out as 1.2 so the slider scale is pinned here too.
 */
const protectedExpected = (tool: 'dodge' | 'burn') => (src: Rgba, mask: number) => {
  if (mask === 0) return src;
  const data = new Uint8ClampedArray([src.r, src.g, src.b, src.a]);
  applyToneToRgba8(data, { width: 1, height: 1 }, [scaledCoverage(mask)], {
    kind: 'dodgeBurn',
    tool,
    range: 'midtones',
    exposureEV: 1.2,
  });
  return { r: data[0]!, g: data[1]!, b: data[2]!, a: data[3]! };
};

type SpongeVariant = { mode: 'desaturate' | 'saturate'; vibrance: boolean; sceneLinear?: boolean };

const spongeArgs =
  (point: { x: number; y: number }, size: number, variant: SpongeVariant = { mode: 'desaturate', vibrance: false }) =>
  (selection?: SelectionProcessorSnapshot): ToolArgs =>
    ({
      toolName: 'sponge',
      mode: variant.mode,
      flow: 80,
      vibrance: variant.vibrance,
      ...(variant.sceneLinear ? { sceneLinear: true } : {}),
      size,
      hardness: 100,
      points: [point],
      ...(selection ? { selection } : {}),
    }) as SpongeToolArgs as unknown as ToolArgs;

/** The legacy (encoded sRGB) Sponge rule at selection coverage `mask`, applied once. */
const spongeExpected =
  (variant: SpongeVariant) =>
  (src: Rgba, mask: number): Rgba =>
    mask === 0 ? src : store(chromaScale(src, variant.mode, spongeAmount(80, scaledCoverage(mask)), variant.vibrance));

/** The scene-linear Sponge rule: the module's own per-pixel function at the mask's coverage, once. */
const spongeLinearExpected =
  (variant: SpongeVariant) =>
  (src: Rgba, mask: number): Rgba => {
    if (mask === 0) return src;
    const data = new Uint8ClampedArray([src.r, src.g, src.b, src.a]);
    applyToneToRgba8(data, { width: 1, height: 1 }, [scaledCoverage(mask)], {
      kind: 'sponge',
      mode: variant.mode,
      avoidClipping: variant.mode === 'saturate' && variant.vibrance,
      protectSkin: false,
      strength: spongeAmount(80, 1),
    });
    return { r: data[0]!, g: data[1]!, b: data[2]!, a: data[3]! };
  };

/** A gradient shape centred on the raster: every one but Linear, which the case above drags corner to corner. */
const gradientArgs =
  (type: Exclude<GradientToolArgs['type'], 'linear'>) =>
  (selection?: SelectionProcessorSnapshot): ToolArgs =>
    ({
      toolName: 'gradient',
      type,
      from: { x: 20, y: 20 },
      to: { x: 39, y: 20 },
      // Both stops the same colour, so the oracle needs no copy of the gradient's own sampling.
      colorA: GRADIENT_STOP,
      colorB: GRADIENT_STOP,
      alpha: GRADIENT_ALPHA,
      ...(selection ? { selection } : {}),
    }) as GradientToolArgs as unknown as ToolArgs;

const gradientExpected = (src: Rgba, mask: number): Rgba => {
  const data = new Uint8ClampedArray([src.r, src.g, src.b, src.a]);
  blendPixel(data, 0, fromHex(GRADIENT_STOP), GRADIENT_ALPHA * (mask / 255));
  return { r: data[0], g: data[1], b: data[2], a: data[3] };
};

const GRADIENT_STOP = '#ff2010';
const GRADIENT_ALPHA = 0.7;

const cases: Case[] = [
  {
    name: 'dodge',
    label: 'dodge',
    args: tonalArgs('dodge', { x: 20, y: 20 }, 200),
    cornerArgs: tonalArgs('dodge', { x: 3, y: 3 }, 4),
    run: runProcessor(dodge),
    expected: tonalExpected(true),
    preservesAlpha: true,
  },
  {
    name: 'burn',
    label: 'burn',
    args: tonalArgs('burn', { x: 20, y: 20 }, 200),
    cornerArgs: tonalArgs('burn', { x: 3, y: 3 }, 4),
    run: runProcessor(burn),
    expected: tonalExpected(false),
    preservesAlpha: true,
  },
  {
    name: 'dodge',
    label: 'dodge with Protect Tones',
    args: tonalArgs('dodge', { x: 20, y: 20 }, 200, true),
    cornerArgs: tonalArgs('dodge', { x: 3, y: 3 }, 4, true),
    run: runProcessor(dodge),
    expected: protectedExpected('dodge'),
    preservesAlpha: true,
  },
  {
    name: 'burn',
    label: 'burn with Protect Tones',
    args: tonalArgs('burn', { x: 20, y: 20 }, 200, true),
    cornerArgs: tonalArgs('burn', { x: 3, y: 3 }, 4, true),
    run: runProcessor(burn),
    expected: protectedExpected('burn'),
    preservesAlpha: true,
  },
  {
    name: 'sponge',
    label: 'sponge',
    args: spongeArgs({ x: 20, y: 20 }, 200),
    cornerArgs: spongeArgs({ x: 3, y: 3 }, 4),
    run: runProcessor(sponge),
    expected: (src, mask) =>
      mask === 0 ? src : store(chromaScale(src, 'desaturate', spongeAmount(80, scaledCoverage(mask)), false)),
    preservesAlpha: true,
  },
  {
    name: 'gradient',
    label: 'gradient',
    // Both stops the same colour, so the oracle needs no copy of the gradient's own sampling.
    args: (selection) =>
      ({
        toolName: 'gradient',
        type: 'linear',
        from: { x: 0, y: 0 },
        to: { x: 39, y: 39 },
        colorA: GRADIENT_STOP,
        colorB: GRADIENT_STOP,
        alpha: GRADIENT_ALPHA,
        ...(selection ? { selection } : {}),
      }) as GradientToolArgs as unknown as ToolArgs,
    run: runProcessor(gradient),
    expected: (src, mask) => {
      const data = new Uint8ClampedArray([src.r, src.g, src.b, src.a]);
      blendPixel(data, 0, fromHex(GRADIENT_STOP), GRADIENT_ALPHA * (mask / 255));
      return { r: data[0], g: data[1], b: data[2], a: data[3] };
    },
    preservesAlpha: false,
  },
];

const VARIANT_SATURATE: SpongeVariant = { mode: 'saturate', vibrance: false };
const VARIANT_SATURATE_VIBRANCE: SpongeVariant = { mode: 'saturate', vibrance: true };
const VARIANT_LINEAR_DESATURATE: SpongeVariant = { mode: 'desaturate', vibrance: false, sceneLinear: true };
const VARIANT_LINEAR_SATURATE_VIBRANCE: SpongeVariant = { mode: 'saturate', vibrance: true, sceneLinear: true };

// The rest of the Sponge's rule paths and Gradient shapes, run through every generic test below.
cases.push(
  {
    name: 'sponge',
    label: 'sponge Saturate',
    args: spongeArgs({ x: 20, y: 20 }, 200, VARIANT_SATURATE),
    cornerArgs: spongeArgs({ x: 3, y: 3 }, 4, VARIANT_SATURATE),
    run: runProcessor(sponge),
    expected: spongeExpected(VARIANT_SATURATE),
    preservesAlpha: true,
  },
  {
    name: 'sponge',
    label: 'sponge Saturate with Vibrance',
    args: spongeArgs({ x: 20, y: 20 }, 200, VARIANT_SATURATE_VIBRANCE),
    cornerArgs: spongeArgs({ x: 3, y: 3 }, 4, VARIANT_SATURATE_VIBRANCE),
    run: runProcessor(sponge),
    expected: spongeExpected(VARIANT_SATURATE_VIBRANCE),
    preservesAlpha: true,
  },
  {
    name: 'sponge',
    label: 'scene-linear sponge Desaturate',
    args: spongeArgs({ x: 20, y: 20 }, 200, VARIANT_LINEAR_DESATURATE),
    cornerArgs: spongeArgs({ x: 3, y: 3 }, 4, VARIANT_LINEAR_DESATURATE),
    run: runProcessor(sponge),
    expected: spongeLinearExpected(VARIANT_LINEAR_DESATURATE),
    preservesAlpha: true,
  },
  {
    name: 'sponge',
    label: 'scene-linear sponge Saturate with Vibrance',
    args: spongeArgs({ x: 20, y: 20 }, 200, VARIANT_LINEAR_SATURATE_VIBRANCE),
    cornerArgs: spongeArgs({ x: 3, y: 3 }, 4, VARIANT_LINEAR_SATURATE_VIBRANCE),
    run: runProcessor(sponge),
    expected: spongeLinearExpected(VARIANT_LINEAR_SATURATE_VIBRANCE),
    preservesAlpha: true,
  },
  ...(['radial', 'angle', 'reflected', 'diamond'] as const).map((type) => ({
    name: 'gradient' as const,
    label: `${type} gradient`,
    args: gradientArgs(type),
    run: runProcessor(gradient),
    expected: gradientExpected,
    preservesAlpha: false,
  }))
);

const maskFor = (selection: SelectionProcessorSnapshot): Uint8Array => {
  PixelCanvas.instances = [new PixelCanvas(1, 1)];
  const mask = createSelectionAlphaMask(selection, SIZE, selection);
  PixelCanvas.instances = [];
  return mask;
};

const changedIndices = (before: Uint8ClampedArray, after: Uint8ClampedArray): number[] => {
  const changed: number[] = [];
  for (let index = 0; index < PIXELS; index++) {
    const offset = index * 4;
    if (
      before[offset] !== after[offset] ||
      before[offset + 1] !== after[offset + 1] ||
      before[offset + 2] !== after[offset + 2] ||
      before[offset + 3] !== after[offset + 3]
    ) {
      changed.push(index);
    }
  }
  return changed;
};

describe.each(cases)('$label clips to the selection snapshot', (tool) => {
  it('no-selection control: the stroke reaches pixels outside the would-be selection', () => {
    const src = source();
    const out = tool.run(src, tool.args());
    const hardMask = maskFor(HARD);
    const changedOutside = changedIndices(src, out).filter((index) => hardMask[index] === 0);
    // Without this the "unchanged outside" assertions below could pass for a stroke that never
    // reached the outside region at all.
    expect(changedOutside.length).toBeGreaterThan(100);
  });

  it('hard selection: byte-exact outside, the unclipped result inside', () => {
    const src = source();
    const unclipped = tool.run(src, tool.args());
    const out = tool.run(src, tool.args(HARD));
    const mask = maskFor(HARD);

    let inside = 0;
    for (let index = 0; index < PIXELS; index++) {
      const want = mask[index] === 255 ? readPixel(unclipped, index) : readPixel(src, index);
      expect(mask[index] === 0 || mask[index] === 255).toBe(true);
      expect(readPixel(out, index), `pixel ${index} mask ${mask[index]}`).toEqual(want);
      if (mask[index] === 255) inside++;
    }
    expect(inside).toBeGreaterThan(300);
    // Something inside actually changed.
    expect(changedIndices(src, out).length).toBeGreaterThan(300);
    expect(changedIndices(src, out).every((index) => mask[index] === 255)).toBe(true);
  });

  it('feathered selection: every pixel matches the rule applied at the mask coverage exactly once', () => {
    const src = source();
    const out = tool.run(src, tool.args(FEATHERED));
    const mask = maskFor(FEATHERED);

    let partialEdge = 0;
    let discriminatesDouble = 0;
    let discriminatesMissing = 0;
    for (let index = 0; index < PIXELS; index++) {
      const m = mask[index];
      const s = readPixel(src, index);
      const got = readPixel(out, index);
      expect(got, `pixel ${index} mask ${m}`).toEqual(tool.expected(s, m));
      if (tool.preservesAlpha) expect(got.a).toBe(s.a);
      if (m === 0) expect(got).toEqual(s);
      if (m > 0 && m < 255) {
        partialEdge++;
        // Negative controls: the same oracle with the mask applied twice, or not at all.
        if (JSON.stringify(tool.expected(s, (m * m) / 255)) !== JSON.stringify(got)) discriminatesDouble++;
        if (JSON.stringify(tool.expected(s, 255)) !== JSON.stringify(got)) discriminatesMissing++;
      }
    }
    expect(partialEdge).toBeGreaterThan(50);
    expect(discriminatesDouble).toBeGreaterThan(20);
    expect(discriminatesMissing).toBeGreaterThan(20);
  });

  it('a selection covering the whole raster, or reaching past it, gives the unclipped result exactly', () => {
    const src = source();
    const unclipped = tool.run(src, tool.args());
    for (const [left, top, right, bottom] of [
      [0, 0, SIZE.width, SIZE.height],
      [-5, -5, SIZE.width + 5, SIZE.height + 5],
    ] as const) {
      const selection: SelectionProcessorSnapshot = {
        points: square(left, top, right, bottom),
        featherRadius: 0,
        antiAlias: false,
      };
      expect(Array.from(tool.run(src, tool.args(selection)))).toEqual(Array.from(unclipped));
    }
  });

  it.each([
    ['top row', 0, 0, SIZE.width, 1],
    ['bottom row', 0, SIZE.height - 1, SIZE.width, SIZE.height],
    ['left column', 0, 0, 1, SIZE.height],
    ['right column', SIZE.width - 1, 0, SIZE.width, SIZE.height],
  ] as const)('a one-pixel selection along the %s clips to exactly that strip', (_name, left, top, right, bottom) => {
    const src = source();
    const unclipped = tool.run(src, tool.args());
    const selection: SelectionProcessorSnapshot = {
      points: square(left, top, right, bottom),
      featherRadius: 0,
      antiAlias: false,
    };
    const out = tool.run(src, tool.args(selection));
    let stripChanged = 0;
    for (let index = 0; index < PIXELS; index++) {
      const x = index % SIZE.width;
      const y = Math.floor(index / SIZE.width);
      const inStrip = x >= left && x < right && y >= top && y < bottom;
      expect(readPixel(out, index), `pixel ${x},${y}`).toEqual(readPixel(inStrip ? unclipped : src, index));
      if (inStrip && JSON.stringify(readPixel(unclipped, index)) !== JSON.stringify(readPixel(src, index))) {
        stripChanged++;
      }
    }
    // The strip is not vacuous: the unclipped stroke really does change pixels on this edge.
    expect(stripChanged).toBeGreaterThan(10);
  });

  it('an empty selection (no contour, no raster mask) selects nothing and leaves the layer byte for byte', () => {
    const src = source();
    const empty: SelectionProcessorSnapshot = { points: [], featherRadius: 0, antiAlias: false };
    expect(Array.from(tool.run(src, tool.args(empty)))).toEqual(Array.from(src));
  });

  it('a selection that covers no pixel of the raster leaves the layer byte for byte', () => {
    const src = source();
    expect(Array.from(tool.run(src, tool.args(OFF_RASTER)))).toEqual(Array.from(src));
  });

  it.runIf(Boolean(tool.cornerArgs))('a stroke wholly outside the selection changes nothing', () => {
    const src = source();
    // Control: the same stroke without a selection does change the corner.
    expect(changedIndices(src, tool.run(src, tool.cornerArgs!())).length).toBeGreaterThan(0);
    expect(Array.from(tool.run(src, tool.cornerArgs!(HARD)))).toEqual(Array.from(src));
  });

  it('replays identically from cloned history args through the registered processor', () => {
    const src = source();
    const args = tool.args(FEATHERED);
    const live = tool.run(src, args);
    const replayed = runProcessor(
      findToolProcessor(tool.name)!.imageProcessor as unknown as Parameters<typeof runProcessor>[0]
    )(src, JSON.parse(JSON.stringify(args)) as ToolArgs);
    expect(Array.from(replayed)).toEqual(Array.from(live));
  });
});

describe('packed raster-mask selection', () => {
  it('clips a dodge stroke to a magic-wand style raster mask', () => {
    const rasterMask = encodeRasterSelectionMask(new Uint8Array(8 * 8).fill(1), 8, 8, {
      x: 0,
      y: 0,
      width: 8,
      height: 8,
    })!;
    const selection: SelectionProcessorSnapshot = {
      points: [],
      rasterMask: { ...rasterMask, x: 16, y: 16 },
      featherRadius: 0,
      antiAlias: false,
    };
    const src = source();
    const out = runProcessor(dodge)(src, tonalArgs('dodge', { x: 20, y: 20 }, 200)(selection));
    const changed = changedIndices(src, out);
    expect(changed.length).toBe(64);
    expect(
      changed.every((index) => {
        const x = index % SIZE.width;
        const y = Math.floor(index / SIZE.width);
        return x >= 16 && x < 24 && y >= 16 && y < 24;
      })
    ).toBe(true);
  });
});
