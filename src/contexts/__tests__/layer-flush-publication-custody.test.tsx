import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import type { Layer, LayerPreviewRecord, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { HistoryItem } from '../history-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
const planner = vi.hoisted(() => ({
  override: null as null | ((real: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown),
  calls: 0,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return {
    ...actual,
    planHistoryAppend: (...args: Parameters<typeof actual.planHistoryAppend>) => {
      planner.calls += 1;
      const real = actual.planHistoryAppend as (...a: unknown[]) => unknown;
      return planner.override
        ? (planner.override(real, ...args) as ReturnType<typeof actual.planHistoryAppend>)
        : actual.planHistoryAppend(...args);
    },
  };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function makeLayer(id: string, order: number, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 40, height: 20, tag: `live-${id}` } as unknown as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

type Harness = ReturnType<typeof renderHook<ReturnType<typeof useHarness>, unknown>>['result'];

function setup(layers: LayersRecord, activeLayerId: string | null) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return { result };
}

/**
 * Same harness, but the document is OPENED through `REPLACE_DOCUMENT` with a one-row baseline whose layers are blank-source
 * backed, so the store holds a CURRENT durable document and the dispatcher takes its planned fast path (the one that opens
 * an asset transaction and reconciles). `setup` above never reaches that path: its durable status stays `unavailable`.
 * Row 0 is the baseline; every expectation about rows below is relative to it. The active layer travels INSIDE the
 * replacement: a later `BATCH_UPDATES` marks a current durable document stale (StoreContext reducer), which would silently
 * move every case below back onto the fallback path.
 */
function setupDurable(ids: string[], activeLayerId: string) {
  const layers: LayersRecord = {};
  ids.forEach((id, order) => {
    layers[id] = makeLayer(id, order, {
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock: false,
        pos: { x: 0, y: 0, width: 40, height: 20 },
      },
    } as Partial<Layer>);
  });
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const baseline: HistoryItem = {
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: ids[0],
    documentSource: { layers, size: { ...size }, frame },
  };
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-318',
        history: [baseline],
        historyIndex: 0,
        updates: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame },
      },
    });
  });
  return { result };
}

const brush = (lineWidth: number) => ({ toolName: 'brush', lineWidth }) as ToolArgs;

/** One distinct OffscreenCanvas per processor call, so each layer's published pixels are identifiable by identity. */
const produced: OffscreenCanvas[] = [];

/** Plain-value view of everything a flush may or may not have moved. */
function snapshot(result: Harness) {
  const store = result.current.store;
  return {
    documentId: store.documentId,
    documentRevision: store.documentRevision,
    mounted: store.isStoreMounted(),
    activeLayerId: store.activeLayerId,
    rows: store.history.map((entry) => [entry.actionName, entry.layerId]),
    rowIds: store.history.map((entry) => entry.id),
    historyIndex: store.historyIndex,
    branchRevision: store.branchRevision ?? 0,
    layerIds: Object.keys(store.layers).sort(),
    previewIds: Object.keys(store.previewLayers.current).sort(),
    dirty: Object.values(store.layers)
      .filter((layer) => layer.tmpCanvas)
      .map((layer) => layer.id),
    durableStatus: store.durableStatus,
    durableRowIds: store.durableDocument?.history.map((entry) => entry.id) ?? null,
  };
}

const settle = () =>
  act(async () => {
    await Promise.resolve();
  });

function stage(result: Harness, edits: Array<[string, number]>) {
  act(() => {
    for (const [id, width] of edits) result.current.layers.tempUpdateLayer({ id, toolArgs: brush(width) });
  });
}

function flush(result: Harness, ...args: Parameters<Harness['current']['layers']['commitDirtyTool']>) {
  let returned: LayersRecord | null | undefined;
  let thrown: unknown = null;
  try {
    act(() => {
      returned = result.current.layers.commitDirtyTool(...args);
    });
  } catch (error) {
    thrown = error;
  }
  return { returned, thrown };
}

