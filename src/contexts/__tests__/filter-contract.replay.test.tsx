import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as layerRenderer from '../layer-renderer.ts';
import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { HistoryReplayEntryError, replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import { filter, type FilterToolArgs } from '../../tools/filter.ts';
import { FilterContractError, replaceByCoverage, type FilterStackV2 } from '../../filters/filter-contract.ts';
import { reduceColorFringingInt } from '../../filters/defringe-int.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { blobRimScene } from '../../util/__tests__/defringe-quality-fixtures.ts';
import { FilterGpuUnavailableError, resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { createMockCanvasContext } from '../../__tests__/fixtures/canvas.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';

/**
 * PEWORK-241 (FLT-03): stored filter stacks on the paths that reproduce them. The processor is the
 * one preview (`tempUpdateLayer`) and Apply (the commit) run, and replay runs it again for Undo and
 * Redo; so one exact fixture is matched through all of them here. The strict reader is then tested
 * through a real document load: a `StoreProvider` given a timeline with a valid prefix and one
 * entry whose algo this build does not know.
 */

/** The selection's coverage, one byte per pixel, as `createSelectionAlphaMask` would build it. */
const selectionMask = vi.hoisted(() => ({ value: null as Uint8Array | null }));
/**
 * jsdom has no GPU, and filters with a GPU form run on the GPU only (PEWORK-1027): the runner here is
 * the oracle stand-in, or none at all where a test takes the GPU away.
 */
const gpu = vi.hoisted(() => ({ available: true }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  const { oracleWebGL2Runner } = await import('../../__tests__/fixtures/oracle-webgl2-runner.ts');
  return { ...actual, getWebGL2FilterRunner: () => (gpu.available ? oracleWebGL2Runner(actual) : null) };
});
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionAlphaMask: () => selectionMask.value,
}));

/**
 * A canvas that keeps its pixels: drawing a canvas copies its pixels, drawing anything else (the
 * layer's bitmap) loads `seed`. WebGL2 is refused, as on a device without it, so the CPU runs.
 */
class PixelCanvas {
  static seed = new Uint8ClampedArray();
  readonly width: number;
  readonly height: number;
  buffer: Uint8ClampedArray;
  readonly ctx: Record<string, unknown>;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = new Uint8ClampedArray(width * height * 4);
    this.ctx = {
      ...createMockCanvasContext({ width, height }),
      drawImage: (source: unknown) => {
        this.buffer = source instanceof PixelCanvas ? source.buffer.slice() : PixelCanvas.seed.slice();
      },
      getImageData: () => ({ data: this.buffer.slice(), width: this.width, height: this.height }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.buffer.set(image.data),
    };
  }

  getContext(kind: string) {
    return kind === '2d' ? this.ctx : null;
  }

  transferToImageBitmap() {
    return { width: this.width, height: this.height, close: vi.fn() };
  }
}

const SIZE = { width: 3, height: 1 };
/** A transparent green pixel, an opaque one, and another transparent green. */
const ORIGINAL = [0, 255, 0, 0, 10, 100, 200, 255, 0, 255, 0, 0];
/** Version 1 Invert, whole layer: colour inverted, alpha kept, hidden colour included. */
const INVERTED = [255, 0, 255, 0, 245, 155, 55, 255, 255, 0, 255, 0];
/** Version 2 Invert at coverage 0, 128, 255, checked by hand in `filter-contract.test.ts`. */
const INVERTED_V2_SELECTED = [0, 255, 0, 0, 128, 128, 127, 255, 255, 0, 255, 0];

const bitmap = { width: SIZE.width, height: SIZE.height, close: vi.fn() } as unknown as BitmapSource;
const someSelection = { points: [], featherRadius: 0, antiAlias: false } as unknown as FilterToolArgs['selection'];

