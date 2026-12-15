/**
 * PEWORK-300 (ARCH-13-H6T): the unscoped flush `commitDirtyTool()` when SEVERAL logical tool edits are pending and the
 * LATER ones cannot be recorded cleanly. Contract tests only; no production file is changed.
 *
 * HOW THE FLUSH WORKS (traced in `useLayer.ts`, 13 Dec 2026): every preview in the map becomes a pending LOGICAL edit
 * (`pendingToolEdits`, one per previewed layer with tool args) and a layer record; the loop at the end dispatches one
 * `COMMIT_DOCUMENT_EDIT` per logical edit. Only the FIRST dispatch carries `updates.layers`, so the layer bytes of ALL
 * edits are published with the first row and the later rows only extend the history. The preview map is emptied BEFORE
 * the loop (`previewLayersRef.current = keptGalleryDrafts`), so after that point a draft cannot be retried.
 *
 * REACHABILITY RECEIPT (what the tests below prove, and what they only argue):
 *   - Several logical edits CAN be pending: `tempUpdateLayer` on two layers stages two (the existing
 *     `useLayer.commit.test.tsx` case pins the success shape; it is repeated here as the CONTROL because the failures
 *     below are measured against it).
 *   - The guard at the top of every loop iteration (`!isStoreMounted() || documentId/documentRevision changed`, ending
 *     in `return null`) is the "second target refused AFTER the first was dispatched" exit. ARGUED, not proved: nothing
 *     awaits inside the loop, and `COMMIT_DOCUMENT_EDIT` goes through `projectPublishedTimeline`, which never touches
 *     `documentId` or `documentRevision` (only `REPLACE_DOCUMENT` does) and cannot unmount the store. The CONTROL
 *     asserts the identity and the mounted flag are unchanged after one real two-edit flush, which is the observable
 *     half of that argument. No test fabricates a state in which a first edit landed and a guard then refused a second.
 *   - What IS reachable from a fault is the second edit's PLANNING failing (`planHistoryAppend` throws): the code logs
 *     and records the row anyway. Pinned below, with the first-target fault as a negative control.
 *   - BASELINE DEFECT (injected fault): if the SECOND DISPATCH itself throws (an entry the store cannot append), the
 *     exception leaves `commitDirtyTool` after the first row landed. The preview map was already emptied, the first row
 *     carries the layer records of ALL edits, so the second layer's pixels are published with NO history row and its
 *     draft is gone. No ordinary producer is known to make the dispatch throw, so this is defensive scope; the test
 *     injects the fault through a history entry whose property read throws once. REPAIR SEAM (named, not applied): the
 *     dispatch loop at the end of `commitDirtyTool` in `useLayer.ts`; plan and validate every edit before the first
 *     dispatch, or restore the previews and the pre-flush layer record when a later dispatch throws. The DESIRED case is
 *     an `it.fails`, so it turns red the day the loop is repaired and whoever repairs it removes the marker.
 *   - PLANNING BASIS: each iteration plans against `getCurrentState()`, the store's synchronous live timeline, so the
 *     second edit sees the row the first one just landed (entries, cursor, branch revision, a pruned redo suffix). The
 *     BARRIER case reads the store at that moment but not what the planner is given; 'what each logical edit is planned
 *     against' records the planner's own argument, so planning against the pre-flush state fails it.
 *   - Targets that went stale between staging and flush (layer removed, layer locked) are reachable and are refused one by
 *     one without disturbing the others.
 *   - A Filter Gallery draft is skipped by an unscoped flush (PEWORK-262) while a Brush edit staged beside it is committed.
 *
 * MOCKED / INJECTED (labelled so nobody reads them as browser evidence): the raster stage. `toolProcessors.brush
 * .imageProcessor` returns an `OffscreenCanvas`, `drawLayersToCanvas` is a no-op, and the gallery draft owner is a
 * minimal object registered through the real `registerFilterGalleryDraftOwner`. Everything else (StoreProvider,
 * `useLayers`, `commitDirtyTool`, the history planner, the reducer) is the real code. No browser.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
const planner = vi.hoisted(() => ({
  /** When set, replaces the call; receives the real planner so a case can delegate. */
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
    bitmap: { width: 40, height: 20 } as ImageBitmap,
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

const brush = (lineWidth: number) => ({ toolName: 'brush', lineWidth }) as ToolArgs;

