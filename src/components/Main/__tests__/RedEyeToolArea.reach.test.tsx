import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { Layer, LayerOperation, LayersRecord } from '../../../contexts/layer-types.ts';
import { RedEyeToolArea } from '../RedEyeToolArea.tsx';
import { stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * Which presses stage a transformed layer. The raster a press must reach is the layer as it is presented: its evaluated
 * extent, whole pixels, starting wherever the transform puts it. Each case lists that origin and size worked out by hand
 * from the transform, and the presses are placed against them: on the first and last pixel, one step outside, in the gap
 * a fractional extent leaves inside its whole-pixel raster, and at points that are not numbers.
 */

const storeState = vi.hoisted((): { layers: LayersRecord; activeLayerId: string | null } => ({
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted((): unknown[] => []);
const staged = vi.hoisted(() => ({ calls: 0 }));
const pressAt = vi.hoisted(() => ({ x: 0, y: 0 }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      getCurrentState() {
        return this;
      },
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 5000, height: 4000 },
      documentFrame: null,
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool: (update: unknown) => updates.push(update) }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerUpValid: () => true,
    getLocalCoords: () => ({ x: pressAt.x, y: pressAt.y }),
  }),
}));
vi.mock('../../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    stageProcessorInputForTool: (...args: Parameters<typeof actual.stageProcessorInputForTool>) => {
      staged.calls++;
      return actual.stageProcessorInputForTool(...args);
    },
  };
});

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  storeState.layers = {};
  storeState.activeLayerId = null;
  toolState.toolArgs = {};
  updates.length = 0;
  staged.calls = 0;
});

const carrier = (width: number, height: number) =>
  ({ width, height, pixels: new Uint8ClampedArray(width * height * 4) }) as unknown as ImageBitmap;

const affine = (transform: { a: number; b: number; c: number; d: number; e: number; f: number }): LayerOperation => ({
  id: 'op',
  kind: 'affine-transform',
  transform,
  enabled: true,
});

