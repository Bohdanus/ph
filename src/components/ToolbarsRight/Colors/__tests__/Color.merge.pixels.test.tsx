// PEWORK-595: slider -> Merge all, judged by document pixels and history. REAL: StoreProvider, CurrentToolProvider, useLayers
// (mergeAllLayers), useHistory, the layer renderer and the Color bar. Controlled: requestAnimationFrame and a createImageBitmap
// of the document canvas that waits for the test.
//
// jsdom has no canvas filter pipeline, so `emulateColorFilters` applies the W3C Filter Effects matrices to the `ctx.filter`
// string production assigns. The pixels therefore prove which filter reached which layer and what the merge captured; they
// do not prove a browser's own colour arithmetic. Sibling `Color.merge.real-provider.test.tsx` covers the same flows with the
// renderer replaced by a recorder.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../../contexts/useLayer.ts';
import { useHistory } from '../../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../../../contexts/layer-types.ts';
import {
  claimDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../../hooks/document-gesture.ts';
import { overrideCanvasFilterSupport } from '../../../../util/canvas-filter.ts';
import { MERGE_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../../tools/settings.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../../__tests__/fixtures/pixelCanvas.ts';
import Color from '../Color.tsx';

type Matrix = readonly number[];
/** https://www.w3.org/TR/filter-effects-1/ colour matrices, row-major 3x3. */
const FILTERS: Record<string, (amount: number) => Matrix> = {
  grayscale: (amount) => {
    const s = 1 - Math.min(amount, 1);
    return [
      ...[0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s],
      ...[0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s],
      ...[0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s],
    ];
  },
  sepia: (amount) => {
    const s = 1 - Math.min(amount, 1);
    return [
      ...[0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s],
      ...[0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s],
      ...[0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s],
    ];
  },
  saturate: (s) => [
    ...[0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
    ...[0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
    ...[0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
  ],
};

function filtered(filter: string, source: Uint8ClampedArray): Uint8ClampedArray {
  const steps = filter.split(' ').map((part) => {
    const match = /^(\w+)\(([\d.]+)(%?)\)$/.exec(part);
    const matrix = match && FILTERS[match[1]!];
    // An unmodelled filter must not pass for an unfiltered draw.
    if (!matrix) throw new Error(`Unmodelled canvas filter: ${part}`);
    return matrix(Number(match[2]) / (match[3] ? 100 : 1));
  });
  const out = new Uint8ClampedArray(source);
  for (let i = 0; i < out.length; i += 4) {
    let rgb = [source[i]!, source[i + 1]!, source[i + 2]!];
    for (const m of steps) {
      rgb = [0, 3, 6].map((row) =>
        Math.min(255, Math.max(0, m[row]! * rgb[0]! + m[row + 1]! * rgb[1]! + m[row + 2]! * rgb[2]!))
      );
    }
    out.set(rgb, i);
  }
  return out;
}

function emulateColorFilters() {
  const draw = PixelContext.prototype.drawImage;
  vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (
    this: PixelContext,
    source: unknown,
    ...args: number[]
  ) {
    const read = this.filter === 'none' ? null : readPixelSource(source);
    const input = read ? { width: read.width, height: read.height, pixels: filtered(this.filter, read.data) } : source;
    draw.call(this, input, ...args);
  });
}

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
  // Main's repaint effect, so the stage shows what a user would see.
  const { drawAllLayers } = layers;
  useEffect(() => {
    drawAllLayers();
  }, [drawAllLayers, store.layers, store.documentFrame, store.hasImage]);
  return null;
}

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);

type Rgb = readonly [number, number, number];
/** One distinct opaque colour per layer. A covers the left half of the document, B and C the right half. */
const A: Rgb = [10, 200, 90];
const B: Rgb = [200, 100, 40];
const C: Rgb = [60, 30, 220];
/** B through grayscale(30%), worked from the matrix by hand. */
const B_GRAY_30: Rgb = [175, 105, 63];
/** B through grayscale(30%) then sepia(50%), worked by hand. */
const B_GRAY_30_SEPIA_50: Rgb = [168, 124, 88];

/** The 4x2 document: two rows of `left left right right`. */
const image = (left: Rgb, right: Rgb) =>
  [0, 1].flatMap(() => [left, left, right, right].flatMap((rgb) => [...rgb, 255]));

const bitmap = (width: number, height: number, data: ArrayLike<number>) => {
  const pixels = new Uint8ClampedArray(data);
  return { width, height, pixels, close: () => pixels.fill(0) } as unknown as ImageBitmap;
};

function raster(id: string, order: number, x: number, rgb: Rgb): Layer {
  const pos = { x, y: 0, width: 2, height: 2 };
  const source = bitmap(
    2,
    2,
    [0, 1, 2, 3].flatMap(() => [...rgb, 255])
  );
  return {
    id,
    name: id,
    order,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source, name: id, isBedrock: false, pos },
  };
}

/** B is the active layer: the last one in the record. */
const twoLayers = (): LayersRecord => ({ A: raster('A', 0, 0, A), B: raster('B', 1, 2, B) });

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

let queued: Map<number, FrameRequestCallback>;
const runFrames = () =>
  act(() => {
    const due = [...queued.values()];
    queued.clear();
    due.forEach((callback) => callback(0));
  });

let waiting: Array<() => void>;
let captures: ImageBitmap[];
const settle = () => act(async () => void waiting.splice(0).forEach((resolve) => resolve()));

function mount(layers: LayersRecord = twoLayers()) {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <Probe />
        <Color />
      </CurrentToolProvider>
    </StoreProvider>
  );
  const stage = document.createElement('canvas');
  act(() => {
    live().store.canvasRef.current = stage;
    live().store.toolOverlayRef.current = document.createElement('canvas');
    openDocument('doc-one', layers);
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'color' }));
  runFrames();
}