const invertV1: FilterToolArgs = {
  toolName: 'filter',
  stack: { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] },
};
const invertV2: FilterStackV2 = {
  version: 2,
  edge: 'clamp',
  filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
};
const unknownAlgo: FilterToolArgs = {
  toolName: 'filter',
  stack: {
    version: 2,
    edge: 'clamp',
    filters: [{ id: 'b', type: 'blur.box', algo: 9, enabled: true, params: { radius: 1 } }],
  },
};

function imageLayer(): Layer {
  return {
    id: 'layer-1',
    name: 'Layer 1',
    isBedrock: true,
    bitmap,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: { x: 0, y: 0, ...SIZE },
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, size: { ...SIZE }, isBedrock: true },
  };
}

const baseline = (): HistoryItem =>
  ({
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: 'layer-1',
    documentSource: { layers: { 'layer-1': imageLayer() }, size: { ...SIZE }, frame: { x: 0, y: 0, ...SIZE } },
  }) as HistoryItem;

const toolEntry = (id: string, args: FilterToolArgs): HistoryItem =>
  ({ id, actionName: TOOL_ACTION, layerId: 'layer-1', args: args as unknown as ToolArgs }) as HistoryItem;

const pixelsOf = (layer: Layer | undefined) => [...((layer?.tmpCanvas as unknown as PixelCanvas | null)?.buffer ?? [])];

/** What `useHistory` gives `replayHistory`: the processor, run on the layer's raster. */
const replayDependencies: HistoryReplayDependencies = {
  createLayer: () => {
    throw new Error('not used');
  },
  applyRasterTool: (layer, args) => {
    const [canvas] = filter({ bitmap: (layer.tmpCanvas ?? layer.bitmap)!, size: SIZE })(args);
    return { ...layer, tmpCanvas: canvas as Layer['tmpCanvas'] };
  },
};

beforeEach(() => {
  PixelCanvas.seed = new Uint8ClampedArray(ORIGINAL);
  selectionMask.value = null;
  gpu.available = true;
  resetWebGL2FilterRunnerForTests();
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetWebGL2FilterRunnerForTests();
});

describe('one exact fixture through preview, Apply, Undo and Redo', () => {
  it.each([
    ['version 1 Invert, whole layer', invertV1, null, INVERTED],
    [
      'version 2 Invert through a selection',
      { toolName: 'filter', stack: invertV2, selection: someSelection },
      [0, 128, 255],
      INVERTED_V2_SELECTED,
    ],
  ] as const)('%s', (_label, args, mask, expected) => {
    selectionMask.value = mask ? new Uint8Array(mask) : null;
    // Preview and Apply: the processor on the active layer's raster.
    const [preview] = filter({ bitmap, size: SIZE })(args as FilterToolArgs);
    expect([...(preview as unknown as PixelCanvas).buffer]).toEqual(expected);

    const history = [baseline(), toolEntry('apply', args as FilterToolArgs)];
    // Undo: back to the document as opened.
    const undone = replayHistory(history, 0, SIZE, replayDependencies);
    expect(undone.layers['layer-1']?.tmpCanvas).toBeNull();
    expect(undone.layers['layer-1']?.bitmap).toBe(bitmap);
    // Redo: the stored args, run again, give the same bytes.
    const redone = replayHistory(history, 1, SIZE, replayDependencies);
    expect(pixelsOf(redone.layers['layer-1'])).toEqual(expected);
  });
});

describe('replay without a usable GPU (PEWORK-1027)', () => {
  it('fails the navigation closed with the typed needs-GPU error, naming the entry, and keeps the prefix', () => {
    const history = [
      baseline(),
      toolEntry('invert-v1', invertV1),
      toolEntry('invert-v2', { toolName: 'filter', stack: invertV2 }),
    ];
    expect(pixelsOf(replayHistory(history, 1, SIZE, replayDependencies).layers['layer-1'])).toEqual(INVERTED);

    gpu.available = false;
    for (const target of [1, 2]) {
      let thrown: unknown;
      try {
        replayHistory(history, target, SIZE, replayDependencies);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `target ${target}`).toBeInstanceOf(HistoryReplayEntryError);
      expect(thrown).toMatchObject({ historyId: 'invert-v1', actionName: TOOL_ACTION });
      expect((thrown as Error).cause).toBeInstanceOf(FilterGpuUnavailableError);
      expect(((thrown as Error).cause as FilterGpuUnavailableError).reason).toBe('no-webgl2');
    }
    // The baseline needs no GPU and still replays.
    expect(replayHistory(history, 0, SIZE, replayDependencies).layers['layer-1']?.tmpCanvas).toBeNull();
  });
});