beforeEach(() => {
  drawLayersToCanvas.mockClear();
  planner.override = null;
  planner.calls = 0;
  produced.length = 0;
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => {
    const canvas = new OffscreenCanvas(40, 20);
    produced.push(canvas);
    return [canvas];
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});
describe('4. after the point of no return: committed-with-cleanup-error is NOT refused (current durable document, planned fast path)', () => {
  const CLEANUP = 'Unable to finalize a published durable append; the append itself is committed';

  it('reconcileDocumentAssets throws on every dispatch: both rows and layers published once, error reported per dispatch, return value is the published record, no re-append', async () => {
    const { result } = setupDurable(['a', 'b'], 'a');
    // Installed AFTER the open: the baseline conversion reconciles too, and must not be what fails.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('reconcile refused the published reachability set');
    vi.spyOn(getAssetRegistry(), 'reconcileDocumentAssets').mockImplementation(() => {
      throw failure;
    });
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    const before = snapshot(result);
    expect(before.durableStatus).toBe('current');
    const layersBefore = result.current.store.getCurrentState().layers;

    const { returned, thrown } = flush(result);
    await settle();

    expect(thrown).toBeNull();
    const after = snapshot(result);
    // COMMITTED, exactly once each (row 0 is the baseline):
    expect(after.rows).toEqual([
      [OPEN_DOCUMENT_ACTION, 'a'],
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(new Set(after.rowIds).size).toBe(3);
    expect(after.historyIndex).toBe(2);
    expect(after.branchRevision).toBe(before.branchRevision + 2);
    expect(result.current.store.layers.a).not.toBe(layersBefore.a);
    expect(result.current.store.layers.b).not.toBe(layersBefore.b);
    expect(after.previewIds).toEqual([]);
    // ...and not reported as uncommitted:
    expect(returned).not.toBeNull();
    // ...and reported SEPARATELY, once per published append, with the error VALUE (not re-wrapped):
    const cleanup = consoleError.mock.calls.filter(([message]) => message === CLEANUP);
    expect(cleanup).toHaveLength(2);
    expect(cleanup.every(([, error]) => error === failure)).toBe(true);
    // No rebuild fallback ran (it would add the "rebuilding" report and a second dispatch of the same append).
    expect(
      consoleError.mock.calls.some(([message]) => String(message).includes('rebuilding the durable document'))
    ).toBe(false);
  });

  it('the cleanup failure reaches only the dispatch it belongs to: failing the SECOND reconcile only reports once and keeps both rows', async () => {
    const { result } = setupDurable(['a', 'b'], 'a');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('second reconcile refused');
    const real = getAssetRegistry().reconcileDocumentAssets.bind(getAssetRegistry());
    let calls = 0;
    vi.spyOn(getAssetRegistry(), 'reconcileDocumentAssets').mockImplementation((...args) => {
      calls += 1;
      if (calls === 2) throw failure;
      return real(...args);
    });
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    const { returned } = flush(result);
    await settle();
    expect(returned).not.toBeNull();
    expect(snapshot(result).rows.map(([, id]) => id)).toEqual(['a', 'a', 'b']);
    const cleanup = consoleError.mock.calls.filter(([message]) => message === CLEANUP);
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0][1]).toBe(failure);
  });

  it('NEGATIVE CONTROL: the same flush without the fault reports no cleanup error and reaches the same rows', async () => {
    const { result } = setupDurable(['a', 'b'], 'a');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    flush(result);
    await settle();
    expect(snapshot(result).rows.map(([, id]) => id)).toEqual(['a', 'a', 'b']);
    expect(consoleError.mock.calls.filter(([message]) => message === CLEANUP)).toHaveLength(0);
  });
});

describe('5b. a REFUSED preview under a SCOPED flush is consumed, and only that one', () => {
  it('scoped flush of a locked layer: its preview is dropped with the refusal logged; the sibling preview and its record are untouched', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    const aPreview = result.current.store.previewLayers.current.a;
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: {
          layers: { a: result.current.store.layers.a!, b: { ...result.current.store.layers.b!, locked: true } },
        },
      });
    });
    const before = snapshot(result);
    flush(result, false, 'b');
    await settle();
    const after = snapshot(result);
    expect(consoleError).toHaveBeenCalledWith(
      'Unable to commit a tool preview after its layer inputs or lock state changed'
    );
    expect(after.rows).toEqual([]);
    expect(after.branchRevision).toBe(before.branchRevision);
    // Unscoped flushes empty the map wholesale, so only a scoped flush can show that the refused entry is removed
    // individually and the sibling is not.
    expect(after.previewIds).toEqual(['a']);
    expect(result.current.store.previewLayers.current.a).toBe(aPreview);
  });
});

describe('6. a newer preview at the same layer id staged DURING the flush', () => {
  it('survives the running flush: the flush consumed the instances it captured, not whatever sits in the slot afterwards', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    const aBase = result.current.store.layers.a!;
    const newer: LayerPreviewRecord = {
      layer: { ...aBase, tmpCanvas: new OffscreenCanvas(40, 20) as unknown as Layer['tmpCanvas'] },
      baseLayer: aBase,
      toolArgs: brush(99),
    };
    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      // Reentrant replacement while the flush is between dispatches.
      if (call === 2) result.current.store.previewLayers.current.a = newer;
      return real(...args);
    };
    flush(result);
    await settle();
    // The newer record is still there, by identity, and was not recorded as a row.
    expect(result.current.store.previewLayers.current.a).toBe(newer);
    expect(snapshot(result).rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
  });
});