/** The observable state a failed or partial flush must not corrupt, captured as plain values. */
function snapshot(result: ReturnType<typeof setup>['result']) {
  const store = result.current.store;
  return {
    documentId: store.documentId,
    documentRevision: store.documentRevision,
    mounted: store.isStoreMounted(),
    activeLayerId: store.activeLayerId,
    rows: store.history.map((entry) => [entry.actionName, entry.layerId]),
    rowIds: store.history.map((entry) => entry.id),
    historyIndex: store.historyIndex,
    layerIds: Object.keys(store.layers).sort(),
    previewIds: Object.keys(store.previewLayers.current).sort(),
    dirty: Object.values(store.layers)
      .filter((layer) => layer.tmpCanvas)
      .map((layer) => layer.id),
  };
}

const settle = () =>
  act(async () => {
    await Promise.resolve();
  });

beforeEach(() => {
  drawLayersToCanvas.mockClear();
  planner.override = null;
  planner.calls = 0;
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
    new OffscreenCanvas(40, 20),
  ]) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CONTROL: an ordinary two-edit flush', () => {
  it('records one row per logical edit, publishes both layers once, empties the previews and moves nothing else', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const before = snapshot(result);
    const layersBefore = result.current.store.getCurrentState().layers;
    expect(before.previewIds).toEqual(['a', 'b']);

    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    const after = snapshot(result);
    expect(after.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(new Set(after.rowIds).size).toBe(2);
    expect(after.historyIndex).toBe(1);
    expect(after.previewIds).toEqual([]);
    expect(after.dirty).toEqual([]);
    expect(after.activeLayerId).toBe('a');
    // The receipt that the guard at the top of every loop iteration cannot trip in a same-tick flush: a
    // COMMIT_DOCUMENT_EDIT leaves the document identity and the mounted store exactly as it found them.
    expect([after.documentId, after.documentRevision, after.mounted]).toEqual([
      before.documentId,
      before.documentRevision,
      true,
    ]);
    // Both layer records were REPLACED (published), not merely still present.
    expect(result.current.store.layers.a).not.toBe(layersBefore.a);
    expect(result.current.store.layers.b).not.toBe(layersBefore.b);
    expect(planner.calls).toBe(2);
  });
});

describe('BARRIER between the two dispatches', () => {
  it('when the second edit is being planned, the first row and BOTH layer records are already published (the layer bytes ride on the first row)', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const before = result.current.store.getCurrentState();
    let atSecond: ReturnType<typeof result.current.store.getCurrentState> | null = null;
    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      if (call === 2) atSecond = result.current.store.getCurrentState();
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    expect(atSecond).not.toBeNull();
    const mid = atSecond!;
    expect(mid.history.map((entry) => entry.layerId)).toEqual(['a']);
    // Both records are new objects already: the second layer's bytes are published by the FIRST row, which is why a
    // failure to record the second row must not be allowed to un-publish them (see the planner-failure case).
    expect(mid.layers.a).not.toBe(before.layers.a);
    expect(mid.layers.b).not.toBe(before.layers.b);
    expect([mid.documentId, mid.documentRevision]).toEqual([before.documentId, before.documentRevision]);
  });
});