/** A committed value is saved as the next starting value, which would make a later identical move fire no change event. */
function resetSavedSettings() {
  localStorage.clear();
  Object.assign(lastSavedSettings.color, defaultSettings.color);
}

const move = (name: RegExp, value: string) =>
  act(() => void fireEvent.change(screen.getByRole('slider', { name }), { target: { value } }));
const clickMerge = () => act(() => void fireEvent.click(screen.getByRole('button', { name: 'Merge all' })));
const state = () => live().store;
const stagePixels = () => Array.from(readPixelSource(state().canvasRef.current)!.data);
const actions = () => state().history.map((entry) => entry.actionName);
const layerIds = () => Object.keys(state().layers).sort();
const previewIds = () => Object.keys(state().previewLayers.current);
const pixelsOf = (source: unknown) => Array.from(readPixelSource(source)!.data);
const mergedLayer = () => {
  expect(layerIds()).toHaveLength(1);
  return state().layers[layerIds()[0]!]!;
};
const undo = () => act(async () => void (await live().history.undo()));
const redo = () => act(async () => void (await live().history.redo()));

/** Layer stack, committed history and pixels, with the merge's random layer id named. */
function outcome() {
  const merged = mergedLayer();
  const named = (id: string | undefined) => (id === merged.id ? 'merged' : id);
  return {
    stage: stagePixels(),
    stack: { name: merged.name, order: merged.order, pos: merged.pos, operations: merged.operations },
    raster: pixelsOf(merged.bitmap),
    active: named(state().activeLayerId ?? undefined),
    cursor: state().historyIndex,
    previews: previewIds(),
    history: state().history.map((entry) => ({
      action: entry.actionName,
      layer: named(entry.layerId),
      args: entry.actionName === TOOL_ACTION ? entry.args : undefined,
    })),
  };
}

const toolEntries = () =>
  state()
    .history.filter((entry) => entry.actionName === TOOL_ACTION)
    .map((entry) => ({ layer: entry.layerId, ...(entry.args as object) }));

/** Everything a refusal or a stale value must leave alone. */
const documentFacts = () => ({
  documentId: state().documentId,
  layerIds: layerIds(),
  operations: layerIds().map((id) => state().layers[id]!.operations),
  active: state().activeLayerId,
  actions: actions(),
  cursor: state().historyIndex,
  previews: previewIds(),
  stage: stagePixels(),
});

