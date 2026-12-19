// PROPOSED (PEWORK-595 review). Goes in src/components/ToolbarsRight/Colors/__tests__/.
// The REAL StoreProvider, CurrentToolProvider, useLayers and useHistory, with the real Color bar. Stubs: a controlled
// requestAnimationFrame, a DEFERRED createImageBitmap, and the layer renderer, which records what the canvas would show.
// The "pixels" of jsdom are that record: every layer has a distinct source colour, the renderer writes those colours and the colour
// operations it was handed into the canvas, and createImageBitmap copies what the canvas shows at the moment it is called.
// Every test in this file passes at HEAD ae0018a1e.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../../contexts/useLayer.ts';
import { useHistory } from '../../../../contexts/useHistory.ts';
import { documentFrameFromSize, type DocumentFrame } from '../../../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../../../contexts/layer-types.ts';
import {
  claimDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../../hooks/document-gesture.ts';
import { overrideCanvasFilterSupport } from '../../../../util/canvas-filter.ts';
import { MERGE_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../../tools/settings.ts';
import Color from '../Color.tsx';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;
const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));

vi.mock('../../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

type Tagged = { shown?: string };
type ShownLayer = { id: string; raster: string | undefined; grayscale: number[] };

/** What a layer contributes to the canvas: its raster tag and every enabled colour operation, in order. */
const shownLayer = (layer: Layer): ShownLayer => ({
  id: layer.id,
  raster: layer.source?.kind === 'blank' ? layer.source.color : undefined,
  grayscale: layer.operations.flatMap((operation) =>
    operation.enabled && 'args' in operation && operation.args.toolName === 'color' ? [operation.args.grayscale] : []
  ),
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  tool: ReturnType<typeof useCurrentTool>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};

function Probe() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, layers, history, tool };
  });
  return null;
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

/** The layer's pixels are its blank source colour: a preview layer drops its tmpCanvas and re-renders from the source. */
const PIXELS = { A: '#aa0000', B: '#00bb00', C: '#0000cc' } as const;

function makeLayer(id: keyof typeof PIXELS, order: number): Layer {
  const raster = new OffscreenCanvas(40, 20);
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: raster,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: PIXELS[id], opacity: 1, pos: { x: 0, y: 0, width: 40, height: 20 } },
  };
}

function openDocument(documentId: string, layers: LayersRecord) {
  live().dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        {
          id: `${documentId}-baseline`,
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: Object.keys(layers)[0]!,
          documentSource: { layers, size, frame },
        },
      ],
      historyIndex: 0,
      updates: {
        layers,
        totalSize: size,
        documentFrame: frame,
        hasImage: true,
        activeLayerId: Object.keys(layers).at(-1)!,
      },
    },
  });
}

/** A requestAnimationFrame the test steps by hand, whose cancel really cancels. */
function controlledFrames() {
  const queued = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));
  return {
    pending: () => queued.size,
    run: () =>
      act(() => {
        const due = [...queued.values()];
        queued.clear();
        due.forEach((callback) => callback(0));
      }),
  };
}

/**
 * A createImageBitmap that waits for the test when it is asked for the DOCUMENT canvas (the merge's capture), copying the
 * canvas as it is AT THE CALL. Layer-presentation promotion also calls it, with a layer raster; that one answers at once.
 */
function deferredCapture() {
  const waiting: Array<() => void> = [];
  const captured: string[] = [];
  vi.spyOn(globalThis, 'createImageBitmap').mockImplementation((source) => {
    if (source !== live().store.canvasRef.current) {
      return Promise.resolve({ width: 40, height: 20, close: vi.fn() } as unknown as ImageBitmap);
    }
    const shown = (source as HTMLCanvasElement).dataset.shown ?? '[]';
    captured.push(shown);
    return new Promise<ImageBitmap>((resolve) => {
      waiting.push(() => resolve({ width: 800, height: 600, close: vi.fn(), shown } as unknown as ImageBitmap));
    });
  });
  return {
    captures: () => captured,
    settle: () => act(async () => void waiting.splice(0).forEach((resolve) => resolve())),
  };
}

let frames: ReturnType<typeof controlledFrames>;
let capture: ReturnType<typeof deferredCapture>;

function mount(layers: LayersRecord = { A: makeLayer('A', 0), B: makeLayer('B', 1) }) {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <Probe />
        <Color />
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    live().store.canvasRef.current = document.createElement('canvas');
    live().store.toolOverlayRef.current = document.createElement('canvas');
    openDocument('doc-one', layers);
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'color' }));
  // Whatever the store scheduled while mounting is not under test.
  frames.run();
}

const slider = (name: RegExp) => screen.getByRole('slider', { name }) as HTMLInputElement;
const move = (name: RegExp, value: string) => act(() => void fireEvent.change(slider(name), { target: { value } }));
const clickMerge = () => act(() => void fireEvent.click(screen.getByRole('button', { name: 'Merge all' })));
const settle = () => capture.settle();

