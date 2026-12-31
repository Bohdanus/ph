import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FILL_TOOL_PRESENTATION_UNAVAILABLE, FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos, Selection, Size } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '../../../__tests__/fixtures/trackedCanvas.ts';

/**
 * What the Paint Bucket and the Magic Eraser refuse because of size, over the real store: the document too large to
 * sample all layers, and the active layer too large to fill or erase. Each refusal says why in the footer, in the
 * words below, asks the budget with the document measured as it is composed (each side rounded up), builds nothing
 * when the document is the reason, and leaves layers, history, selection and previews as they were. The doubles are
 * the pointer mapping, the toolbar args, the two budget numbers and the pixel canvas.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

/** The document budget is asked as `isRasterSelectionSizeWithinBudget(width, height)`; the layer budget is a cap. */
const budget = vi.hoisted(() => ({
  maxPixels: Number.POSITIVE_INFINITY,
  stagingCap: null as number | null,
  asked: [] as Array<[number, number]>,
}));
vi.mock('../../../util/selection-mask.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../util/selection-mask.ts')>();
  return {
    ...actual,
    get MAX_RASTER_SELECTION_PIXELS() {
      return budget.stagingCap ?? actual.MAX_RASTER_SELECTION_PIXELS;
    },
    isRasterSelectionSizeWithinBudget: (width: number, height: number) => {
      budget.asked.push([width, height]);
      return width * height <= budget.maxPixels && actual.isRasterSelectionSizeWithinBudget(width, height);
    },
  };
});

/** A staging failure that is not the budget: the presentation of the layer cannot be built at all. */
const staging = vi.hoisted(() => ({ fault: null as Error | null }));
vi.mock('../../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    stageProcessorInput: (...args: Parameters<typeof actual.stageProcessorInput>) => {
      if (staging.fault) throw staging.fault;
      return actual.stageProcessorInput(...args);
    },
  };
});

const SIZE = { width: 8, height: 6 };
const WHITE = [255, 255, 255, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const full: Pos = { x: 0, y: 0, ...SIZE };

const DOCUMENT_REFUSAL =
  'This document is too large to fill from all layers. Turn All Layers off to fill the active layer.';

const raster = (width: number, height: number, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  selection: ReturnType<typeof useSelectionHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const selection = useSelectionHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, history, selection, status };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

/** A white bedrock, a layer with a black column at x = 3, and an empty active layer. */
async function openDocument(paintSize: Size = { width: 8, height: 6 }) {
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <FillToolArea className="fill-area" />
    </StoreProvider>
  );
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  const ids: string[] = [];
  for (const [name, colour, isBedrock] of [
    ['Background', () => WHITE, true],
    ['lines', (x: number) => (x === 3 ? BLACK : CLEAR), false],
    ['paint', () => CLEAR, false],
  ] as const) {
    const pos = name === 'paint' ? { x: 0, y: 0, ...paintSize } : full;
    await run(() =>
      now().layers.createLayerFromBitmap(
        {
          bitmap: raster(pos.width, pos.height, colour),
          name,
          pos,
          isBedrock,
          ...(isBedrock ? { size: SIZE } : {}),
        } as never,
        isBedrock
      )
    );
    ids.push(now().store.activeLayerId!);
  }
  await run(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  return {
    ids,
    paint: ids[2]!,
    click: (x = 0, y = 0, button = 0) => run(() => fireEvent.pointerDown(area, { button, clientX: x, clientY: y })),
    arm: (args: FillToolArgs) => {
      toolState.toolArgs = args;
      view.rerender(tree());
    },
    setFrame: (width: number, height: number) =>
      act(() => now().dispatch({ type: 'BATCH_UPDATES', payload: { documentFrame: { x: 0, y: 0, width, height } } })),
  };
}

const bucket = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#000000',
  pos: { x: 0, y: 0 },
  sampleAllLayers: true,
  ...overrides,
});