describe('Reduce Color Fringing (PEWORK-1039): Apply, Undo, Redo, and replay with no GPU', () => {
  const FRINGE_SIZE = { width: 14, height: 12 };
  const scene = blobRimScene(FRINGE_SIZE.width, FRINGE_SIZE.height, 21);
  const params = { purpleAmount: 100, greenAmount: 90, fringeWidth: 1, reach: 3 };
  const args = (withSelection: boolean): FilterToolArgs => ({
    toolName: 'filter',
    stack: {
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'other.fringe-reduction', type: 'other.fringe-reduction', algo: 1, enabled: true, params }],
    },
    ...(withSelection ? { selection: someSelection } : {}),
  });
  const fringeLayer = (): Layer => ({
    ...imageLayer(),
    pos: { x: 0, y: 0, ...FRINGE_SIZE },
    source: { kind: 'blank', color: '#ffffff', opacity: 1, size: { ...FRINGE_SIZE }, isBedrock: true },
  });
  const fringeBaseline = (): HistoryItem =>
    ({
      id: 'baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: 'layer-1',
      documentSource: {
        layers: { 'layer-1': fringeLayer() },
        size: { ...FRINGE_SIZE },
        frame: { x: 0, y: 0, ...FRINGE_SIZE },
      },
    }) as HistoryItem;
  const deps: HistoryReplayDependencies = {
    ...replayDependencies,
    applyRasterTool: (layer, toolArgs) => {
      const [canvas] = filter({ bitmap: (layer.tmpCanvas ?? layer.bitmap)!, size: FRINGE_SIZE })(toolArgs);
      return { ...layer, tmpCanvas: canvas as Layer['tmpCanvas'] };
    },
  };
  const mask = () =>
    new Uint8Array(FRINGE_SIZE.width * FRINGE_SIZE.height).map((_, p) => [0, 255, 128, 37, 255][p % 5]!);

  beforeEach(() => {
    PixelCanvas.seed = scene.data.slice();
  });

  it.each([
    ['the whole layer', false],
    ['through a selection, by coverage', true],
  ])('%s: Apply and Redo give the oracle’s bytes, Undo the original', (_label, withSelection) => {
    selectionMask.value = withSelection ? mask() : null;
    const filtered = reduceColorFringingInt(scene, params);
    const expected = [...(withSelection ? replaceByCoverage(scene.data, filtered, mask()) : filtered)];
    expect(expected).not.toEqual([...scene.data]);

    const [applied] = filter({ bitmap, size: FRINGE_SIZE })(args(withSelection));
    expect([...(applied as unknown as PixelCanvas).buffer]).toEqual(expected);

    const history = [fringeBaseline(), toolEntry('fringe', args(withSelection))];
    expect(replayHistory(history, 0, FRINGE_SIZE, deps).layers['layer-1']?.tmpCanvas).toBeNull();
    expect(pixelsOf(replayHistory(history, 1, FRINGE_SIZE, deps).layers['layer-1'])).toEqual(expected);
  });

  it('with no GPU the replay fails closed, typed no-webgl2, naming the entry, and the oracle never runs', () => {
    const oracle = vi.spyOn(getFilterDefinition('other.fringe-reduction').algorithms[1]!, 'cpu');
    const history = [fringeBaseline(), toolEntry('fringe', args(false))];
    gpu.available = false;
    let thrown: unknown;
    try {
      replayHistory(history, 1, FRINGE_SIZE, deps);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HistoryReplayEntryError);
    expect(thrown).toMatchObject({ historyId: 'fringe', actionName: TOOL_ACTION });
    expect((thrown as Error).cause).toBeInstanceOf(FilterGpuUnavailableError);
    expect(((thrown as Error).cause as FilterGpuUnavailableError).reason).toBe('no-webgl2');
    expect(oracle).not.toHaveBeenCalled();
    // The baseline needs no GPU and still replays; with the GPU back the step replays to the oracle's bytes.
    expect(replayHistory(history, 0, FRINGE_SIZE, deps).layers['layer-1']?.tmpCanvas).toBeNull();
    gpu.available = true;
    expect(pixelsOf(replayHistory(history, 1, FRINGE_SIZE, deps).layers['layer-1'])).toEqual([
      ...reduceColorFringingInt(scene, params),
    ]);
  });
});

