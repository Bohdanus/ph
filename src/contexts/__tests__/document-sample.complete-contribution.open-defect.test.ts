/**
 * PEWORK-2184 open defect: `composeDocumentSample` leaves out a visible layer it cannot draw and still returns a
 * sample. The draw answering `false`, a filter argument with no number in it and a filter this browser lacks all
 * produce the sample a hidden layer would produce, so the All Layers flood mask reaches across pixels the layer holds.
 *
 * The `it.fails` cases state the required result: no sample, by `null` or by a throw. Make them ordinary cases when it
 * holds, and remove the "as it is today" cases, which prove each scenario reaches the defect. A repair made only in the
 * consumers, leaving this function's result as it is, does not turn these red.
 *
 * The controls must keep passing: a layer that is hidden, empty, transparent or at zero opacity contributes nothing and
 * is no reason to refuse, and a vector layer without a cached raster is drawn from its source.
 *
 * The renderer and the flood mask are real; only the canvas is the pixel fixture, which records filters without
 * applying them. No mounted tool, history replay or browser is exercised here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  PixelContext,
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { createAllLayersFillMask } from '../../tools/fill.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { retireCanvas } from '../retire-canvas.ts';

const SIZE = { width: 2, height: 1 } as const;
const FRAME = { x: 0, y: 0, ...SIZE };
const BLACK_BLACK = [0, 0, 0, 255, 0, 0, 0, 255];
const BLACK_RED = [0, 0, 0, 255, 255, 0, 0, 255];

const bitmap = (pixels: readonly number[]) =>
  bitmapFrom({ ...SIZE, data: new Uint8ClampedArray(pixels), colorSpace: 'srgb' } as ImageData);

const layer = (id: string, pixels: readonly number[], overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: id === 'base',
  tmpCanvas: null,
  bitmap: bitmap(pixels),
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: id === 'base' ? 0 : 1,
  pos: { ...FRAME },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

const baseLayer = () => layer('base', BLACK_BLACK);
const redRight = (overrides: Partial<Layer> = {}) => layer('red-right', [0, 0, 0, 0, 255, 0, 0, 255], overrides);

const blur = (radius: unknown): Layer['operations'] => [
  { id: 'blur', kind: 'filter', args: { toolName: 'blur', radius: radius as number }, enabled: true },
];

/** Composes over the black base and asks the bucket's own All Layers mask, seeded on the left pixel. */
const sampleAndFill = (top: Layer) => {
  let sample: ReturnType<typeof composeDocumentSample>;
  try {
    sample = composeDocumentSample([baseLayer(), top], FRAME);
  } catch (error) {
    return { status: 'refused' as const, error };
  }
  if (!sample) return { status: 'refused' as const };

  try {
    const { bitmap: surface } = sample;
    const mask = (contiguous: boolean) => {
      const match = createAllLayersFillMask(sample, FRAME, SIZE, { pos: { x: 0, y: 0 }, tolerance: 0, contiguous });
      return match && Array.from(match.mask);
    };
    return {
      status: 'sampled' as const,
      pixels: Array.from(readPixelSource(surface)!.data),
      contiguousMask: mask(true),
      noncontiguousMask: mask(false),
    };
  } finally {
    retireCanvas(sample.bitmap as OffscreenCanvas);
  }
};

const WITHOUT_RED = { status: 'sampled', pixels: BLACK_BLACK, contiguousMask: [1, 1], noncontiguousMask: [1, 1] };
const WITH_RED = { status: 'sampled', pixels: BLACK_RED, contiguousMask: [1, 0], noncontiguousMask: [1, 0] };

/** A visible layer the renderer cannot draw. Each returns it and, where the fault is outside the layer, sets it. */
const FAULTS: ReadonlyArray<readonly [string, () => Layer]> = [
  ['has no raster to draw', () => redRight({ bitmap: null })],
  ['has a released raster', () => redRight({ bitmap: { width: 0, height: 0 } as ImageBitmap })],
  ['has a filter argument with no number', () => redRight({ operations: blur('not a number') })],
  [
    'needs a filter this browser lacks',
    () => {
      overrideCanvasFilterSupport(false);
      return redRight({ operations: blur(1) });
    },
  ],
];

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  overrideCanvasFilterSupport(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PEWORK-2184: a document sample needs every visible contribution', () => {
  it('bounds the black fill to the left pixel when the red layer is drawn', () => {
    expect(sampleAndFill(redRight())).toEqual(WITH_RED);
  });

  it.each(FAULTS)('as it is today: a visible layer that %s is left out and the fill crosses it', (_, arrange) => {
    expect(sampleAndFill(arrange())).toEqual(WITHOUT_RED);
  });

  it.fails.each(FAULTS)('open defect: refuses the sample when a visible layer %s', (_, arrange) => {
    expect(sampleAndFill(arrange())).toMatchObject({ status: 'refused' });
  });

  it.each<[string, () => Layer]>([
    ['hidden', () => redRight({ visible: false })],
    ['hidden with no raster', () => redRight({ visible: false, bitmap: null })],
    ['transparent', () => redRight({ bitmap: bitmap([0, 0, 0, 0, 0, 0, 0, 0]) })],
    ['at zero opacity', () => redRight({ opacity: 0 })],
    ['at zero fill opacity', () => redRight({ fillOpacity: 0 })],
    ['without area', () => redRight({ pos: { x: 0, y: 0, width: 0, height: 1 } })],
    [
      'newly added and empty',
      () =>
        createLayerSource({
          layers: {},
          source: { kind: 'blank', isBedrock: false, color: '#ff0000', opacity: 0, pos: { ...FRAME } },
        }),
    ],
  ])('samples the document beside a layer that is %s', (_, arrange) => {
    expect(sampleAndFill(arrange())).toEqual(WITHOUT_RED);
  });

  it('draws a shape layer that has no cached raster from its source', () => {
    // The fixture never rasterises a stroke and has no `strokeRect`, which a rectangle shape calls after its fill.
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends PixelOffscreenCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          Object.assign(this.ctx, { strokeRect: () => undefined });
        }
      }
    );
    const shape = redRight({
      bitmap: null,
      source: {
        kind: 'tool',
        isBedrock: false,
        pos: { ...FRAME },
        args: {
          toolName: 'shape',
          figure: 'rectangle',
          start: { x: 1, y: 0 },
          end: { x: 2, y: 1 },
          hasFill: true,
          backgroundColor: '#ff0000',
          color: '#ff0000',
          alpha: 1,
          lineWidth: 1,
        },
      },
    });

    expect(sampleAndFill(shape)).toEqual(WITH_RED);
  });

  it('refuses the sample when drawing a layer fails for any other reason', () => {
    const top = redRight();
    const draw = PixelContext.prototype.drawImage;
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (this: PixelContext, source, ...args) {
      if (source === top.bitmap) throw new Error('draw refused');
      draw.call(this, source, ...args);
    });

    expect(() => composeDocumentSample([baseLayer(), top], FRAME)).toThrow('draw refused');
    vi.restoreAllMocks();
    expect(sampleAndFill(top)).toEqual(WITH_RED);
  });

  it('samples the red layer again once the browser has the filter', () => {
    const filtered = redRight({ operations: blur(1) });

    overrideCanvasFilterSupport(false);
    sampleAndFill(filtered);
    overrideCanvasFilterSupport(true);

    expect(sampleAndFill(filtered)).toEqual(WITH_RED);
  });
});