const selectRectangle = async () => {
  const rectangle = createCommittedRectangleSelection({
    id: 'selection',
    rect: { x1: 1, y1: 1, x2: 6, y2: 3 },
    imageSize: SIZE,
  })!;
  await run(() =>
    now().selection.commitSelection({ ...rectangle, metadata: { featherRadius: 0 } } as Selection, 'create')
  );
};

/** Everything a refused click must leave alone, in one comparable value. */
const stateOf = (ids: string[]) =>
  JSON.stringify({
    pixels: ids.map((id) => {
      const layer = now().store.layers[id]!;
      return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
    }),
    history: now().store.history.length,
    cursor: now().store.durableDocument?.cursor,
    active: now().store.activeLayerId,
    selections: now().store.selections,
    previews: Object.keys(now().store.previewLayers.current ?? {}),
  });

beforeEach(() => {
  budget.maxPixels = Number.POSITIVE_INFINITY;
  budget.stagingCap = null;
  budget.asked.length = 0;
  staging.fault = null;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  clearCommandStatus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the document is too large to sample all layers', () => {
  it('asks the budget about the document as it is composed, each side rounded up, and says why in these words', async () => {
    const env = await openDocument();
    env.arm(bucket());
    env.setFrame(7.5, 5.25);
    const entries = now().store.history.length;

    // The composite of a 7.5 by 5.25 document is 8 by 6: exactly 48 pixels fit, 47 do not, however the sides round.
    // Floor would measure it 7 by 5 and round 8 by 5, and both would let a composite of 48 pixels through at 47.
    budget.maxPixels = 47;
    await env.click();
    expect(budget.asked).toContainEqual([8, 6]);
    expect(now().status?.refusal).toEqual({ code: 'over-pixel-limit', message: DOCUMENT_REFUSAL });
    expect(now().store.history).toHaveLength(entries);

    budget.maxPixels = 48;
    budget.asked.length = 0;
    await env.click();
    expect(budget.asked[0]).toEqual([8, 6]);
    expect(now().status).toBeNull();
    expect(now().store.history).toHaveLength(entries + 1);
  });

  it('asks the width and the height as two numbers, not one side twice', async () => {
    const env = await openDocument();
    env.arm(bucket());
    // 8 by 6 is 48 pixels. Two sides of 8 would be 64, two of 6 would be 36.
    budget.maxPixels = 48;
    const entries = now().store.history.length;

    await env.click();

    expect(budget.asked).toContainEqual([8, 6]);
    expect(now().status).toBeNull();
    expect(now().store.history).toHaveLength(entries + 1);
  });

  it('builds no canvas at all when it refuses, and leaves layers, history, selection and previews as they were', async () => {
    const env = await openDocument();
    env.arm(bucket());
    await selectRectangle();
    budget.maxPixels = 47;
    const before = stateOf(env.ids);
    const canvases = installTrackedCanvas();
    const created = vi.spyOn(document, 'createElement');

    await env.click();

    expect(now().status?.refusal.message).toBe(DOCUMENT_REFUSAL);
    expect(canvases).toHaveLength(0);
    expect(created.mock.calls.filter(([tag]) => tag === 'canvas')).toEqual([]);
    expect(stateOf(env.ids)).toBe(before);
  });

  it('is not asked for the Magic Eraser, which never samples the document', async () => {
    // The layer is 12 pixels and fits; the document is 48 and does not.
    const env = await openDocument({ width: 4, height: 3 });
    env.arm(bucket({ toolName: 'magic-eraser' }));
    budget.maxPixels = 20;
    const entries = now().store.history.length;

    await env.click();

    expect(budget.asked).not.toContainEqual([8, 6]);
    expect(now().status).toBeNull();
    expect(now().store.history).toHaveLength(entries + 1);
  });

  it.each([[false], [undefined]])(
    'is not asked with the option %s: the layer is filled whatever the document size',
    async (sampleAllLayers) => {
      const env = await openDocument({ width: 4, height: 3 });
      budget.maxPixels = 20;
      env.arm(bucket({ sampleAllLayers }));
      const entries = now().store.history.length;

      await env.click();

      expect(budget.asked).not.toContainEqual([8, 6]);
      expect(now().status).toBeNull();
      expect(now().store.history).toHaveLength(entries + 1);
    }
  );

  it('shows the notice once, keeps it for a secondary button press, and clears it with the next click that goes ahead', async () => {
    const env = await openDocument();
    env.arm(bucket());
    budget.maxPixels = 47;
    const entries = now().store.history.length;

    await env.click();
    const notice = now().status;
    expect(notice?.refusal.message).toBe(DOCUMENT_REFUSAL);

    await env.click(0, 0, 2);
    expect(now().status).toBe(notice);

    await env.click();
    expect(now().status?.refusal.message).toBe(DOCUMENT_REFUSAL);
    expect(now().store.history).toHaveLength(entries);

    budget.maxPixels = Number.POSITIVE_INFINITY;
    await env.click();
    expect(now().status).toBeNull();
    expect(now().store.history).toHaveLength(entries + 1);
  });
});