describe('strict replay', () => {
  it('names the entry that failed, even when the target lies past it, and keeps the valid prefix', () => {
    const history = [
      baseline(),
      toolEntry('invert-v1', invertV1),
      toolEntry('blur-unknown-algo', unknownAlgo),
      { id: 'rename', actionName: RENAME_LAYER_ACTION, layerId: 'layer-1', args: { name: 'Renamed' } } as HistoryItem,
    ];

    expect(pixelsOf(replayHistory(history, 1, SIZE, replayDependencies).layers['layer-1'])).toEqual(INVERTED);

    let thrown: unknown;
    try {
      replayHistory(history, 3, SIZE, replayDependencies);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HistoryReplayEntryError);
    expect(thrown).toMatchObject({
      historyId: 'blur-unknown-algo',
      actionName: TOOL_ACTION,
      message: 'Filter entry 0 ("b"): "blur.box" has no algo 9 (known: 1).',
    });
    expect((thrown as Error).cause).toBeInstanceOf(FilterContractError);
  });
});

type ProbeValue = {
  store: StoreData;
  dispatch: StoreDispatch;
  reset: (index: number) => Promise<void>;
  getCurrentState: () => StoreData;
};

function createProbe(probe: { current: ProbeValue | null }) {
  return function Probe() {
    const [store, dispatch] = useStore();
    const { resetHistoryTo } = useHistory();
    useLayoutEffect(() => {
      probe.current = { store, dispatch, reset: resetHistoryTo, getCurrentState: store.getCurrentState };
    });
    return null;
  };
}

