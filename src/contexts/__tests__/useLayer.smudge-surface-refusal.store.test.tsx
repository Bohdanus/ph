import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { FaultCanvas, installFaultCanvas } from '../../__tests__/fixtures/canvasFaults.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { SmudgeSurfaceError } from '../../tools/smudgeV2.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

/**
 * PEWORK-2275: a Smudge stroke whose work canvas cannot be used is refused. Nothing of it may reach the document. The
 * real store, `useLayers` and Smudge processor run here; the layer's pixels are supplied by a tracked canvas.
 */
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { ...size } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Probe = {
  state: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [state, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probe.current = { state, dispatch, layers, history };
  });
  return null;
};

const toolArgs = {
  toolName: 'smudge',
  algorithm: 2,
  size: 8,
  hardness: 50,
  strength: 80,
  mode: 'normal',
  points: [
    // From just right of the layer, where there is nothing to drag outwards.
    { x: 45, y: 15 },
    { x: 26, y: 15 },
  ],
  // A document larger than the layer, so the work canvas is larger than the result and an output canvas is made.
  layerBounds: { x: 0, y: 0, width: 40, height: 30 },
  documentBounds: { x: 0, y: 0, width: 80, height: 60 },
  clipToDocument: true,
} as unknown as ToolArgs;

const original = toolProcessors.smudge.imageProcessor;
type Context = Record<string, unknown> | null;
const pixelsOf = (source: unknown) => Array.from(readPixelSource(source)!.data);
/** What is done to one of each render's own canvases: 0 is the work canvas, 1 the output. */
const fault: { ordinal: number; edit: ((context: Context) => Context) | null } = { ordinal: 0, edit: null };
/** The canvases the current render has asked a context of, oldest first. */
let made: FaultCanvas[] = [];
/** The pixels the last successful render returned, copied before its canvas is given back. */
let painted: number[] = [];
let view: ReturnType<typeof render>;

beforeEach(() => {
  installFaultCanvas();
  // The shared stand-in answers a bitmap with no pixels in it; the committed layer has to keep what was painted.
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return { pixels: data, width, height, close: () => {} };
  });
  const pixels = new TrackedCanvas(size.width, size.height);
  pixels.ctx.pixels.fill(255);
  for (let y = 0; y < size.height; y += 1) {
    pixels.ctx.pixels.fill(0, y * size.width * 4, (y * size.width + size.width / 2) * 4);
  }
  toolProcessors.smudge.imageProcessor = ((params: ProcessorToolParams) => {
    const stroke = original({ ...params, bitmap: pixels as unknown as ImageBitmap, size });
    return (args: Parameters<typeof stroke>[0]) => {
      made = [];
      const result = stroke(args);
      painted = pixelsOf(result[0]);
      return result;
    };
  }) as typeof original;
  const usable = TrackedCanvas.prototype.getContext;
  vi.spyOn(FaultCanvas.prototype, 'getContext').mockImplementation(function (this: FaultCanvas) {
    const context = usable.call(this);
    if (this.site !== 'canvasWith') return context;
    if (!made.includes(this)) made.push(this);
    if (!fault.edit || made.indexOf(this) !== fault.ordinal) return context;
    // A copy, so that the fault leaves the canvas itself whole for the release that follows.
    return fault.edit(Object.create(context as object) as Context) as never;
  });
  fault.edit = null;
  view = render(
    <StoreProvider>
      <ProbeHost />
    </StoreProvider>
  );
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, { isBedrock: true }),
      target: makeLayer('target', 1),
    };
    probe.current!.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'D1',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'target',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'target',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName: 'smudge',
        },
      },
    });
  });
});

afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = original;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each<[string, number, (context: Context) => Context]>([
  ['the work canvas has no context', 0, () => null],
  ['the work canvas cannot be read', 0, (context) => Object.assign(context!, { getImageData: undefined })],
  ['the work canvas cannot be written', 0, (context) => Object.assign(context!, { putImageData: undefined })],
  [
    'the work canvas reads back another shape',
    0,
    (context) =>
      Object.assign(context!, { getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }) }),
  ],
  ['the output canvas has no context', 1, () => null],
])('publishes nothing when %s, and the next stroke commits and replays', async (_name, ordinal, edit) => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fault.ordinal = ordinal;
  fault.edit = edit;
  const opened = probe.current!.state;

  act(() => {
    expect(probe.current!.layers.tempUpdateLayer({ id: 'target', toolArgs })).toBe(false);
  });
  await act(async () => {
    expect(await probe.current!.layers.updateLayerByTool({ id: 'target', toolArgs })).toBe(false);
  });

  expect(errors.mock.calls.some(([error]) => error instanceof SmudgeSurfaceError)).toBe(true);
  expect(probe.current!.state.history).toBe(opened.history);
  expect(probe.current!.state.historyIndex).toBe(0);
  expect(probe.current!.state.layers.target.tmpCanvas).toBeNull();
  expect(probe.current!.state.layers.target.bitmap).toBe(opened.layers.target.bitmap);
  expect(probe.current!.state.hasUnsavedChanges).toBe(opened.hasUnsavedChanges);

  fault.edit = null;
  await act(async () => {
    expect(await probe.current!.layers.updateLayerByTool({ id: 'target', toolArgs })).toBe(true);
  });
  expect(made).toHaveLength(2);
  expect(probe.current!.state.history).toHaveLength(2);
  expect(probe.current!.state.historyIndex).toBe(1);
  const committed = pixelsOf(probe.current!.state.layers.target.bitmap);
  expect(committed).toEqual(painted);
  // The two tones have moved into each other: something between them is there now.
  expect(committed.some((value) => value > 0 && value < 255)).toBe(true);

  await act(async () => {
    await probe.current!.history.undo();
  });
  expect(probe.current!.state.historyIndex).toBe(0);
  await act(async () => {
    await probe.current!.history.redo();
  });
  expect(probe.current!.state.historyIndex).toBe(1);
  expect(pixelsOf(probe.current!.state.layers.target.bitmap)).toEqual(committed);
});