describe('the active layer is too large to fill or erase', () => {
  it.each([
    ['Paint Bucket with All Layers on', bucket(), 'This layer is too large to fill.'],
    ['Paint Bucket with All Layers off', bucket({ sampleAllLayers: false }), 'This layer is too large to fill.'],
    [
      'Paint Bucket with All Layers never set',
      bucket({ sampleAllLayers: undefined }),
      'This layer is too large to fill.',
    ],
    ['Magic Eraser', bucket({ toolName: 'magic-eraser' }), 'This layer is too large to erase.'],
  ])('%s: says so in these words, asks no document question, and changes nothing', async (_name, args, message) => {
    const env = await openDocument();
    env.arm(args);
    await selectRectangle();
    const before = stateOf(env.ids);
    budget.stagingCap = 40;
    budget.asked.length = 0;

    await env.click();

    expect(now().status?.refusal).toEqual({ code: 'over-pixel-limit', message });
    expect(budget.asked).toEqual([]);
    expect(stateOf(env.ids)).toBe(before);
  });

  it('wins over the document refusal when both apply, because the layer is staged first', async () => {
    const env = await openDocument();
    env.arm(bucket());
    budget.stagingCap = 40;
    budget.maxPixels = 0;

    await env.click();

    expect(now().status?.refusal.message).toBe('This layer is too large to fill.');
  });

  it('is exact at the cap: a layer of exactly the cap fills, one pixel more is refused', async () => {
    const env = await openDocument();
    env.arm(bucket({ sampleAllLayers: false }));
    const entries = now().store.history.length;

    budget.stagingCap = 48;
    await env.click();
    expect(now().status).toBeNull();
    expect(now().store.history).toHaveLength(entries + 1);

    await run(() => now().history.undo());
    const afterUndo = now().store.history.length;
    budget.stagingCap = 47;
    await env.click();
    expect(now().status?.refusal.message).toBe('This layer is too large to fill.');
    expect(now().store.history).toHaveLength(afterUndo);
  });

  it('tells a layer that cannot be staged for another reason from one that is too large: no footer notice', async () => {
    const env = await openDocument();
    // All Layers stages nothing to ask its question (PEWORK-2054), so the fault is met by the single-layer bucket.
    env.arm(bucket({ sampleAllLayers: false }));
    staging.fault = new Error('the presentation cannot be built');
    const before = stateOf(env.ids);

    await env.click();

    expect(now().status).toBeNull();
    expect(console.error).toHaveBeenCalledWith(FILL_TOOL_PRESENTATION_UNAVAILABLE, expect.any(String), staging.fault);
    expect(stateOf(env.ids)).toBe(before);
  });
});