const actions = () => live().store.history.map((entry) => entry.actionName);
const toolEntries = () => live().store.history.filter((entry) => entry.actionName === TOOL_ACTION);
const toolEntryGrayscale = () => toolEntries().map((entry) => (entry.args as { grayscale: number }).grayscale);
const layerIds = () => Object.keys(live().store.layers).sort();
const previewIds = () => Object.keys(live().store.previewLayers.current);

beforeEach(() => {
  // A committed value is saved as the next session's starting value; without this a later test starts on the value it moves to,
  // and moving a slider to the value it already shows fires no change event at all.
  localStorage.clear();
  Object.assign(lastSavedSettings.color, defaultSettings.color);
  overrideCanvasFilterSupport(true);
  frames = controlledFrames();
  capture = deferredCapture();
  drawLayersToCanvas.mockImplementation((canvas, layers) => {
    canvas.dataset.shown = JSON.stringify(layers.map(shownLayer));
    return true;
  });
});

afterEach(() => {
  resetDocumentGestures();
  overrideCanvasFilterSupport(null);
  drawLayersToCanvas.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Color Merge all against the real provider (PEWORK-595)', () => {
  it('direct slider -> Merge publishes the LAST queued value once, merges the adjusted canvas once, and a late frame does nothing', async () => {
    mount();
    move(/Grayscale/, '10');
    move(/Grayscale/, '30');
    expect(frames.pending()).toBe(1);

    clickMerge();

    // The flush ran inside the click: the frame is gone, the value was committed once, and the capture saw it on B only.
    expect(frames.pending()).toBe(0);
    expect(previewIds()).toEqual([]);
    expect(toolEntryGrayscale()).toEqual([30]);
    expect(live().store.history.at(-1)?.layerId).toBe('B');
    expect(capture.captures()).toHaveLength(1);
    const captured: ShownLayer[] = JSON.parse(capture.captures()[0]!);
    expect(captured).toEqual([
      { id: 'A', raster: PIXELS.A, grayscale: [] },
      { id: 'B', raster: PIXELS.B, grayscale: [30] },
    ]);

    await settle();

    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(layerIds()).toHaveLength(1);
    const merged = live().store.layers[layerIds()[0]!]!;
    expect(live().store.activeLayerId).toBe(merged.id);
    expect(JSON.parse((merged.bitmap as unknown as Tagged).shown!)).toEqual(captured);
    expect(live().tool.toolArgs).toMatchObject({ toolName: 'color', grayscale: 30 });

    // No frame is left to publish after the merge, and a stray one would find nothing to do.
    frames.run();
    expect(previewIds()).toEqual([]);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(layerIds()).toEqual([merged.id]);
    expect(live().store.layers[merged.id]!.operations).toEqual([]);
  });

  it('the direct click and a control that lets the frame publish first end in the same document', async () => {
    mount();
    move(/Grayscale/, '10');
    move(/Grayscale/, '30');
    clickMerge();
    await settle();
    const direct = {
      actions: actions(),
      grayscale: toolEntryGrayscale(),
      shown: JSON.parse((live().store.layers[layerIds()[0]!]!.bitmap as unknown as Tagged).shown!),
    };

    // Same document again, but the frame publishes before the click. The first run saved 30 as the next starting value.
    Object.assign(lastSavedSettings.color, defaultSettings.color);
    act(() => openDocument('doc-two', { A: makeLayer('A', 0), B: makeLayer('B', 1) }));
    act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'color' }));
    frames.run();
    move(/Grayscale/, '10');
    move(/Grayscale/, '30');
    frames.run();
    expect(toolEntries()).toHaveLength(0);
    expect(previewIds()).toEqual(['B']);
    clickMerge();
    await settle();

    expect(actions()).toEqual(direct.actions);
    expect(toolEntryGrayscale()).toEqual(direct.grayscale);
    expect(JSON.parse((live().store.layers[layerIds()[0]!]!.bitmap as unknown as Tagged).shown!)).toEqual(direct.shown);
  });

  it('a Merge with no input queued adds no tool entry and publishes nothing', async () => {
    mount();

    clickMerge();
    await settle();

    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, MERGE_ACTION]);
    expect(capture.captures()).toHaveLength(1);
    expect(previewIds()).toEqual([]);
    expect(frames.pending()).toBe(0);
  });

  it('a second click while the merge captures merges nothing more and appends no second entry', async () => {
    mount();
    move(/Grayscale/, '30');

    clickMerge();
    clickMerge();
    await settle();

    expect(capture.captures()).toHaveLength(1);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(toolEntryGrayscale()).toEqual([30]);
  });

  it('slider input while the merge captures is held: no frame, no preview on the merged layer', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();

    move(/Grayscale/, '40');
    expect(frames.pending()).toBe(0);
    await settle();
    frames.run();

    expect(previewIds()).toEqual([]);
    expect(toolEntryGrayscale()).toEqual([30]);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    const merged = live().store.layers[layerIds()[0]!]!;
    expect(merged.operations).toEqual([]);
  });

  it('a refused preview (locked layer) merges nothing and leaves the document as it was; a later click merges', async () => {
    const locked = { ...makeLayer('B', 1), locked: true };
    mount({ A: makeLayer('A', 0), B: locked });
    move(/Grayscale/, '30');

    clickMerge();

    expect(capture.captures()).toHaveLength(0);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
    expect(previewIds()).toEqual([]);
    expect(layerIds()).toEqual(['A', 'B']);
    expect(frames.pending()).toBe(0);
    expect(live().tool.toolArgs).toMatchObject({ toolName: 'color', grayscale: 0 });

    clickMerge();
    await settle();

    expect(capture.captures()).toHaveLength(1);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, MERGE_ACTION]);
    expect(layerIds()).toHaveLength(1);
  });

  it('a refused merge (another gesture is open) keeps the staged adjustment, and the retry merges it exactly once', async () => {
    mount();
    move(/Grayscale/, '30');

    act(() => void claimDocumentGesture('patch-tool', 41));
    clickMerge();
    await settle();

    expect(capture.captures()).toHaveLength(0);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
    expect(previewIds()).toEqual(['B']);
    expect(layerIds()).toEqual(['A', 'B']);

    act(() => releaseDocumentGesture('patch-tool', 41));
    clickMerge();
    await settle();

    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(toolEntryGrayscale()).toEqual([30]);
    expect(JSON.parse(capture.captures()[0]!)).toEqual([
      { id: 'A', raster: PIXELS.A, grayscale: [] },
      { id: 'B', raster: PIXELS.B, grayscale: [30] },
    ]);
  });

  it('after a merge that flushed a queued input, a NEW slider move still gets its own frame and publishes', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();
    await settle();
    expect(frames.pending()).toBe(0);

    move(/Sepia/, '20');
    expect(frames.pending()).toBe(1);
    frames.run();

    expect(live().tool.toolArgs).toMatchObject({ toolName: 'color', grayscale: 30, sepia: 20 });
    expect(previewIds()).toEqual([layerIds()[0]]);
  });

  it('the merge latch is released when the merge settles: a later click merges again', async () => {
    mount();
    clickMerge();
    await settle();
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, MERGE_ACTION]);

    clickMerge();
    await settle();

    expect(capture.captures()).toHaveLength(2);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, MERGE_ACTION, MERGE_ACTION]);
    expect(layerIds()).toHaveLength(1);
  });

  it('undo and redo walk merged -> adjusted layers -> original layers and back', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();
    await settle();
    const mergedId = layerIds()[0]!;
    expect(live().store.historyIndex).toBe(2);

    await act(async () => void (await live().history.undo()));
    expect(live().store.historyIndex).toBe(1);
    expect(layerIds()).toEqual(['A', 'B']);
    expect(shownLayer(live().store.layers.B!).grayscale).toEqual([30]);
    expect(shownLayer(live().store.layers.A!).grayscale).toEqual([]);

    await act(async () => void (await live().history.undo()));
    expect(live().store.historyIndex).toBe(0);
    expect(layerIds()).toEqual(['A', 'B']);
    expect(shownLayer(live().store.layers.B!).grayscale).toEqual([]);

    await act(async () => void (await live().history.redo()));
    await act(async () => void (await live().history.redo()));
    expect(live().store.historyIndex).toBe(2);
    expect(layerIds()).toEqual([mergedId]);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(toolEntryGrayscale()).toEqual([30]);
  });
});