const makeLayer = (overrides: Partial<Layer>): Layer => ({
  id: 'layer',
  name: 'Layer',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: carrier(8, 8),
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 8, height: 8 },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Case = {
  name: string;
  layer: Layer;
  /** Where the presented raster starts in the document, and its whole-pixel size. Worked out by hand. */
  origin: [number, number];
  size: [number, number];
};

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

const CASES: Case[] = [
  {
    name: 'a plain layer, offset in the document',
    layer: makeLayer({ pos: { x: 100, y: 50, width: 8, height: 6 }, bitmap: carrier(8, 6) }),
    origin: [100, 50],
    size: [8, 6],
  },
  {
    // (x, y) -> (-y, x): the 6 x 4 layer covers x in [-4, 0] and y in [0, 6] around its position.
    name: 'a quarter turn about the layer origin, which moves the raster left of the layer position',
    layer: makeLayer({
      pos: { x: 100, y: 50, width: 6, height: 4 },
      bitmap: carrier(6, 4),
      operations: [affine({ a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 })],
    }),
    origin: [96, 50],
    size: [4, 6],
  },
  {
    // x -> -x: 7.5 wide, covering x in [-7.5, 0], so a raster of 8 whole pixels from 2.5.
    name: 'a mirror, with a fractional width',
    layer: makeLayer({
      pos: { x: 10, y: 20, width: 7.5, height: 5 },
      bitmap: carrier(8, 5),
      operations: [affine({ ...IDENTITY, a: -1 })],
    }),
    origin: [2.5, 20],
    size: [8, 5],
  },
  {
    // x -> x + y / 2: corners at 0, 6, 8 and 2 on a 6 x 4 layer, so 8 wide.
    name: 'a skew',
    layer: makeLayer({
      pos: { x: 30, y: 30, width: 6, height: 4 },
      bitmap: carrier(6, 4),
      operations: [affine({ ...IDENTITY, c: 0.5 })],
    }),
    origin: [30, 30],
    size: [8, 4],
  },
  {
    // 6 x 0.4 = 2.4 wide, 5 x 0.4 = 2 tall: 3 x 2 whole pixels. A fraction under a half still gets its pixel.
    name: 'a shrink to a fractional width below one half',
    layer: makeLayer({
      pos: { x: 5, y: 5, width: 6, height: 5 },
      bitmap: carrier(6, 5),
      operations: [affine({ ...IDENTITY, a: 0.4, d: 0.4 })],
    }),
    origin: [5, 5],
    size: [3, 2],
  },
  {
    name: 'a source with more pixels than the layer is wide (physical and logical size differ)',
    layer: makeLayer({ pos: { x: 3, y: 4, width: 6, height: 4 }, bitmap: carrier(12, 8) }),
    origin: [3, 4],
    size: [6, 4],
  },
  {
    name: 'a baked raster, whose bounds are not the layer position',
    layer: makeLayer({
      pos: { x: 0, y: 0, width: 6, height: 4 },
      tmpCanvas: carrier(5, 3),
      bitmap: carrier(6, 4),
      presentationBounds: { x: 41, y: 42, width: 5, height: 3 },
      operations: [affine({ ...IDENTITY, a: 2, d: 2 })],
    }),
    origin: [41, 42],
    size: [5, 3],
  },
  {
    name: 'a disabled transform presents nothing',
    layer: makeLayer({
      pos: { x: 7, y: 9, width: 6, height: 4 },
      bitmap: carrier(6, 4),
      operations: [{ ...affine({ ...IDENTITY, a: 3, d: 3 }), enabled: false }],
    }),
    origin: [7, 9],
    size: [6, 4],
  },
];

/** Presses relative to a case: where they fall, and whether they reach the raster. */
const pressesFor = ({ origin: [ox, oy], size: [width, height] }: Case) =>
  [
    ['the first pixel', ox, oy, true],
    ['the centre of the first pixel', ox + 0.5, oy + 0.5, true],
    ['the start of the last pixel', ox + width - 1, oy + height - 1, true],
    ['the last pixel, a step short of its far corner', ox + width - 1e-7, oy + height - 1e-7, true],
    ['the far x edge', ox + width, oy + 1, false],
    ['the far y edge', ox + 1, oy + height, false],
    ['a step before the first column', ox - 1e-7, oy + 1, false],
    ['a step before the first row', ox + 1, oy - 1e-7, false],
    ['a pixel before the first column', ox - 1, oy + 1, false],
    ['far from it', -5000, -4000, false],
    ['far beyond it', 1e9, 1e9, false],
    ['an x that is not a number', Number.NaN, oy + 1, false],
    ['a y that is not a number', ox + 1, Number.NaN, false],
    ['an infinite x', Number.POSITIVE_INFINITY, oy + 1, false],
  ] as const;

const press = (layer: Layer, x: number, y: number) => {
  storeState.layers = { [layer.id]: layer };
  storeState.activeLayerId = layer.id;
  toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50 };
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { container, unmount } = render(<RedEyeToolArea className="area" />);
  pressAt.x = x;
  pressAt.y = y;
  fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0 });
  unmount();
  const errors = consoleErrorSpy.mock.calls.length;
  consoleErrorSpy.mockRestore();
  return { stagedCalls: staged.calls, errors };
};

describe('RedEyeToolArea stages a layer only for a press that can reach its presented raster', () => {
  for (const testCase of CASES) {
    describe(testCase.name, () => {
      it.each(pressesFor(testCase).map((row) => [...row]))('%s', (_name, x, y, reaches) => {
        const { stagedCalls, errors } = press(testCase.layer, x as number, y as number);

        expect(stagedCalls).toBe(reaches ? 1 : 0);
        // A press that cannot reach the raster is turned away silently; nothing is corrected either way here.
        if (!reaches) expect(errors).toBe(0);
        expect(updates).toHaveLength(0);
      });
    });
  }

  it('corrects a red pixel in the last column of a fractional-width raster, pressed inside the fractional gap', () => {
    const width = 9;
    const height = 7;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < width * height; index++) pixels.set([120, 110, 100, 255], index * 4);
    for (const [x, y] of [
      [8, 3],
      [8, 4],
      [7, 3],
      [7, 4],
    ]) {
      pixels.set([220, 20, 20, 255], (y * width + x) * 4);
    }
    const layer = makeLayer({
      pos: { x: 20, y: 10, width: 8.5, height },
      bitmap: { width, height, pixels } as unknown as ImageBitmap,
    });

    // x = 28.75 is local 8.75: past the 8.5 of the layer, inside the 9 whole pixels of its raster.
    press(layer, 28.75, 13.5);

    expect(updates).toEqual([
      { toolArgs: expect.objectContaining({ toolName: 'red-eye', point: { x: 8.75, y: 3.5 } }) },
    ]);
  });
});