describe('what each logical edit is planned against', () => {
  /** The shape of the one argument `planHistoryAppend` takes, as far as these cases read it. */
  type PlanInput = {
    item: { layerId: string };
    timeline: { entries: readonly { id: string; layerId: string }[]; cursor: number; branchRevision: number };
    currentFrame: unknown;
    currentLayer?: Layer;
  };

  it('plans the second edit against the live timeline the first row already extended, not the one the flush started from', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const before = result.current.store.getCurrentState();
    expect(before.history).toHaveLength(0);

    const seen: { input: PlanInput; live: ReturnType<typeof result.current.store.getCurrentState> }[] = [];
    planner.override = (real, ...args) => {
      seen.push({ input: args[0] as PlanInput, live: result.current.store.getCurrentState() });
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    expect(seen.map(({ input }) => input.item.layerId)).toEqual(['a', 'b']);
    const [first, second] = seen;
    // The first edit is planned against the timeline the flush found.
    expect(first!.input.timeline.entries).toHaveLength(0);
    expect(first!.input.timeline.cursor).toBe(before.historyIndex);
    expect(first!.input.timeline.branchRevision).toBe(before.branchRevision ?? 0);

    // The second is planned when the first row has landed: the SAME entries, cursor and revision the store holds
    // at that moment, which differ from the ones the flush started from. Planning it against the pre-flush
    // timeline would hand the planner an empty timeline, and a stale cursor and revision for redo truncation.
    const live = second!.live;
    expect(live.history.map((entry) => entry.layerId)).toEqual(['a']);
    expect(second!.input.timeline.entries).toBe(live.history);
    expect(second!.input.timeline.entries.map((entry) => entry.layerId)).toEqual(['a']);
    expect(second!.input.timeline.cursor).toBe(live.historyIndex);
    expect(second!.input.timeline.cursor).toBe(0);
    expect(second!.input.timeline.branchRevision).toBe(live.branchRevision ?? 0);
    expect(second!.input.timeline.branchRevision).toBeGreaterThan(first!.input.timeline.branchRevision);
    expect(second!.input.currentFrame).toEqual(live.documentFrame ?? frame);
    expect(second!.input.currentLayer?.id).toBe('b');
  });

  it('with a redo row pending, the first row prunes it and the second edit is planned against the pruned timeline', async () => {
    const layerA = makeLayer('a', 0);
    const layerB = makeLayer('b', 1);
    const { result } = setup({ a: layerA, b: layerB }, 'a');
    // A legacy timeline [open, e1, e2] with the cursor on e1, so e2 is a redo row when the flush starts.
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'D',
          history: [
            {
              id: 'open',
              layerId: 'a',
              actionName: OPEN_DOCUMENT_ACTION,
              documentSource: { layers: { a: layerA, b: layerB }, size, frame },
            },
            { id: 'e1', layerId: 'a', actionName: RENAME_LAYER_ACTION, args: { name: 'one' } },
            { id: 'e2', layerId: 'a', actionName: RENAME_LAYER_ACTION, args: { name: 'two' } },
          ],
          historyIndex: 1,
          updates: {
            layers: { a: layerA, b: layerB },
            totalSize: { ...size },
            documentFrame: frame,
            activeLayerId: 'a',
            hasImage: true,
          },
        },
      });
    });
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const before = result.current.store.getCurrentState();
    expect(before.history.map((entry) => entry.id)).toEqual(['open', 'e1', 'e2']);
    expect(before.historyIndex).toBe(1);

    const seen: { input: PlanInput; live: ReturnType<typeof result.current.store.getCurrentState> }[] = [];
    planner.override = (real, ...args) => {
      seen.push({ input: args[0] as PlanInput, live: result.current.store.getCurrentState() });
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    expect(seen).toHaveLength(2);
    // The first edit is planned against the timeline with the redo row still in it.
    expect(seen[0]!.input.timeline.entries.map((entry) => entry.id)).toEqual(['open', 'e1', 'e2']);
    expect(seen[0]!.input.timeline.cursor).toBe(1);
    // By the second, the first row has replaced e2: the planner is told so, with the cursor on the new row.
    const second = seen[1]!;
    expect(second.input.timeline.entries).toBe(second.live.history);
    expect(second.input.timeline.entries.map((entry) => entry.layerId)).toEqual(['a', 'a', 'a']);
    expect(second.live.history.map((entry) => entry.id).slice(0, 2)).toEqual(['open', 'e1']);
    expect(second.live.history.map((entry) => entry.id)).not.toContain('e2');
    expect(second.input.timeline.cursor).toBe(2);
    expect(second.input.timeline.branchRevision).toBe(second.live.branchRevision ?? 0);
    expect(second.input.timeline.branchRevision).toBeGreaterThan(seen[0]!.input.timeline.branchRevision);
    // The finished timeline is open, e1, then one row per logical edit.
    expect(snapshot(result).rows.slice(2)).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(snapshot(result).historyIndex).toBe(3);
  });
});

describe('the second logical edit cannot be planned', () => {
  it('is contained: the row is still recorded, both layers are published, nothing is duplicated or lost', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const before = snapshot(result);
    const layersBefore = result.current.store.getCurrentState().layers;

    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      if (call === 2) throw new Error('planner failed for the second target');
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    const after = snapshot(result);
    expect(call).toBe(2);
    expect(consoleError).toHaveBeenCalledWith('Unable to plan durable history for a tool commit', expect.any(Error));
    // Atomic from the user's side: BOTH logical edits are in the timeline, once each, in staging order.
    expect(after.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(new Set(after.rowIds).size).toBe(2);
    expect(after.historyIndex).toBe(1);
    // No draft loss and no stranded cache: previews consumed, no layer left dirty, active layer untouched.
    expect(after.previewIds).toEqual([]);
    expect(after.dirty).toEqual([]);
    expect(after.activeLayerId).toBe(before.activeLayerId);
    expect(after.layerIds).toEqual(before.layerIds);
    expect(result.current.store.layers.a).not.toBe(layersBefore.a);
    expect(result.current.store.layers.b).not.toBe(layersBefore.b);
  });

  it('NEGATIVE CONTROL: the same fault on the FIRST target is contained the same way, so the test above is not vacuous about which call fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const layersBefore = result.current.store.getCurrentState().layers;
    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      if (call === 1) throw new Error('planner failed for the first target');
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    const after = snapshot(result);
    expect(call).toBe(2);
    expect(after.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    // The first row is the one that carries the layer record: it still did, so both layers are published.
    expect(result.current.store.layers.a).not.toBe(layersBefore.a);
    expect(result.current.store.layers.b).not.toBe(layersBefore.b);
  });
});

