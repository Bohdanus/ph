import { omit } from 'lodash-es';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  fieldOf,
  imageDataFrom,
  pixelAt,
  stubPixelOffscreenCanvas,
  type PixelCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

import {
  applyColorReplacementPlan,
  createColorReplacementPlan,
  COLOR_REPLACEMENT_MODES,
  type ColorReplacementMode,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import { createModeSubstitution } from '../colorReplacementModes.ts';
import { defaultSettings } from '../settings.ts';
import { findToolProcessor } from '../toolProcessors.ts';
import { colorBlend, hueBlend, luminosityBlend, saturationBlend } from '../../util/blend-mode-registry.ts';
import { legacyHistoryToDurable } from '../../contexts/history-adapter.ts';
import { replayDurableDocument } from '../../contexts/durable-replay.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Triple = [number, number, number];

const hex = ([r, g, b]: Triple) => `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;

/** The W3C `Lum` weights, written out here so the assertions do not borrow the code's own. */
const lum = ([r, g, b]: Readonly<Triple>) => 0.3 * r + 0.59 * g + 0.11 * b;

/** A stroke whose brush covers the whole raster at full strength, with no feathering. */
const argsFor = (
  sample: Triple,
  foreground: Triple,
  mode: ColorReplacementMode | undefined,
  overrides: Partial<ColorReplacementToolArgs> = {}
): ColorReplacementToolArgs => ({
  ...omit(defaultSettings['color-replacement'], 'mode'),
  ...(mode === undefined ? {} : { mode }),
  color: hex(foreground),
  sampleColor: { r: sample[0], g: sample[1], b: sample[2], a: 255 },
  tolerance: 0,
  smoothness: 0,
  limits: 'discontinuous',
  lineWidth: 16,
  points: [{ x: 2, y: 2 }],
  ...overrides,
});

const replaceField = (
  pixel: Triple,
  foreground: Triple,
  mode: ColorReplacementMode | undefined,
  overrides: Partial<ColorReplacementToolArgs> = {}
) => {
  const image = fieldOf(4, pixel);
  const args = argsFor(pixel, foreground, mode, overrides);
  const plan = createColorReplacementPlan(image, args);
  if (plan) applyColorReplacementPlan(image, plan, args);
  return pixelAt(image, 2, 2);
};

/**
 * Expected bytes from the W3C Compositing and Blending definitions of `SetLum`, `SetSat` and `ClipColor`, computed
 * outside the app in exact fractions. `null` leaves a mode out of a row whose value sits on a rounding tie.
 */
const CASES: ReadonlyArray<{
  name: string;
  pixel: Triple;
  foreground: Triple;
  expected: Partial<Record<ColorReplacementMode, Triple>>;
}> = [
  {
    name: 'a result that stays in gamut',
    pixel: [150, 120, 100],
    foreground: [40, 90, 200],
    expected: {
      hue: [112, 128, 162],
      saturation: [201, 105, 41],
      color: [80, 130, 240],
      luminosity: [110, 80, 60],
    },
  },
  {
    name: 'pure blue, which clips above 255 in Color and below 0 in Saturation',
    pixel: [150, 120, 100],
    foreground: [0, 0, 255],
    expected: {
      hue: [121, 121, 171],
      saturation: [237, 95, 0],
      color: [111, 111, 255],
      luminosity: [51, 21, 1],
    },
  },
  {
    name: 'a saturated pixel, which clips at both ends',
    pixel: [200, 100, 50],
    foreground: [0, 0, 255],
    expected: {
      hue: [108, 108, 255],
      saturation: [251, 84, 0],
      color: [108, 108, 255],
      luminosity: [56, 19, 0],
    },
  },
  {
    name: 'a dark pixel, which clips below 0 in Color',
    pixel: [60, 10, 10],
    foreground: [0, 0, 255],
    expected: { color: [0, 0, 227], saturation: [83, 0, 0], luminosity: [63, 13, 13] },
  },
  {
    name: 'a yellow foreground over a dark blue',
    pixel: [40, 30, 90],
    foreground: [250, 220, 30],
    expected: {
      hue: [49, 42, 0],
      saturation: [41, 4, 224],
      color: [49, 42, 0],
      luminosity: [208, 199, 255],
    },
  },
];

describe('Color Replacement Mode', () => {
  it('offers Photoshop’s four modes and starts a new stroke on Color', () => {
    expect(COLOR_REPLACEMENT_MODES).toEqual(['hue', 'saturation', 'color', 'luminosity']);
    expect(defaultSettings['color-replacement'].mode).toBe('color');
  });

  it.each(
    CASES.flatMap(({ name, pixel, foreground, expected }) =>
      Object.entries(expected).map(([mode, bytes]) => ({
        name,
        pixel,
        foreground,
        mode: mode as ColorReplacementMode,
        bytes,
      }))
    )
  )('$mode: $name', ({ pixel, foreground, mode, bytes }) => {
    expect(replaceField(pixel, foreground, mode)).toEqual(bytes);
  });

  it('is not the offset math of a stroke without a mode', () => {
    expect(replaceField([0, 200, 0], [255, 0, 0], undefined)).toEqual([255, 89, 89]);
    expect(replaceField([0, 200, 0], [255, 0, 0], 'color')).toEqual([255, 59, 59]);
  });

  it('applies Opacity between the source pixel and the mode’s result', () => {
    expect(replaceField([150, 120, 100], [40, 90, 200], 'color', { alpha: 0.5 })).toEqual([115, 125, 170]);
  });

  it('keeps the alpha of a translucent pixel', () => {
    const image = fieldOf(4, [150, 120, 100]);
    for (let index = 3; index < image.data.length; index += 4) image.data[index] = 90;
    const args = argsFor([150, 120, 100], [40, 90, 200], 'color');
    applyColorReplacementPlan(image, createColorReplacementPlan(image, args)!, args);

    const offset = (2 * 4 + 2) * 4;
    expect(Array.from(image.data.slice(offset, offset + 4))).toEqual([80, 130, 240, 90]);
  });

  it.each(['hue', 'saturation'] as const)('%s leaves a neutral grey alone, so the stroke commits nothing', (mode) => {
    const image = fieldOf(4, [128, 128, 128]);

    expect(createColorReplacementPlan(image, argsFor([128, 128, 128], [255, 0, 0], mode))).toBeNull();
  });

  /** Every combination of six levels per channel, side by side in one raster. */
  const LEVELS = [0, 51, 102, 153, 204, 255];
  const CUBE: Triple[] = LEVELS.flatMap((r) => LEVELS.flatMap((g) => LEVELS.map((b): Triple => [r, g, b])));
  const FOREGROUNDS: Triple[] = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [240, 200, 20],
    [128, 128, 128],
    [255, 255, 255],
    [0, 0, 0],
  ];

  /** The cube after one stroke of `mode`, as the pixels before and after. */
  const sweep = (foreground: Triple, mode: ColorReplacementMode | undefined) => {
    const image = imageDataFrom(
      CUBE.length,
      1,
      CUBE.map(([r, g, b], x) => [x, 0, r, g, b])
    );
    const args = argsFor([0, 0, 0], foreground, mode, {
      tolerance: 100,
      lineWidth: 1024,
      points: [{ x: CUBE.length / 2, y: 0.5 }],
    });
    const plan = createColorReplacementPlan(image, args);
    if (plan) applyColorReplacementPlan(image, plan, args);
    return CUBE.map((before, x) => ({ before, after: pixelAt(image, x, 0) as Triple }));
  };

  /** A rounded channel is off by at most half a step, and the weights sum to one. */
  const worstDrift = (pairs: ReturnType<typeof sweep>, target: (before: Triple) => number) =>
    Math.max(...pairs.map(({ before, after }) => Math.abs(lum(after) - target(before))));

  it.each(['hue', 'saturation', 'color'] as const)('%s keeps every pixel’s luminosity', (mode) => {
    for (const foreground of FOREGROUNDS) {
      expect(worstDrift(sweep(foreground, mode), lum), hex(foreground)).toBeLessThanOrEqual(0.5 + 1e-9);
    }
  });

  it('luminosity gives every pixel the foreground’s luminosity', () => {
    for (const foreground of FOREGROUNDS) {
      const target = lum(foreground);
      expect(
        worstDrift(sweep(foreground, 'luminosity'), () => target),
        hex(foreground)
      ).toBeLessThanOrEqual(0.5 + 1e-9);
    }
  });

  it('the sweep can tell: the math without a mode drifts far past rounding', () => {
    expect(worstDrift(sweep([255, 0, 0], undefined), lum)).toBeGreaterThan(20);
  });
});

/** The tool runs its own scalar form of the blends; the registry's is the definition. */
describe('the scalar blends against the registry’s', () => {
  const REGISTRY = { hue: hueBlend, saturation: saturationBlend, color: colorBlend, luminosity: luminosityBlend };

  /** Extremes, and every way two or three channels can tie. */
  const EDGES = [0, 1, 127, 128, 254, 255];
  const edges: Triple[] = EDGES.flatMap((r) => EDGES.flatMap((g) => EDGES.map((b): Triple => [r, g, b])));

  let state = 0x2545f491;
  const byte = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
  const random = (count: number) => Array.from({ length: count }, (): Triple => [byte(), byte(), byte()]);

  /** Each foreground with the pixels it is checked on. */
  const PAIRS: ReadonlyArray<readonly [Triple, Triple[]]> = [
    ...edges.map((foreground) => [foreground, edges] as const),
    ...random(400).map((foreground) => [foreground, random(400)] as const),
  ];

  it.each(COLOR_REPLACEMENT_MODES)('%s gives the same doubles, bit for bit', (mode) => {
    const out: Triple = [0, 0, 0];
    const mismatches: string[] = [];
    for (const [foreground, pixels] of PAIRS) {
      const source: Triple = [foreground[0] / 255, foreground[1] / 255, foreground[2] / 255];
      const substitute = createModeSubstitution(mode, ...foreground);
      for (const [r, g, b] of pixels) {
        const expected = REGISTRY[mode]([r / 255, g / 255, b / 255], source);
        substitute(r, g, b, out);
        if (expected.some((channel, index) => !Object.is(channel * 255, out[index]))) {
          mismatches.push(`${r},${g},${b} with ${foreground.join()}`);
        }
      }
    }

    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  it.each(COLOR_REPLACEMENT_MODES)('%s writes the registry’s bytes through a soft, partial stroke', (mode) => {
    const size = 48;
    const image = imageDataFrom(size, size, []);
    image.data.set(Uint8ClampedArray.from({ length: image.data.length }, byte));
    const before = Uint8ClampedArray.from(image.data);
    const foreground: Triple = [200, 50, 50];
    const source: Triple = [200 / 255, 50 / 255, 50 / 255];
    const args = argsFor([128, 128, 128], foreground, mode, {
      alpha: 0.7,
      tolerance: 100,
      smoothness: 20,
      points: [{ x: 20, y: 24 }],
    });
    const plan = createColorReplacementPlan(image, args)!;
    applyColorReplacementPlan(image, plan, args);

    const expected = Uint8ClampedArray.from(before);
    plan.strength.forEach((strength, index) => {
      if (strength <= 0) return;
      const at = index * 4;
      const blended = REGISTRY[mode]([before[at] / 255, before[at + 1] / 255, before[at + 2] / 255], source);
      const amount = strength * 0.7;
      blended.forEach((channel, c) => {
        expected[at + c] = Math.round(channel * 255 * amount + before[at + c] * (1 - amount));
      });
    });

    expect(plan.strength.some((strength) => strength > 0 && strength < 1)).toBe(true);
    expect(image.data).toEqual(expected);
  });
});

/**
 * Output hashes of the implementation as it was before Mode existed, taken on the same noise and the same args. A
 * stroke already in a document replays through these bytes.
 */
describe('a stroke recorded without a mode', () => {
  const noise = (width: number, height: number): ImageData => {
    const data = new Uint8ClampedArray(width * height * 4);
    let state = 0x2545f491;
    for (let index = 0; index < data.length; index++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[index] = state >>> 24;
    }
    return { data, width, height, colorSpace: 'srgb' } as ImageData;
  };

  const fnv1a = (bytes: Uint8ClampedArray) => {
    let hash = 0x811c9dc5;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return hash.toString(16).padStart(8, '0');
  };

  const RECORDED: ColorReplacementToolArgs = {
    alpha: 1,
    color: '#3a9bd1',
    lineWidth: 40,
    tolerance: 100,
    limits: 'discontinuous',
    sampling: 'current-layer',
    smoothness: 10,
    sampleColor: { r: 128, g: 128, b: 128, a: 255 },
    points: [
      { x: 4, y: 4 },
      { x: 28, y: 20 },
    ],
    toolName: 'color-replacement',
  };

  it.each([
    ['the plain stroke', {}, 768, 'b69f6ef7'],
    ['partial opacity', { alpha: 0.6, color: '#ff0000' }, 768, 'fbea6b5f'],
    ['a contiguous black', { limits: 'contiguous', color: '#000000' }, 768, 'c428902b'],
    ['a tight tolerance', { color: '#ffd000', tolerance: 30 }, 446, '0fbaca73'],
  ] as const)('replays byte for byte: %s', (_name, overrides, changed, hash) => {
    const image = noise(32, 24);
    const args: ColorReplacementToolArgs = { ...RECORDED, ...overrides };
    const plan = createColorReplacementPlan(image, args)!;
    applyColorReplacementPlan(image, plan, args);

    expect(plan.changedPixelCount).toBe(changed);
    expect(fnv1a(image.data)).toBe(hash);
  });
});

describe('the mode of a recorded stroke', () => {
  const layerId = 'layer-1';
  const pos = { x: 0, y: 0, width: 4, height: 4 };
  const layer: Layer = {
    id: layerId,
    name: 'Layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
    operations: [],
  };

  const convert = (args: unknown) =>
    legacyHistoryToDurable([
      {
        id: 'baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId,
        documentSource: { layers: { [layerId]: layer }, size: { width: 4, height: 4 }, frame: pos },
      },
      { id: 'replace', actionName: TOOL_ACTION, layerId, args: args as ToolArgs },
    ]);

  const run = (args: ToolArgs, pixel: Triple) => {
    const [canvas] = findToolProcessor('color-replacement')!.imageProcessor({
      size: { width: 4, height: 4 },
      bitmap: bitmapFrom(fieldOf(4, pixel)),
    })(args);
    return Array.from((canvas as unknown as PixelCanvas).ctx.getImageData(0, 0, 4, 4).data);
  };

  it.each(COLOR_REPLACEMENT_MODES)('%s survives the durable record, and replaying it gives the commit', (mode) => {
    const committed = argsFor([150, 120, 100], [40, 90, 200], mode);
    const { document, diagnostics } = convert(committed);

    expect(diagnostics).toEqual([]);
    const [operation] = replayDurableDocument(document).layers[layerId]!.operations;
    expect(operation).toMatchObject({ kind: 'apply-raster-processor', args: { mode } });
    const replayed = (operation as unknown as { args: ToolArgs }).args;
    expect(run(replayed, [150, 120, 100])).toEqual(run(committed, [150, 120, 100]));
  });

  it('is not added to a record that has none', () => {
    const { document } = convert(argsFor([150, 120, 100], [40, 90, 200], undefined));

    expect(replayDurableDocument(document).layers[layerId]!.operations[0]).not.toHaveProperty('args.mode');
  });

  it.each(['normal', 'Color', '', null, 2])('is refused when it is %j', (mode) => {
    const args = { ...argsFor([150, 120, 100], [40, 90, 200], 'color'), mode } as unknown as ColorReplacementToolArgs;

    const { document, diagnostics } = convert(args);
    expect(diagnostics).toEqual([
      expect.objectContaining({ message: expect.stringContaining('Color Replacement has no mode') }),
    ]);
    expect(document.history.map(({ operation }) => operation?.kind)).not.toContain('apply-raster-processor');
    expect(() => createColorReplacementPlan(fieldOf(4, [150, 120, 100]), args)).toThrow('has no mode');
    expect(() => run(args, [150, 120, 100])).toThrow('has no mode');
  });
});
