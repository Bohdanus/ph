import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { FaultCanvas, installFaultCanvas } from '../../__tests__/fixtures/canvasFaults.ts';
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
};
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [state, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { state, dispatch, layers };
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
    { x: 14, y: 15 },
    { x: 26, y: 15 },
  ],
} as unknown as ToolArgs;

const original = toolProcessors.smudge.imageProcessor;
/** Whether each render's work canvas, the first one it makes, is refused a context. Later canvases stay usable. */
const fault = { work: false, pending: false };
let view: ReturnType<typeof render>;

beforeEach(() => {
  installFaultCanvas();
  const pixels = new TrackedCanvas(size.width, size.height);
  pixels.ctx.pixels.fill(255);
  for (let y = 0; y < size.height; y += 1) {
    pixels.ctx.pixels.fill(0, y * size.width * 4, (y * size.width + size.width / 2) * 4);
  }
  toolProcessors.smudge.imageProcessor = ((params: ProcessorToolParams) => {
    const stroke = original({ ...params, bitmap: pixels as unknown as ImageBitmap, size });
    return (args: Parameters<typeof stroke>[0]) => {
      fault.pending = fault.work;
      return stroke(args);
    };
  }) as typeof original;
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

it('publishes nothing when the work canvas has no context, and commits once when it has one', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const usable = TrackedCanvas.prototype.getContext;
  const broken = vi.spyOn(FaultCanvas.prototype, 'getContext').mockImplementation(function (this: FaultCanvas) {
    if (this.site !== 'canvasWith' || !fault.pending) return usable.call(this);
    fault.pending = false;
    return null as never;
  });
  fault.work = true;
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

  broken.mockRestore();
  fault.work = false;
  await act(async () => {
    expect(await probe.current!.layers.updateLayerByTool({ id: 'target', toolArgs })).toBe(true);
  });
  expect(probe.current!.state.history).toHaveLength(2);
  expect(probe.current!.state.historyIndex).toBe(1);
});