describe('a loaded document with a valid prefix and one unknown version 2 algo', () => {
  it('reports the failing entry, refuses to replay it without changing the document, and replays the prefix', async () => {
    vi.spyOn(layerRenderer, 'drawLayersToCanvas').mockReturnValue(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const probe = { current: null as ProbeValue | null };
    const Probe = createProbe(probe);
    render(
      <StoreProvider>
        <Probe />
      </StoreProvider>
    );

    const history = [
      baseline(),
      toolEntry('invert-v1', invertV1),
      toolEntry('blur-unknown-algo', unknownAlgo),
      { id: 'rename', actionName: RENAME_LAYER_ACTION, layerId: 'layer-1', args: { name: 'Renamed' } } as HistoryItem,
    ];
    act(() => {
      probe.current!.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'filter-contract-load',
          history,
          historyIndex: 1,
          updates: {
            layers: { 'layer-1': imageLayer() },
            activeLayerId: 'layer-1',
            totalSize: { ...SIZE },
            documentFrame: { x: 0, y: 0, ...SIZE },
            hasImage: true,
            hasUnsavedChanges: true,
          },
        },
      });
    });

    // The load converts the whole timeline, and the strict reader's refusal names its own entry.
    const loaded = probe.current!.getCurrentState();
    // `partial` withholds the durable document: no partial timeline is published as the document.
    expect(loaded.durableStatus).toBe('partial');
    expect(loaded.durableDocument).toBeNull();
    expect(loaded.durableDiagnostics).toContainEqual(
      expect.objectContaining({
        historyId: 'blur-unknown-algo',
        code: 'unsupported-history-feature',
        message: 'Filter entry 0 ("b"): "blur.box" has no algo 9 (known: 1).',
      })
    );

    // Redo past the unknown entry: refused, and nothing of the document moves. The diagnostic names
    // the entry that failed, not the navigation's target. The autosave key
    // (`hasImage|hasUnsavedChanges|documentId|branchRevision|historyIndex|…`) is unchanged with it,
    // so the stored recovery record is not rewritten either.
    await act(async () => {
      await probe.current!.reset(3);
    });
    const refused = probe.current!.getCurrentState();
    expect(refused.historyIndex).toBe(1);
    expect(refused.history).toBe(loaded.history);
    expect(refused.layers).toBe(loaded.layers);
    for (const key of ['documentId', 'documentRevision', 'branchRevision', 'hasImage', 'hasUnsavedChanges'] as const) {
      expect(refused[key], key).toBe(loaded[key]);
    }
    expect(refused.durableDiagnostics).toEqual([
      expect.objectContaining({
        historyId: 'blur-unknown-algo',
        actionName: TOOL_ACTION,
        severity: 'error',
        message: 'Filter entry 0 ("b"): "blur.box" has no algo 9 (known: 1).',
      }),
    ]);
    expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(HistoryReplayEntryError));

    // The valid prefix still navigates, and version 1 Invert replays to its bytes.
    await act(async () => {
      await probe.current!.reset(0);
    });
    expect(probe.current!.getCurrentState().historyIndex).toBe(0);
    await act(async () => {
      await probe.current!.reset(1);
    });
    const redone = probe.current!.getCurrentState();
    expect(redone.historyIndex).toBe(1);
    expect(pixelsOf(redone.layers['layer-1'])).toEqual(INVERTED);
  });
});

describe('history navigation without a usable GPU (PEWORK-1027)', () => {
  it('refuses the redo with the typed error and moves nothing; the redo runs once the GPU is back', async () => {
    vi.spyOn(layerRenderer, 'drawLayersToCanvas').mockReturnValue(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const probe = { current: null as ProbeValue | null };
    const Probe = createProbe(probe);
    render(
      <StoreProvider>
        <Probe />
      </StoreProvider>
    );
    act(() => {
      probe.current!.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'filter-gpu-only',
          history: [baseline(), toolEntry('invert-v1', invertV1)],
          historyIndex: 0,
          updates: {
            layers: { 'layer-1': imageLayer() },
            activeLayerId: 'layer-1',
            totalSize: { ...SIZE },
            documentFrame: { x: 0, y: 0, ...SIZE },
            hasImage: true,
            hasUnsavedChanges: true,
          },
        },
      });
    });
    const loaded = probe.current!.getCurrentState();

    gpu.available = false;
    await act(async () => {
      await probe.current!.reset(1);
    });
    const refused = probe.current!.getCurrentState();
    expect(refused.historyIndex).toBe(0);
    expect(refused.history).toBe(loaded.history);
    expect(refused.layers).toBe(loaded.layers);
    const reported = consoleError.mock.calls.find(([message]) => message === 'History replay is unavailable')?.[1];
    expect(reported).toBeInstanceOf(HistoryReplayEntryError);
    expect((reported as Error).cause).toBeInstanceOf(FilterGpuUnavailableError);

    gpu.available = true;
    await act(async () => {
      await probe.current!.reset(1);
    });
    const redone = probe.current!.getCurrentState();
    expect(redone.historyIndex).toBe(1);
    expect(pixelsOf(redone.layers['layer-1'])).toEqual(INVERTED);
    // The transient GPU failure marked the durable history unavailable; a successful navigation
    // after it returns it to current, with no diagnostics left over.
    expect(loaded.durableStatus).toBe('current');
    expect(refused.durableStatus).toBe('unavailable');
    expect(redone.durableStatus).toBe('current');
    expect(redone.durableDiagnostics).toEqual([]);
  });
});