describe('8. BASELINE DEFECTS of the dispatch loop (injected fault; repair seam named, not applied)', () => {
  /** The planned entry's `actionName` read throws once at the chosen plan call: the store's first read of it. */
  function failDispatchAt(target: number) {
    let call = 0;
    let armed = true;
    planner.override = (real, ...args) => {
      call += 1;
      const planned = real(...args) as { entry: Record<string, unknown> };
      if (call !== target) return planned;
      return {
        ...planned,
        entry: {
          ...planned.entry,
          get actionName(): string {
            if (armed) {
              armed = false;
              throw new Error(`dispatch ${target} refused`);
            }
            return TOOL_ACTION;
          },
        },
      };
    };
  }

  it('BASELINE (asserted exactly): the LAST of three dispatches throws: two rows, all three layers published, all drafts gone, the third layer has no row', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1), c: makeLayer('c', 2) }, 'a');
    stage(result, [
      ['a', 4],
      ['b', 6],
      ['c', 8],
    ]);
    const layersBefore = result.current.store.getCurrentState().layers;
    failDispatchAt(3);
    const { thrown } = flush(result);
    await settle();
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('dispatch 3 refused');
    expect(planner.calls).toBe(3);
    const after = snapshot(result);
    expect(after.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(after.branchRevision).toBe(2);
    expect(after.previewIds).toEqual([]);
    // Ghost: c was published by the first row, no row records it, and its draft is gone.
    expect(result.current.store.layers.c).not.toBe(layersBefore.c);
  });

  it.fails(
    'DESIRED: a failed final dispatch leaves ALL-or-NOTHING (every row recorded, or no layer published and every draft kept)',
    async () => {
      const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1), c: makeLayer('c', 2) }, 'a');
      stage(result, [
        ['a', 4],
        ['b', 6],
        ['c', 8],
      ]);
      const layersBefore = result.current.store.getCurrentState().layers;
      failDispatchAt(3);
      flush(result);
      await settle();
      const after = snapshot(result);
      const allRecorded =
        JSON.stringify(after.rows) ===
          JSON.stringify([
            [TOOL_ACTION, 'a'],
            [TOOL_ACTION, 'b'],
            [TOOL_ACTION, 'c'],
          ]) &&
        new Set(after.rowIds).size === 3 &&
        after.branchRevision === 3 &&
        ['a', 'b', 'c'].every((id) => result.current.store.layers[id] !== layersBefore[id]);
      const nothingPublished =
        after.rows.length === 0 &&
        ['a', 'b', 'c'].every((id) => result.current.store.layers[id] === layersBefore[id]) &&
        after.previewIds.join() === 'a,b,c';
      expect(allRecorded || nothingPublished).toBe(true);
    }
  );

  it.fails(
    'DESIRED: previews are consumed only AFTER publication, so at the second planning every draft is still staged',
    async () => {
      const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
      stage(result, [
        ['a', 4],
        ['b', 6],
      ]);
      let previewsAtSecond: string[] | null = null;
      let call = 0;
      planner.override = (real, ...args) => {
        call += 1;
        if (call === 2) previewsAtSecond = Object.keys(result.current.store.previewLayers.current).sort();
        return real(...args);
      };
      flush(result);
      await settle();
      expect(previewsAtSecond).toEqual(['a', 'b']);
    }
  );

  it('BASELINE for the line above, asserted exactly: at the second planning the preview map is already empty', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    stage(result, [
      ['a', 4],
      ['b', 6],
    ]);
    let previewsAtSecond: string[] | null = null;
    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      if (call === 2) previewsAtSecond = Object.keys(result.current.store.previewLayers.current).sort();
      return real(...args);
    };
    flush(result);
    await settle();
    expect(previewsAtSecond).toEqual([]);
    expect(snapshot(result).previewIds).toEqual([]);
    expect(planner.calls).toBe(2);
  });

  it('NEGATIVE CONTROL: with no injected fault the same three-edit staging records three rows', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1), c: makeLayer('c', 2) }, 'a');
    stage(result, [
      ['a', 4],
      ['b', 6],
      ['c', 8],
    ]);
    const { thrown } = flush(result);
    await settle();
    expect(thrown).toBeNull();
    expect(snapshot(result).rows.length).toBe(3);
  });
});