describe('a target that went stale between staging and the flush', () => {
  it('a removed layer is dropped without a ghost layer or row; the other edit commits; the next valid edit records once', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { a: result.current.store.layers.a! } },
      });
    });
    expect(Object.keys(result.current.store.layers)).toEqual(['a']);

    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    const after = snapshot(result);
    expect(after.rows).toEqual([[TOOL_ACTION, 'a']]);
    expect(after.layerIds).toEqual(['a']);
    expect(after.previewIds).toEqual([]);

    // A subsequent valid edit works and does not duplicate the earlier row.
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(8) });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    const next = snapshot(result);
    expect(next.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'a'],
    ]);
    expect(new Set(next.rowIds).size).toBe(2);
  });

  it('a layer locked after staging is refused and logged; its pixels stay; the other edit commits; the next valid edit records', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const bBefore = result.current.store.layers.b!;
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { a: result.current.store.layers.a!, b: { ...bBefore, locked: true } } },
      });
    });

    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    expect(consoleError).toHaveBeenCalledWith(
      'Unable to commit a tool preview after its layer inputs or lock state changed'
    );
    const after = snapshot(result);
    expect(after.rows).toEqual([[TOOL_ACTION, 'a']]);
    expect(after.previewIds).toEqual([]);
    expect(result.current.store.layers.b!.bitmap).toBe(bBefore.bitmap);
    expect(result.current.store.layers.b!.locked).toBe(true);

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(9) });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    expect(snapshot(result).rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'a'],
    ]);
  });
});

describe('stale first target, valid second target, and the lock negative control', () => {
  it('a removed FIRST target leaves the second edit as the only row, and it carries the layer record', async () => {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'b');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    const bBefore = result.current.store.layers.b!;
    act(() => {
      result.current.dispatch({ type: 'BATCH_UPDATES', payload: { layers: { b: bBefore } } });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    const after = snapshot(result);
    expect(after.rows).toEqual([[TOOL_ACTION, 'b']]);
    expect(after.layerIds).toEqual(['b']);
    expect(after.activeLayerId).toBe('b');
    expect(result.current.store.layers.b).not.toBe(bBefore);
    expect(after.previewIds).toEqual([]);
  });

  it('NEGATIVE CONTROL for the lock case: the same store update WITHOUT the lock commits both edits', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { a: result.current.store.layers.a!, b: { ...result.current.store.layers.b! } } },
      });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    expect(snapshot(result).rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
    ]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('three pending edits with the MIDDLE one planned unsuccessfully: three rows, once each, in staging order', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1), c: makeLayer('c', 2) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
      result.current.layers.tempUpdateLayer({ id: 'c', toolArgs: brush(8) });
    });
    let call = 0;
    planner.override = (real, ...args) => {
      call += 1;
      if (call === 2) throw new Error('planner failed for the middle target');
      return real(...args);
    };
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();
    const after = snapshot(result);
    expect(call).toBe(3);
    expect(after.rows).toEqual([
      [TOOL_ACTION, 'a'],
      [TOOL_ACTION, 'b'],
      [TOOL_ACTION, 'c'],
    ]);
    expect(new Set(after.rowIds).size).toBe(3);
    expect(after.previewIds).toEqual([]);
  });
});