beforeEach(() => {
  resetSavedSettings();
  overrideCanvasFilterSupport(true);
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  emulateColorFilters();

  queued = new Map();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));

  waiting = [];
  captures = [];
  vi.stubGlobal('createImageBitmap', (source: unknown) => {
    // Copied at the call, as a browser snapshots the canvas.
    const copy = readPixelSource(source);
    if (!copy) return Promise.reject(new Error('source without pixels'));
    const result = bitmap(copy.width, copy.height, copy.data);
    if (source !== live().store.canvasRef.current) return Promise.resolve(result);
    captures.push(result);
    return new Promise<ImageBitmap>((resolve) => {
      waiting.push(() => resolve(result));
    });
  });
});

afterEach(() => {
  resetDocumentGestures();
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Color slider then Merge all, by pixels (PEWORK-595)', () => {
  it('merging before the frame runs ends like the control that flushes the frame first; a late frame is inert', async () => {
    mount();
    expect(stagePixels()).toEqual(image(A, B));
    move(/Grayscale/, '30');
    runFrames();
    expect(stagePixels()).toEqual(image(A, B_GRAY_30));
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
    clickMerge();
    await settle();
    const control = outcome();
    expect(control.stage).toEqual(image(A, B_GRAY_30));
    expect(control.history.map((entry) => entry.action)).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);

    cleanup();
    resetSavedSettings();
    captures = [];
    mount();
    move(/Grayscale/, '30');
    expect(stagePixels()).toEqual(image(A, B));
    // Kept aside to stand for a frame the browser had already dequeued when it was cancelled.
    const [lateFrame] = [...queued.values()];
    clickMerge();
    expect(queued.size).toBe(0);
    expect(captures).toHaveLength(1);
    await settle();
    expect(outcome()).toEqual(control);

    act(() => lateFrame!(0));
    runFrames();
    expect(outcome()).toEqual(control);
  });

  it('several values queued in one frame: only the latest of each slider reaches the merge', async () => {
    mount();
    move(/Grayscale/, '90');
    move(/Sepia/, '50');
    move(/Grayscale/, '10');
    move(/Grayscale/, '30');
    expect(queued.size).toBe(1);

    clickMerge();
    await settle();
    runFrames();

    expect(pixelsOf(mergedLayer().bitmap)).toEqual(image(A, B_GRAY_30_SEPIA_50));
    expect(stagePixels()).toEqual(image(A, B_GRAY_30_SEPIA_50));
    expect(toolEntries()).toEqual([{ layer: 'B', toolName: 'color', grayscale: 30, sepia: 50, saturation: 0 }]);
  });

  it('a second click while the capture is pending merges once', async () => {
    mount();
    move(/Grayscale/, '30');

    clickMerge();
    clickMerge();
    expect(captures).toHaveLength(1);
    await settle();
    await settle();

    expect(captures).toHaveLength(1);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(pixelsOf(mergedLayer().bitmap)).toEqual(image(A, B_GRAY_30));
  });

  it('Merge all with no slider input merges the original pixels and records no adjustment', async () => {
    mount();

    clickMerge();
    await settle();

    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, MERGE_ACTION]);
    expect(pixelsOf(mergedLayer().bitmap)).toEqual(image(A, B));
    expect(stagePixels()).toEqual(image(A, B));
    expect(previewIds()).toEqual([]);
  });

  it('undo and redo after the merge restore the adjusted, original and merged pixels', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();
    await settle();
    const mergedId = mergedLayer().id;

    await undo();
    await waitFor(() => expect(stagePixels()).toEqual(image(A, B_GRAY_30)));
    expect(layerIds()).toEqual(['A', 'B']);
    expect(state().historyIndex).toBe(1);

    await undo();
    await waitFor(() => expect(stagePixels()).toEqual(image(A, B)));
    expect(layerIds()).toEqual(['A', 'B']);
    expect(state().historyIndex).toBe(0);

    await redo();
    await waitFor(() => expect(stagePixels()).toEqual(image(A, B_GRAY_30)));
    await redo();
    await waitFor(() => expect(layerIds()).toEqual([mergedId]));
    await waitFor(() => expect(stagePixels()).toEqual(image(A, B_GRAY_30)));
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(state().historyIndex).toBe(2);
  });
});