// OPEN DEFECT (PEWORK-595, independent review): flushPendingUpdate publishes the queued payload through the CURRENT render's
// tempUpdateLayer, so an adjustment queued on layer B lands on layer A (or in a replacement document) when the layer switch or the
// replacement happens inside the same animation frame as Merge all. The card requires "never apply to B". These tests state the
// required behaviour and fail at ae0018a1e, so they are `it.fails`; when the flush is made target-aware, flip them to `it`.
describe('OPEN DEFECT: a queued colour adjustment never lands on a layer or document it was not made for', () => {
  it.fails('layer switch inside the frame: the adjustment queued on B is not staged or committed on A', async () => {
    mount();
    move(/Grayscale/, '30');
    expect(frames.pending()).toBe(1);

    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'A' } }));
    clickMerge();
    await settle();

    const onA = live().store.history.filter((entry) => entry.actionName === TOOL_ACTION && entry.layerId === 'A');
    expect(onA).toEqual([]);
    // Whatever it chose to do with the input, the merge saw A untouched.
    const captured: ShownLayer[] = JSON.parse(capture.captures()[0] ?? '[]');
    expect(captured.filter((layer) => layer.id === 'A').flatMap((layer) => layer.grayscale)).toEqual([]);
  });

  it.fails(
    'document replaced inside the frame: the adjustment queued in the old document is not committed in the replacement',
    async () => {
      mount();
      move(/Grayscale/, '30');
      expect(frames.pending()).toBe(1);

      act(() => openDocument('doc-two', { C: makeLayer('C', 0) }));
      clickMerge();
      await settle();

      expect(live().store.documentId).toBe('doc-two');
      expect(toolEntryGrayscale()).toEqual([]);
      const captured: ShownLayer[] = JSON.parse(capture.captures()[0] ?? '[]');
      expect(captured.flatMap((layer) => layer.grayscale)).toEqual([]);
    }
  );
});