describe('the second DISPATCH throws (injected fault; defensive scope, see the header)', () => {
  /** A planned entry whose `actionName` read throws exactly once, which is the store's first read of it. */
  function failSecondDispatchOnce() {
    let call = 0;
    let armed = true;
    planner.override = (real, ...args) => {
      call += 1;
      const planned = real(...args) as { entry: Record<string, unknown> };
      if (call !== 2) return planned;
      return {
        ...planned,
        entry: {
          ...planned.entry,
          get actionName(): string {
            if (armed) {
              armed = false;
              throw new Error('second dispatch refused');
            }
            return TOOL_ACTION;
          },
        },
      };
    };
  }

  function stageTwo() {
    const { result } = setup({ a: makeLayer('a', 0), b: makeLayer('b', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: brush(6) });
    });
    return { result, layersBefore: result.current.store.getCurrentState().layers };
  }

  function flushAndCatch(result: ReturnType<typeof setup>['result']) {
    let thrown: unknown = null;
    try {
      act(() => {
        result.current.layers.commitDirtyTool();
      });
    } catch (error) {
      thrown = error;
    }
    return thrown;
  }

  it('BASELINE (asserted exactly): the flush throws after row 1, the previews are gone, and layer b is published with no row', async () => {
    const { result, layersBefore } = stageTwo();
    failSecondDispatchOnce();
    const thrown = flushAndCatch(result);
    await settle();

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('second dispatch refused');
    const after = snapshot(result);
    expect(after.rows).toEqual([[TOOL_ACTION, 'a']]);
    expect(after.previewIds).toEqual([]);
    // The ghost: b's layer record changed although no row records b.
    expect(result.current.store.layers.b).not.toBe(layersBefore.b);
  });

  it.fails(
    'DESIRED: the flush is all-or-nothing: either both rows exist or b is left as it was and its draft survives',
    async () => {
      const { result, layersBefore } = stageTwo();
      failSecondDispatchOnce();
      flushAndCatch(result);
      await settle();
      const after = snapshot(result);
      const bothRecorded = after.rows.length === 2;
      const bUntouchedWithDraft = result.current.store.layers.b === layersBefore.b && after.previewIds.includes('b');
      expect(bothRecorded || bUntouchedWithDraft).toBe(true);
    }
  );

  it('NEGATIVE CONTROL: with no injected fault the same staging records both rows, so the two cases above fail because of the fault', async () => {
    const { result } = stageTwo();
    const thrown = flushAndCatch(result);
    await settle();
    expect(thrown).toBeNull();
    expect(snapshot(result).rows.length).toBe(2);
  });
});

describe('a Filter Gallery draft beside a committed Brush edit', () => {
  it('the unscoped flush records the Brush edit and leaves the draft previewing, unrecorded and unpublished', async () => {
    const { result } = setup({ a: makeLayer('a', 0), g: makeLayer('g', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
    });
    // INJECTED: the draft record a real gallery installs through its own panel, which this test does not mount.
    const gBase = result.current.store.layers.g!;
    const draft = {
      layer: { ...gBase, tmpCanvas: new OffscreenCanvas(40, 20) as unknown as Layer['tmpCanvas'] },
      baseLayer: gBase,
      toolArgs: { toolName: 'filter' } as unknown as ToolArgs,
    };
    act(() => {
      result.current.store.previewLayers.current.g = draft;
    });
    const unregister = registerFilterGalleryDraftOwner({
      preview: () => draft,
      discard: () => undefined,
    });

    try {
      act(() => {
        result.current.layers.commitDirtyTool();
      });
      await settle();
    } finally {
      unregister();
    }

    const after = snapshot(result);
    expect(after.rows).toEqual([[TOOL_ACTION, 'a']]);
    expect(after.previewIds).toEqual(['g']);
    expect(result.current.store.previewLayers.current.g).toBe(draft);
    expect(result.current.store.layers.g!.bitmap).toBe(gBase.bitmap);
    expect(result.current.store.layers.g!.tmpCanvas).toBeNull();
  });

  it('NEGATIVE CONTROL: with no registered draft owner the same record is not protected by the gallery rule', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ a: makeLayer('a', 0), g: makeLayer('g', 1) }, 'a');
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush(4) });
    });
    const gBase = result.current.store.layers.g!;
    const draft = {
      layer: { ...gBase, tmpCanvas: new OffscreenCanvas(40, 20) as unknown as Layer['tmpCanvas'] },
      baseLayer: gBase,
      toolArgs: { toolName: 'filter' } as unknown as ToolArgs,
    };
    act(() => {
      result.current.store.previewLayers.current.g = draft;
    });

    act(() => {
      result.current.layers.commitDirtyTool();
    });
    await settle();

    // Not owned by any gallery, the record is an ordinary preview and leaves the preview map (whether it is flushed or
    // refused is not what this case pins). The registered case above is the one where it stays.
    expect(Object.keys(result.current.store.previewLayers.current)).not.toContain('g');
  });
});