describe('a value or a capture that outlives its target (PEWORK-595)', () => {
  it('document replaced while a value is queued: the frame leaves the replacement alone', () => {
    mount();
    move(/Grayscale/, '30');
    act(() => openDocument('doc-two', { C: raster('C', 0, 2, C) }));
    const replaced = documentFacts();

    runFrames();

    expect(documentFacts()).toEqual(replaced);
  });

  it('active layer switched while a value is queued: the frame does not put it on the new layer', () => {
    mount();
    move(/Grayscale/, '30');
    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'A' } }));

    runFrames();

    expect(stagePixels().slice(0, 4)).toEqual([...A, 255]);
    expect(previewIds()).not.toContain('A');
    expect(state().layers.A!.operations).toEqual([]);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
  });

  it('document replaced while the capture is pending: no merge lands on the replacement', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();
    expect(captures).toHaveLength(1);
    act(() => openDocument('doc-two', { C: raster('C', 0, 2, C) }));
    const replaced = documentFacts();

    await settle();
    runFrames();

    expect(documentFacts()).toEqual(replaced);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
    expect(stagePixels().slice(8, 12)).toEqual([...C, 255]);
    // The unpublished capture was released: a closed pixel bitmap reads as zeros.
    expect(pixelsOf(captures[0]).every((byte) => byte === 0)).toBe(true);
  });

  it('active layer switched while the capture is pending: the value stays on the layer it was made for', async () => {
    mount();
    move(/Grayscale/, '30');
    clickMerge();
    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'A' } }));

    await settle();
    runFrames();

    expect(pixelsOf(mergedLayer().bitmap)).toEqual(image(A, B_GRAY_30));
    expect(toolEntries()).toEqual([expect.objectContaining({ layer: 'B', grayscale: 30 })]);
  });

  it('switch then Merge all inside the frame: the queued value does not reach the new layer', async () => {
    mount();
    move(/Grayscale/, '30');
    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'A' } }));

    clickMerge();
    await settle();

    expect(toolEntries().filter((entry) => entry.layer === 'A')).toEqual([]);
    expect(stagePixels().slice(0, 4)).toEqual([...A, 255]);
  });

  it('replace then Merge all inside the frame: the old value does not reach the new document', async () => {
    mount();
    move(/Grayscale/, '30');
    act(() => openDocument('doc-two', { C: raster('C', 0, 2, C) }));

    clickMerge();
    await settle();

    expect(toolEntries()).toEqual([]);
    expect(stagePixels().slice(8, 12)).toEqual([...C, 255]);
  });
});

describe('refusals change nothing (PEWORK-595)', () => {
  it.each([
    { name: 'a locked active layer', locked: true, filters: true },
    { name: 'an engine without canvas filters', locked: false, filters: false },
  ])('refused preview on $name: no merge, no history, same pixels', async ({ locked, filters }) => {
    // The renderer refuses the filter too, loudly; the refusal itself is what is under test.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const layers = twoLayers();
    mount({ ...layers, B: { ...layers.B!, locked } });
    overrideCanvasFilterSupport(filters);
    move(/Grayscale/, '30');
    const before = documentFacts();

    clickMerge();
    await settle();
    runFrames();

    expect(captures).toHaveLength(0);
    expect(documentFacts()).toEqual(before);
    expect(before.stage).toEqual(image(A, B));
    expect(live().tool.toolArgs).toMatchObject({ toolName: 'color', grayscale: 0 });
  });

  it('refused merge (another gesture is open) without slider input changes nothing', async () => {
    mount();
    const before = documentFacts();
    act(() => void claimDocumentGesture('patch-tool', 41));

    clickMerge();
    await settle();

    expect(captures).toHaveLength(0);
    expect(documentFacts()).toEqual(before);
  });

  it('refused merge after slider input keeps only the uncommitted preview, and the retry merges it once', async () => {
    mount();
    move(/Grayscale/, '30');
    act(() => void claimDocumentGesture('patch-tool', 41));

    clickMerge();
    await settle();

    expect(captures).toHaveLength(0);
    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION]);
    expect(layerIds()).toEqual(['A', 'B']);
    expect(state().layers.B!.operations).toEqual([]);
    expect(previewIds()).toEqual(['B']);
    expect(stagePixels()).toEqual(image(A, B_GRAY_30));

    act(() => releaseDocumentGesture('patch-tool', 41));
    clickMerge();
    await settle();

    expect(actions()).toEqual([OPEN_DOCUMENT_ACTION, TOOL_ACTION, MERGE_ACTION]);
    expect(pixelsOf(mergedLayer().bitmap)).toEqual(image(A, B_GRAY_30));
  });
});
