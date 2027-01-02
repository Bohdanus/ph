import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as durableCompositor from '../durable-compositor.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { documentAffineToLayerLocal, getAffineBounds, rotationAffineAroundPoint } from '../affine-transform.ts';
import type { DurableComposite } from '../durable-compositor.ts';
import {
  durablePresentationIsRendererIdentical,
  type DurableNavigationPresentationOutcome,
  type StoreData,
  type StoreDispatch,
  StoreProvider,
  useStore,
} from '../StoreContext.tsx';
import { createMockImageBitmap, createMockOffscreenCanvas } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { createAffineLayerOperation } from '../layer-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import type { ImageLayerSource, Layer, LayersRecord, ToolLayerSource } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import {
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_OPACITY_ACTION,
  TOOL_ACTION,
} from '../../util/constants.ts';

const layerId = 'layer-1';
const initialSize = { width: 400, height: 300 };
const defaultFrame = { x: 0, y: 0, width: 400, height: 300 };

function canvas(width = 100, height = 80): BitmapSource {
  return createMockOffscreenCanvas(width, height) as unknown as BitmapSource;
}

function layerWithCanvas(id = layerId, staged: BitmapSource | null = canvas()): Layer {
  return { ...createMockLayer({ id, pos: { x: 0, y: 0, width: 100, height: 80 } }), tmpCanvas: staged };
}

function baselineItem(layers: LayersRecord, id = 'baseline'): HistoryItem {
  return {
    id,
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size: initialSize, frame: defaultFrame },
  };
}

function renderWithProbe() {
  const probeRef: { current: { store: StoreData; dispatch: StoreDispatch } | null } = { current: null };
  const Probe = () => {
    const [store, dispatch] = useStore();
    useEffect(() => {
      probeRef.current = { store, dispatch };
    }, [store, dispatch]);
    return null;
  };
  const { unmount } = render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  return {
    unmount,
    store: () => {
      if (!probeRef.current) throw new Error('Probe not rendered');
      return probeRef.current.store;
    },
    dispatch: () => {
      if (!probeRef.current) throw new Error('Probe not rendered');
      return probeRef.current.dispatch;
    },
  };
}

function replaceDocument(dispatch: StoreDispatch, layers: LayersRecord, documentId = 'doc-1') {
  act(() => {
    dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [baselineItem(layers)],
        historyIndex: 0,
        updates: { layers, totalSize: initialSize, documentFrame: defaultFrame },
      },
    });
  });
}

/** Runs a promotion request and lets the delivery settle. */
async function promote(store: StoreData, requests: Parameters<StoreData['promoteLayerPresentation']>[0]) {
  await act(async () => {
    store.promoteLayerPresentation(requests);
    await Promise.resolve();
  });
}

/** Navigates history: the second way a layer can leave the live record. */
function replayTo(dispatch: StoreDispatch, layers: LayersRecord, deletedLayers: LayersRecord, cursor = 0) {
  replayHistoryTo(dispatch, layers, [baselineItem(layers, 'baseline')], deletedLayers, cursor);
}

function replayHistoryTo(
  dispatch: StoreDispatch,
  layers: LayersRecord,
  entries: readonly HistoryItem[],
  deletedLayers: LayersRecord,
  cursor: number
) {
  act(() => {
    dispatch({
      type: 'APPLY_HISTORY_REPLAY',
      payload: {
        updates: { layers, deletedLayers, activeLayerId: null },
        timeline: { entries, cursor, branchRevision: 0 },
      },
    });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('durable render presentation guard', () => {
  it('accepts a cache only when the renderer would not reapply logical presentation', () => {
    const existing = createMockLayer({ id: layerId, pos: { x: 10, y: 20, width: 100, height: 50 } });
    const replayLayer = {
      operations: [] as readonly [],
      snapshot: {
        id: existing.id,
        name: existing.name,
        isBedrock: existing.isBedrock,
        visible: existing.visible,
        opacity: existing.opacity,
        fillOpacity: existing.fillOpacity ?? 1,
        locked: existing.locked,
        blendMode: existing.blendMode,
        order: existing.order,
        pos: existing.pos,
        source: { kind: 'raster' as const },
      },
    };

    expect(durablePresentationIsRendererIdentical(replayLayer as never, existing, existing.pos)).toBe(true);
    expect(
      durablePresentationIsRendererIdentical(replayLayer as never, existing, { ...existing.pos, width: 101 })
    ).toBe(false);
    expect(
      durablePresentationIsRendererIdentical(
        { ...replayLayer, operations: [{ kind: 'apply-filter' }] } as never,
        existing,
        existing.pos
      )
    ).toBe(false);
    expect(
      durablePresentationIsRendererIdentical(
        { ...replayLayer, snapshot: { ...replayLayer.snapshot, source: { kind: 'vector' as const } } } as never,
        existing,
        existing.pos
      )
    ).toBe(true);

    const transform = rotationAffineAroundPoint(-Math.PI / 4, { x: 60, y: 45 });
    const transformedLayer = {
      ...existing,
      operations: [createAffineLayerOperation(transform, 'affine')],
    };
    expect(
      durablePresentationIsRendererIdentical(
        {
          operations: [{ kind: 'apply-affine-transform', layerId, transform }],
          snapshot: { source: { kind: 'raster' as const } },
        } as never,
        transformedLayer,
        existing.pos
      )
    ).toBe(false);
    expect(
      durablePresentationIsRendererIdentical(
        {
          operations: [
            { kind: 'apply-affine-transform', layerId, transform },
            { kind: 'apply-filter', layerId, filter: 'blur' },
          ],
          snapshot: { source: { kind: 'raster' as const } },
        } as never,
        transformedLayer,
        existing.pos
      )
    ).toBe(false);
  });
});

describe('PROMOTE_LAYER_PRESENTATIONS', () => {
  it('publishes the cache into the layer that still holds the requesting canvas', async () => {
    const bitmap = createMockImageBitmap(100, 80);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) });
    const before = store();

    await promote(before, { layerId, canvas: staged });

    const after = store().layers[layerId];
    expect(after.bitmap).toBe(bitmap);
    expect(after.tmpCanvas).toBeNull();
    // A cache is not a document change: no history, no unsaved flag, no shadow churn.
    expect(store().history).toBe(before.history);
    expect(store().historyIndex).toBe(before.historyIndex);
    expect(store().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(store().durableDocument).toBe(before.durableDocument);
    expect(store().durableStatus).toBe(before.durableStatus);
  });

  it('refuses and closes a promotion whose canvas was replaced while it materialized', async () => {
    const bitmap = createMockImageBitmap(100, 80);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const staged = canvas();
    const newer = canvas(120, 90);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) });

    // A newer preview wins the race before the bitmap arrives.
    act(() => {
      store().publishRuntimePresentation({ [layerId]: layerWithCanvas(layerId, newer) });
    });
    await promote(store(), { layerId, canvas: staged });

    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(store().layers[layerId].bitmap).toBeNull();
    expect(store().layers[layerId].tmpCanvas).toBe(newer);
  });

  it('refuses and closes a promotion for a layer the document no longer has', async () => {
    const bitmap = createMockImageBitmap();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) });

    await promote(store(), { layerId: 'layer-gone', canvas: staged });

    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('publishes a whole batch in one transition', async () => {
    const first = createMockImageBitmap(100, 80);
    const second = createMockImageBitmap(60, 40);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: unknown) => (source === stagedA ? first : second))
    );
    const stagedA = canvas();
    const stagedB = canvas(60, 40);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), {
      [layerId]: layerWithCanvas(layerId, stagedA),
      'layer-2': layerWithCanvas('layer-2', stagedB),
    });

    await promote(store(), [
      { layerId, canvas: stagedA },
      { layerId: 'layer-2', canvas: stagedB },
    ]);

    expect(store().layers[layerId].bitmap).toBe(first);
    expect(store().layers['layer-2'].bitmap).toBe(second);
    expect(first.close).not.toHaveBeenCalled();
  });

  describe('a native call that throws before it can return a promise (PEWORK-1666)', () => {
    // The platform normally turns every failure into a rejection, so this is a controlled fault: it pins that a batch cannot be
    // left half started, with the bitmap of a request that did start owned by nobody.
    function startsThenThrows(started: BitmapSource, bitmap: ImageBitmap, hold?: Promise<void>) {
      return vi.fn((source: unknown) => {
        if (source !== started) throw new Error('synchronous native fault');
        return hold ? hold.then(() => bitmap) : Promise.resolve(bitmap);
      });
    }

    it('keeps the request that did start, leaves the one that could not, and does not throw into the commit', async () => {
      const first = createMockImageBitmap(100, 80);
      const stagedA = canvas();
      const stagedB = canvas(60, 40);
      vi.stubGlobal('createImageBitmap', startsThenThrows(stagedA, first));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { store, dispatch } = renderWithProbe();
      replaceDocument(dispatch(), {
        [layerId]: layerWithCanvas(layerId, stagedA),
        'layer-2': layerWithCanvas('layer-2', stagedB),
      });

      await promote(store(), [
        { layerId, canvas: stagedA },
        { layerId: 'layer-2', canvas: stagedB },
      ]);

      expect(store().layers[layerId].bitmap).toBe(first);
      expect(store().layers[layerId].tmpCanvas).toBeNull();
      // The one that could not start keeps its source canvas, so it stays renderable.
      expect(store().layers['layer-2'].bitmap).toBeNull();
      expect(store().layers['layer-2'].tmpCanvas).toBe(stagedB);
      expect(first.close).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalled();
    });

    it('closes the bitmap of the request that did start when the provider goes away before it arrives', async () => {
      const first = createMockImageBitmap(100, 80);
      const stagedA = canvas();
      const stagedB = canvas(60, 40);
      let arrive!: () => void;
      const hold = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      vi.stubGlobal('createImageBitmap', startsThenThrows(stagedA, first, hold));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { store, dispatch, unmount } = renderWithProbe();
      replaceDocument(dispatch(), {
        [layerId]: layerWithCanvas(layerId, stagedA),
        'layer-2': layerWithCanvas('layer-2', stagedB),
      });

      act(() => {
        store().promoteLayerPresentation([
          { layerId, canvas: stagedA },
          { layerId: 'layer-2', canvas: stagedB },
        ]);
      });
      unmount();
      await act(async () => {
        arrive();
        await hold;
        await Promise.resolve();
        await Promise.resolve();
      });

      // Neither published nor left open: closed once, by the scope that was torn down.
      expect(first.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('PEWORK-1703 document charge follows pending promotion settlement', () => {
    function attachSourceCharge(documentId: string, source: BitmapSource, events: string[]) {
      // A deliberately isolated, real ledger holder, attached through the actual registry.
      // It proves credit ordering, not that every promotion is admitted by production today.
      const bytes = source.width * source.height * 4;
      const ledger = new WorkspaceMemoryLedger(bytes);
      const holder = ledger.adopt(source, bytes);
      getAssetRegistry().attachDocumentRelease(documentId, () => {
        events.push('credit');
        holder.release();
      });
      return { bytes, ledger };
    }

    it('returns the document charge once when no promotion is pending', () => {
      const documentId = 'pe1703-empty-close';
      const source = canvas();
      const events: string[] = [];
      const { dispatch, unmount } = renderWithProbe();
      replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, source) }, documentId);
      const { bytes, ledger } = attachSourceCharge(documentId, source, events);
      expect(ledger.snapshot().availableBytes).toBe(0);

      unmount();

      expect(events).toEqual(['credit']);
      expect(ledger.snapshot().availableBytes).toBe(bytes);
    });

    it.each(['unmount', 'replace'] as const)(
      'keeps the document charge through a pending batch and late bitmap retirement on %s',
      async (departure) => {
        const documentId = `pe1703-pending-${departure}`;
        const stagedA = canvas(100, 80);
        const stagedB = canvas(60, 40);
        const replacement = canvas(50, 50);
        const late = createMockImageBitmap(100, 80);
        const events: string[] = [];
        vi.mocked(late.close).mockImplementation(() => {
          events.push('late-close');
        });
        let arrive!: (bitmap: ImageBitmap) => void;
        const held = new Promise<ImageBitmap>((resolve) => {
          arrive = resolve;
        });
        const { store, dispatch, unmount } = renderWithProbe();
        replaceDocument(
          dispatch(),
          {
            [layerId]: layerWithCanvas(layerId, stagedA),
            'layer-2': layerWithCanvas('layer-2', stagedB),
          },
          documentId
        );
        const { bytes, ledger } = attachSourceCharge(documentId, stagedA, events);
        const native = vi.fn((source: unknown) => {
          if (source === stagedA) return held;
          if (source === stagedB) return Promise.reject(new Error('controlled second promotion refusal'));
          throw new Error('unexpected promotion source');
        });
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.stubGlobal('createImageBitmap', native);
        const before = store();
        let departed = false;
        try {
          await act(async () => {
            before.promoteLayerPresentation([
              { layerId, canvas: stagedA },
              { layerId: 'layer-2', canvas: stagedB },
            ]);
          });
          const starts = native.mock.calls.map(([source]) => source);
          const beforeDeparture = {
            available: ledger.snapshot().availableBytes,
            history: store().history,
            dirty: store().hasUnsavedChanges,
            source: store().layers[layerId].tmpCanvas,
            closeCalls: vi.mocked(late.close).mock.calls.length,
            loggedRefusal: consoleError.mock.calls.some((args) =>
              args.includes('Unable to materialize a layer presentation cache')
            ),
          };

          if (departure === 'unmount') {
            unmount();
            departed = true;
          } else {
            // The same layer id is reused by B, but its source identity is different.
            replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, replacement) }, `${documentId}-next`);
          }
          const independent = ledger.tryReserve(0, bytes);
          // Probe what the returned credit would permit without creating a raster.
          if (independent.ok) independent.reservation.fail();
          const beforeDrain = {
            independentAdmitted: independent.ok,
            available: ledger.snapshot().availableBytes,
            events: [...events],
            closeCalls: vi.mocked(late.close).mock.calls.length,
            sourceSize: [stagedA.width, stagedA.height],
          };

          // Resolve the exact promise the native mock returned. React act drains the
          // resulting publication/refusal work; no time-based settlement inference.
          await act(async () => {
            arrive(late);
            await held;
          });

          // Check every control before the target order assertion so a setup or
          // stale-publication failure cannot be mistaken for premature credit.
          expect(starts).toEqual([stagedA, stagedB]);
          expect(beforeDeparture).toEqual({
            available: 0,
            history: before.history,
            dirty: before.hasUnsavedChanges,
            source: stagedA,
            closeCalls: 0,
            loggedRefusal: true,
          });
          expect(beforeDeparture.history).toBe(before.history);
          expect(beforeDeparture.source).toBe(stagedA);
          expect(beforeDrain.closeCalls).toBe(0);
          expect(beforeDrain.sourceSize).toEqual([100, 80]);
          expect(late.close).toHaveBeenCalledTimes(1);
          if (departure === 'replace') {
            const current = store().getCurrentState();
            expect(current.documentId).toBe(`${documentId}-next`);
            expect(current.layers[layerId].tmpCanvas).toBe(replacement);
            expect(current.layers[layerId].bitmap).toBeNull();
          }
          expect(ledger.snapshot().availableBytes).toBe(bytes);
          const fresh = ledger.tryReserve(0, bytes);
          if (fresh.ok) fresh.reservation.fail();
          expect(fresh.ok).toBe(true);

          // Intentional desired-policy assertion; current premature credit must
          // fail this on the uncorrected runtime. Do not publish a red test to main.
          expect({ beforeDrain, events }).toEqual({
            beforeDrain: {
              independentAdmitted: false,
              available: 0,
              events: [],
              closeCalls: 0,
              sourceSize: [100, 80],
            },
            events: ['late-close', 'credit'],
          });
        } finally {
          // No test leaves a deferred producer hanging, even on a failed assertion.
          await act(async () => {
            arrive(late);
            await held;
          });
          if (!departed) unmount();
        }
      }
    );
  });

  it('retires the cache it replaces and leaves a borrowed raster alone', async () => {
    const owned = createMockImageBitmap(100, 80);
    const borrowed = createMockImageBitmap(10, 10);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => owned)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    const published = { ...layerWithCanvas(layerId, staged), bitmap: borrowed };
    replaceDocument(dispatch(), { [layerId]: published });

    await promote(store(), { layerId, canvas: staged });

    // The borrowed raster is not owned by the presentation boundary.
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(store().layers[layerId].bitmap).toBe(owned);

    // A second promotion retires the cache this boundary published.
    const stagedAgain = canvas(100, 80);
    const replacement = createMockImageBitmap(100, 80);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => replacement)
    );
    act(() => {
      store().publishRuntimePresentation({ [layerId]: { ...store().layers[layerId], tmpCanvas: stagedAgain } });
    });
    await promote(store(), { layerId, canvas: stagedAgain });

    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(store().layers[layerId].bitmap).toBe(replacement);
  });

  it('releases the promoted caches of a document that is being replaced', async () => {
    const bitmap = createMockImageBitmap();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) });
    await promote(store(), { layerId, canvas: staged });
    expect(store().layers[layerId].bitmap).toBe(bitmap);

    replaceDocument(dispatch(), { 'layer-new': layerWithCanvas('layer-new', canvas(50, 50)) }, 'doc-2');

    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(store().layers[layerId]).toBeUndefined();
  });

  it('still promotes the bedrock layer of a freshly replaced document', async () => {
    // Regression: the promotion used to be registered on the outgoing document's
    // scope and lost to its disposal, leaving a new document's bedrock layer
    // with no cache at all.
    const bitmap = createMockImageBitmap(400, 300);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const staged = canvas(400, 300);
    const { store, dispatch } = renderWithProbe();

    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) }, 'doc-fresh');
    await promote(store(), { layerId, canvas: staged });

    expect(store().layers[layerId].bitmap).toBe(bitmap);
    expect(store().layers[layerId].tmpCanvas).toBeNull();
  });

  it('retires a published cache when its layer is removed, and leaves a borrowed raster alone', async () => {
    // Layer removal nulls both presentation fields on the record it files under
    // `deletedLayers`, so the presentation scope's set is the only remaining owner
    // of the bitmap it published. A promote → delete cycle otherwise strands one
    // full-raster ImageBitmap per layer for the lifetime of the provider, because
    // a later promotion builds `superseded` from the *current* layer and can never
    // reach a deleted one.
    const owned = createMockImageBitmap(100, 80);
    const borrowed = createMockImageBitmap(10, 10);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => owned)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    const published = { ...layerWithCanvas(layerId, staged), bitmap: borrowed };
    replaceDocument(dispatch(), { [layerId]: published });
    await promote(store(), { layerId, canvas: staged });
    expect(store().layers[layerId].bitmap).toBe(owned);

    const removed = store().layers[layerId];
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: {},
            deletedLayers: { [layerId]: { ...removed, bitmap: null, tmpCanvas: null } },
            activeLayerId: null,
          },
          historyItem: { id: 'remove-1', actionName: REMOVE_ACTION, layerId, args: {} },
        },
      });
    });

    expect(store().layers[layerId]).toBeUndefined();
    expect(owned.close).toHaveBeenCalledTimes(1);
    // A borrowed raster from an import or a replay is not owned by this boundary.
    expect(borrowed.close).not.toHaveBeenCalled();
  });

  it('does not close a restored layer cache when a later removal re-files it', async () => {
    // `deletedLayers` accumulates across removals AND survives undo: `useHistory`
    // forwards it verbatim while replay re-creates the removed layer. So it keeps
    // naming a layer that is live again, with a freshly promoted cache. Retiring by
    // name would close exactly that bitmap, and a closed ImageBitmap makes
    // `ctx.drawImage` throw, which stops the layer rendering. Retirement is
    // therefore driven off the live set, not off `deletedLayers`.
    const firstA = createMockImageBitmap(100, 80);
    const restoredA = createMockImageBitmap(100, 80);
    const firstB = createMockImageBitmap(60, 40);
    const queue = [firstA, firstB, restoredA];
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => queue.shift())
    );
    const canvasA = canvas();
    const canvasB = canvas(60, 40);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), {
      [layerId]: layerWithCanvas(layerId, canvasA),
      'layer-2': layerWithCanvas('layer-2', canvasB),
    });
    await promote(store(), [
      { layerId, canvas: canvasA },
      { layerId: 'layer-2', canvas: canvasB },
    ]);
    expect(store().layers[layerId].bitmap).toBe(firstA);

    const removedA = store().layers[layerId];
    const removal = { [layerId]: { ...removedA, bitmap: null, tmpCanvas: null } };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: { 'layer-2': store().layers['layer-2'] },
            deletedLayers: removal,
            activeLayerId: null,
          },
          historyItem: { id: 'remove-a', actionName: REMOVE_ACTION, layerId, args: {} },
        },
      });
    });
    expect(firstA.close).toHaveBeenCalledTimes(1);

    // Undo re-creates layer-1, and the accumulated `deletedLayers` still names it.
    const revived = { ...removedA, bitmap: null, tmpCanvas: canvas() };
    replayTo(dispatch(), { [layerId]: revived, 'layer-2': store().layers['layer-2'] }, removal);
    expect(store().layers[layerId]).toBeDefined();

    await promote(store(), { layerId, canvas: revived.tmpCanvas });
    expect(store().layers[layerId].bitmap).toBe(restoredA);

    // Removing a DIFFERENT layer re-files layer-1 in `deletedLayers` again.
    const removedB = store().layers['layer-2'];
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: { [layerId]: store().layers[layerId] },
            deletedLayers: { ...removal, 'layer-2': { ...removedB, bitmap: null, tmpCanvas: null } },
            activeLayerId: layerId,
          },
          historyItem: { id: 'remove-b', actionName: REMOVE_ACTION, layerId: 'layer-2', args: {} },
        },
      });
    });

    // The departed layer's cache is KEPT, because the history entry the undo
    // landed still aliases it: `collectLivePresentationBitmaps` walks
    // `entry.documentSource.layers`, and `history-replay` reads that record back,
    // so closing it would be a use-after-close on the replay authority rather
    // than a leak. Liveness, not the name in `deletedLayers`, decides.
    expect(store().layers['layer-2']).toBeUndefined();
    expect(firstB.close).not.toHaveBeenCalled();
    // ...and the live, restored layer keeps a usable cache. This is the half a
    // name-driven retirement gets wrong: `deletedLayers` still names layer-1, so
    // retiring by name would close the cache of a layer that is live again.
    expect(restoredA.close).not.toHaveBeenCalled();
    expect(store().layers[layerId].bitmap).toBe(restoredA);
  });

  it('closes a layer cache dropped by an accepted replay presentation', async () => {
    // `APPLY_HISTORY_REPLAY` updates the logical record before its caller has
    // proved that the target pixels were accepted. Keep the departed cache live
    // until the post-paint finalizer decides it is no longer reachable.
    const owned = createMockImageBitmap(100, 80);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => owned)
    );
    const staged = canvas();
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, staged) });
    await promote(store(), { layerId, canvas: staged });
    expect(store().layers[layerId].bitmap).toBe(owned);

    // A replay whose cursor predates the layer's creation drops it from the record.
    const attemptId = store().beginHistoryReplayPresentation(store().documentId, store().documentRevision);
    replayTo(dispatch(), {}, {}, -1);

    expect(store().layers[layerId]).toBeUndefined();
    expect(owned.close).not.toHaveBeenCalled();
    const afterReplay = store();
    expect(
      afterReplay.finalizeHistoryReplayPresentation({
        attemptId,
        documentId: afterReplay.documentId,
        documentRevision: afterReplay.documentRevision,
        branchRevision: afterReplay.branchRevision,
        historyIndex: afterReplay.historyIndex,
      })
    ).toBe(true);
    expect(owned.close).toHaveBeenCalledTimes(1);
  });

  it('retains an adopted image source in redo history, then closes it once on replacement', () => {
    const bitmap = createMockImageBitmap(100, 80);
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const importedLayerId = 'imported-layer';
    const baseLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
    };
    const source: ImageLayerSource = { kind: 'image', bitmap, isBedrock: false, pos };
    const importedLayer: Layer = {
      ...createMockLayer({ id: importedLayerId, pos }),
      bitmap,
      source,
    };
    const baseLayers = { [layerId]: baseLayer };
    const importedLayers = { ...baseLayers, [importedLayerId]: importedLayer };
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), baseLayers, 'doc-import');

    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: importedLayers },
          historyItem: {
            id: 'create-imported-layer',
            actionName: NEW_LAYER_ACTION,
            layerId: importedLayerId,
            layerSource: source,
          },
        },
      });
    });
    act(() => store().adoptLayerBitmaps([bitmap]));
    const history = store().history;
    expect(history).toHaveLength(2);
    expect((history[1].layerSource as ImageLayerSource).bitmap).toBe(bitmap);
    expect(bitmap.close).not.toHaveBeenCalled();

    // Undo makes the source absent from live layers, but the redo entry retains it.
    const undoAttempt = store().beginHistoryReplayPresentation(store().documentId, store().documentRevision);
    replayHistoryTo(dispatch(), baseLayers, history, { [importedLayerId]: importedLayer }, 0);
    const undone = store();
    expect(
      undone.finalizeHistoryReplayPresentation({
        attemptId: undoAttempt,
        documentId: undone.documentId,
        documentRevision: undone.documentRevision,
        branchRevision: undone.branchRevision,
        historyIndex: undone.historyIndex,
      })
    ).toBe(true);
    expect(undone.layers[importedLayerId]).toBeUndefined();
    expect(undone.history).toEqual(history);
    expect(undone.historyIndex).toBe(0);
    expect(bitmap.close).not.toHaveBeenCalled();

    const redoAttempt = store().beginHistoryReplayPresentation(store().documentId, store().documentRevision);
    replayHistoryTo(dispatch(), importedLayers, history, {}, 1);
    const redone = store();
    expect(
      redone.finalizeHistoryReplayPresentation({
        attemptId: redoAttempt,
        documentId: redone.documentId,
        documentRevision: redone.documentRevision,
        branchRevision: redone.branchRevision,
        historyIndex: redone.historyIndex,
      })
    ).toBe(true);
    expect(redone.layers[importedLayerId].source).toBe(source);
    expect(bitmap.close).not.toHaveBeenCalled();

    replaceDocument(dispatch(), { 'replacement-layer': layerWithCanvas('replacement-layer') }, 'doc-replacement');
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });
});

describe('durable navigation presentation freshness', () => {
  it('declines a composition after the same document ID is replaced with a new frame', async () => {
    const sourceBitmap = createMockImageBitmap(100, 80);
    const staged = canvas(100, 80);
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const source = { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos };
    const existingLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      bitmap: sourceBitmap,
      tmpCanvas: staged,
      source,
    };
    const materializedBitmap = createMockImageBitmap(100, 80);
    const releaseMaterialized = vi.fn();
    const materialized: MaterializedLayer = {
      layerId,
      bitmap: materializedBitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: 'stale-frame-composition',
        bitmap: materializedBitmap,
        byteSize: 100 * 80 * 4,
        metadata: pos,
        release: releaseMaterialized,
      },
    };
    const layers = { [layerId]: materialized };
    const releaseDetached = vi.fn(() => releaseMaterialized());
    // The real compositor's `release()` falls through to `releaseLayers()` and
    // thus `materialized.release()` when `takeLayers()` was never called. Mirror
    // that here so the stale path is verified to release the materialized bundle
    // through the composite, not through the detached handle.
    const releaseComposite = vi.fn(() => releaseMaterialized());
    const composite: DurableComposite = {
      bitmap: materializedBitmap,
      frame: defaultFrame,
      layers,
      takeLayers: () => ({ layers, release: releaseDetached }),
      release: releaseComposite,
    };
    let finishComposition!: () => void;
    const composition = new Promise<void>((resolve) => {
      finishComposition = resolve;
    });
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      await composition;
      return composite;
    });

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: existingLayer });
    replayTo(dispatch(), { [layerId]: existingLayer }, {});
    const publication = store().publishDurableNavigationPresentation();
    expect(compose).toHaveBeenCalledTimes(1);

    const changedFrame = { x: 12, y: 8, width: 200, height: 150 };
    const replacementHistory: HistoryItem[] = [
      {
        id: 'baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId,
        documentSource: {
          layers: { [layerId]: existingLayer },
          size: { width: 200, height: 150 },
          frame: changedFrame,
        },
      },
    ];
    act(() => {
      dispatch()({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'doc-1',
          history: replacementHistory,
          historyIndex: 0,
          updates: {
            layers: { [layerId]: existingLayer },
            documentFrame: changedFrame,
            totalSize: { width: 200, height: 150 },
          },
        },
      });
    });
    expect(store().durableStatus).toBe('current');

    await act(async () => {
      finishComposition();
      await composition;
      await publication;
      await Promise.resolve();
    });

    expect(store().documentFrame).toEqual(changedFrame);
    expect(store().durableStatus).toBe('current');
    expect(store().layers[layerId].tmpCanvas).toBe(staged);
    // Freshness is checked before `takeLayers()`, so a stale candidate releases
    // the composite/materialized bundle through `composite.release()` — the
    // detached handle is never produced and never released.
    expect(releaseDetached).not.toHaveBeenCalled();
    expect(releaseMaterialized).toHaveBeenCalledOnce();
    expect(releaseComposite).toHaveBeenCalledOnce();
    expect(store().durablePresentation).toEqual({
      status: 'unpublished',
      cursor: null,
      reason: null,
    });
  });

  it('rejects a delayed navigation publication when SET_SIZE invalidates the shadow mid-composition', async () => {
    const sourceBitmap = createMockImageBitmap(100, 80);
    const staged = canvas(100, 80);
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const source = { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos };
    const existingLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      bitmap: sourceBitmap,
      tmpCanvas: staged,
      source,
    };
    const materializedBitmap = createMockImageBitmap(100, 80);
    const releaseMaterialized = vi.fn();
    const materialized: MaterializedLayer = {
      layerId,
      bitmap: materializedBitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: 'stale-set-size',
        bitmap: materializedBitmap,
        byteSize: 100 * 80 * 4,
        metadata: pos,
        release: releaseMaterialized,
      },
    };
    const layers = { [layerId]: materialized };
    const releaseDetached = vi.fn(() => releaseMaterialized());
    const releaseComposite = vi.fn(() => releaseMaterialized());
    const composite: DurableComposite = {
      bitmap: materializedBitmap,
      frame: defaultFrame,
      layers,
      takeLayers: () => ({ layers, release: releaseDetached }),
      release: releaseComposite,
    };
    let finishComposition!: () => void;
    const composition = new Promise<void>((resolve) => {
      finishComposition = resolve;
    });
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      await composition;
      return composite;
    });

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: existingLayer });
    replayTo(dispatch(), { [layerId]: existingLayer }, {});
    const publication = store().publishDurableNavigationPresentation();
    expect(compose).toHaveBeenCalledTimes(1);

    // SET_SIZE moves a durable input (totalSize) and downgrades the shadow to
    // `stale` while the composition is still pending.
    act(() => {
      dispatch()({ type: 'SET_SIZE', payload: { width: 500, height: 400 } });
    });
    expect(store().durableStatus).toBe('stale');
    expect(store().totalSize).toEqual({ width: 500, height: 400 });

    // Resolve the pending composition. It was on track to publish a `durable`
    // record, but assertFresh() detects the staleness and throws before any
    // cache publication. The catch then publishes a `legacy-fallback` record —
    // BOTH the `durable` record (blocked by assertFresh) and the
    // `legacy-fallback` record (rejected by the SET_DURABLE_PRESENTATION
    // freshness gate) fail to land.
    await act(async () => {
      finishComposition();
      await composition;
      await publication;
      await Promise.resolve();
    });

    expect(store().durableStatus).toBe('stale');
    expect(store().totalSize).toEqual({ width: 500, height: 400 });
    expect(store().durablePresentation).toEqual({
      status: 'unpublished',
      cursor: null,
      reason: null,
    });
    expect(releaseDetached).not.toHaveBeenCalled();
    expect(releaseMaterialized).toHaveBeenCalledOnce();
    expect(releaseComposite).toHaveBeenCalledOnce();
    // No partial cache publication: the layer keeps its original canvas and
    // bitmap.
    expect(store().layers[layerId].tmpCanvas).toBe(staged);
    expect(store().layers[layerId].bitmap).toBe(sourceBitmap);
  });
});

describe('PUBLISH_RUNTIME_PRESENTATION', () => {
  it('publishes a record that only differs by a cache, without touching history or the shadow', () => {
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, null) });
    const before = store();
    const staged = canvas();
    const published = { ...before.layers[layerId], tmpCanvas: staged };

    act(() => {
      store().publishRuntimePresentation({ [layerId]: published });
    });

    expect(store().layers[layerId]).toBe(published);
    expect(store().history).toBe(before.history);
    expect(store().historyIndex).toBe(before.historyIndex);
    expect(store().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(store().durableDocument).toBe(before.durableDocument);
    expect(store().durableStatus).toBe(before.durableStatus);
  });

  it('publishes a baked durable presentation without changing logical layer fields', () => {
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, null) });
    const before = store();
    const bitmap = createMockImageBitmap();
    const published = {
      ...before.layers[layerId],
      bitmap: null,
      tmpCanvas: bitmap,
      presentationBounds: before.layers[layerId].pos,
    };

    act(() => {
      store().publishRuntimePresentation({ [layerId]: published });
    });

    expect(store().layers[layerId]).toBe(published);
    expect(store().layers[layerId].source).toBe(before.layers[layerId].source);
    expect(store().layers[layerId].operations).toBe(before.layers[layerId].operations);
    expect(store().history).toBe(before.history);
    expect(bitmap.close).not.toHaveBeenCalled();
  });

  /**
   * The refused publication is logged as an error only when the payload is not
   * reference-identical to the stored record, and that half of the guard is not
   * reachable today. `layersDifferOnlyByPresentation`
   * (`layer-presentation.ts:96-112`) returns `true` for a payload whose layer
   * records ARE the stored objects — its `previous === candidate` short-circuit
   * at `:106` — so an identity-identical payload is published, never refused,
   * and the quiet branch in `StoreContext.tsx` never runs.
   *
   * That is recorded rather than tested: a test for the quiet branch would have
   * to dispatch a payload the guard accepts, so it would pass before and after
   * the change and prove nothing. What is reachable, and pinned below, is the
   * refusal of a payload that moves durable layer state.
   */

  it('refuses a payload that also changes durable layer state, naming the offending ids', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), {
      [layerId]: layerWithCanvas(layerId, null),
      'layer-2': layerWithCanvas('layer-2', null),
    });
    const before = store().layers[layerId];
    const secondName = store().layers['layer-2'].name;

    act(() => {
      store().publishRuntimePresentation({
        [layerId]: { ...before, pos: { x: 99, y: 0, width: 100, height: 80 } },
        'layer-2': { ...store().layers['layer-2'], name: 'renamed' },
      });
    });

    expect(store().layers[layerId]).toBe(before);
    expect(store().layers['layer-2'].name).toBe(secondName);
    // A publication that moves durable layer state loses a user edit, so it is
    // reported rather than discarded: the message names the invariant and the
    // layers that broke it.
    expect(consoleError).toHaveBeenCalledTimes(1);
    const [message] = consoleError.mock.calls[0];
    expect(String(message)).toContain('PUBLISH_RUNTIME_PRESENTATION');
    expect(String(message)).toContain('layer-1, layer-2');
  });

  it('refuses a payload that rewrites a recorded tool edit', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store, dispatch } = renderWithProbe();
    const base = layerWithCanvas(layerId, null);
    act(() => {
      dispatch()({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'doc-ops',
          history: [
            baselineItem({ [layerId]: base }, 'baseline'),
            { id: 'edit-1', actionName: TOOL_ACTION, layerId, args: { toolName: 'blur', radius: 4 } },
          ],
          historyIndex: 1,
          updates: { layers: { [layerId]: base }, totalSize: initialSize, documentFrame: defaultFrame },
        },
      });
    });
    const before = store().layers[layerId];

    act(() => {
      store().publishRuntimePresentation({
        [layerId]: {
          ...before,
          operations: [{ id: 'op-1', args: { toolName: 'blur', radius: 9 }, enabled: true }],
        },
      });
    });

    expect(store().layers[layerId]).toBe(before);
    expect(store().layers[layerId].operations).toEqual([]);
  });

  it('accepts a payload that differs only by identity affine operations, publishing stored record with caches', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, null) });
    const before = store().layers[layerId];
    const identityAffineOp = {
      id: 'identity-affine',
      kind: 'affine-transform' as const,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      enabled: true,
    };
    const stagedCanvas = canvas();
    const payloadLayer = { ...before, operations: [identityAffineOp], tmpCanvas: stagedCanvas };

    act(() => {
      store().publishRuntimePresentation({ [layerId]: payloadLayer });
    });

    // Publication accepted: no error logged.
    expect(consoleError).not.toHaveBeenCalled();
    // Stored record is published with the cache but without the identity operation.
    const after = store().layers[layerId];
    expect(after.tmpCanvas).toBe(stagedCanvas);
    expect(after.operations).toEqual([]);
    // Other durable fields unchanged.
    expect(after.pos).toEqual(before.pos);
    expect(after.source).toBe(before.source);
  });

  it('refuses a payload with a non-identity affine operation', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layerWithCanvas(layerId, null) });
    const before = store().layers[layerId];
    const nonIdentityAffineOp = {
      id: 'scale-affine',
      kind: 'affine-transform' as const,
      transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
      enabled: true,
    };
    const payloadLayer = { ...before, operations: [nonIdentityAffineOp] };

    act(() => {
      store().publishRuntimePresentation({ [layerId]: payloadLayer });
    });

    // Publication refused: error logged.
    expect(consoleError).toHaveBeenCalledTimes(1);
    const [message] = consoleError.mock.calls[0];
    expect(String(message)).toContain('PUBLISH_RUNTIME_PRESENTATION');
    expect(String(message)).toContain('layer-1');
    // Stored record unchanged.
    expect(store().layers[layerId]).toBe(before);
  });
});

describe('renderSelector contract', () => {
  type LeaseProbe = {
    store: ReturnType<typeof renderWithProbe>['store'];
    dispatch: ReturnType<typeof renderWithProbe>['dispatch'];
    materializedBitmap: BitmapSource;
    releaseMaterialized: ReturnType<typeof vi.fn>;
    layer: Layer;
  };

  /**
   * Sets up a durable navigation publication whose composite carries a
   * materialized bitmap. The publication sets tmpCanvas on the layer record
   * to the materialized bitmap and registers releaseMaterialized as the lease
   * release callback via trackPublishedLease. Both new tests share this setup.
   */
  async function publishDurableWithLease(leaseKey: string): Promise<LeaseProbe> {
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const sourceBitmap = createMockImageBitmap(pos.width, pos.height);
    const layer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      bitmap: sourceBitmap,
      source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
    };
    const materializedBitmap = createMockImageBitmap(pos.width, pos.height);
    const releaseMaterialized = vi.fn();
    const materialized: MaterializedLayer = {
      layerId,
      bitmap: materializedBitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: leaseKey,
        bitmap: materializedBitmap,
        byteSize: pos.width * pos.height * 4,
        metadata: pos,
        release: releaseMaterialized,
      },
    };
    const layers = { [layerId]: materialized };
    const releaseDetached = vi.fn(() => releaseMaterialized());
    const composite: DurableComposite = {
      bitmap: materializedBitmap,
      frame: defaultFrame,
      layers,
      takeLayers: () => ({ layers, release: releaseDetached }),
      release: vi.fn(),
    };
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composite);

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(outcome?.status).toBe('durable');
    expect(store().layers[layerId].tmpCanvas).toBe(materializedBitmap);
    expect(store().durableRenderProjection).not.toBeNull();
    expect(releaseMaterialized).not.toHaveBeenCalled();

    return { store, dispatch, materializedBitmap, releaseMaterialized, layer };
  }

  function rasterLayer(id = layerId, pos = { x: 0, y: 0, width: 100, height: 80 }): Layer {
    const bitmap = createMockImageBitmap(pos.width, pos.height);
    // These publication tests use a bitmap cache on an eligible blank source;
    // imported image ownership is covered by history-presentation-authority.
    const source = { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos };
    return { ...createMockLayer({ id, pos }), bitmap, source };
  }

  function legacyToolLayer(id = layerId, pos = { x: 0, y: 0, width: 100, height: 80 }): Layer {
    return {
      ...createMockLayer({ id, pos }),
      source: { kind: 'tool', args: { toolName: 'pen' } as never, pos, isBedrock: false },
    };
  }

  function textLayerSource(text: string, pos = { x: 0, y: 0, width: 100, height: 80 }): ToolLayerSource {
    return {
      kind: 'tool',
      args: {
        toolName: 'text',
        text,
        angle: 0,
        fontSize: 24,
        lineHeight: 1.1,
        rect: { x1: 0, y1: 0, x2: 60, y2: 30 },
        bold: false,
        italic: false,
        fontFamily: 'Arial',
        color: '#000000',
        align: 'left',
      } as ToolArgs,
      pos,
      isBedrock: false,
    };
  }

  function makeComposite(id = layerId, pos = { x: 0, y: 0, width: 100, height: 80 }): DurableComposite {
    const compositeBitmap = createMockImageBitmap(pos.width, pos.height);
    const materializedBitmap = createMockImageBitmap(pos.width, pos.height);
    let materializedReleased = false;
    const releaseMaterialized = vi.fn(() => {
      if (materializedReleased) return;
      materializedReleased = true;
      materializedBitmap.close();
    });
    const materialized: MaterializedLayer = {
      layerId: id,
      bitmap: materializedBitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: 'render-selector-test',
        bitmap: materializedBitmap,
        byteSize: pos.width * pos.height * 4,
        metadata: pos,
        release: releaseMaterialized,
      },
    };
    const layers = { [id]: materialized };
    let compositeReleased = false;
    let layersDetached = false;
    let layersReleased = false;
    const releaseLayers = () => {
      if (layersReleased) return;
      layersReleased = true;
      releaseMaterialized();
    };
    const releaseDetached = vi.fn(releaseLayers);
    const takeLayers = vi.fn(() => {
      layersDetached = true;
      return { layers, release: releaseDetached };
    });
    const releaseComposite = vi.fn(() => {
      if (compositeReleased) return;
      compositeReleased = true;
      compositeBitmap.close();
      if (!layersDetached) releaseLayers();
    });
    return {
      bitmap: compositeBitmap,
      frame: defaultFrame,
      layers,
      takeLayers,
      release: releaseComposite,
    };
  }

  it('enters pending on APPLY_HISTORY_REPLAY, preserving the prior canvas authority', () => {
    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    expect(store().renderSelector.source).toBe('legacy');

    replayTo(dispatch(), { [layerId]: layer }, {});

    const pending = store().renderSelector;
    expect(pending.source).toBe('pending');
    expect(pending.documentId).toBe(store().documentId);
    expect(pending.documentRevision).toBe(store().documentRevision);
    expect(pending.branchRevision).toBe(store().branchRevision);
    expect(pending.historyCursor).toBe(store().historyIndex);
    expect(pending.frame).toEqual(store().documentFrame);
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durablePresentation.status).toBe('unpublished');
  });

  it('selects legacy on an explicit legacy fallback, clearing projection', async () => {
    const layer = rasterLayer();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockRejectedValue(
      new durableCompositor.DurableCompositionRefusal('renderer-incompatible', 'renderer refused')
    );

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});
    expect(store().renderSelector.source).toBe('pending');

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'renderer-incompatible' });
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().renderSelector.frame).toEqual(store().documentFrame);
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durablePresentation.status).toBe('legacy-fallback');
  });

  it('selects durable when the durable cursor differs from the legacy cursor', async () => {
    const layer = rasterLayer();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(makeComposite());

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome).toMatchObject({ status: 'durable', cursor: -1 });
    expect(store().renderSelector.source).toBe('durable');
    expect(store().renderSelector.historyCursor).toBe(store().historyIndex);
    expect(store().durablePresentation).toMatchObject({ status: 'durable', cursor: -1 });
    expect(store().durableRenderProjection?.historyCursor).toBe(-1);
  });

  it('keeps legacy authority for a document containing an unsupported source', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const layer = legacyToolLayer();
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(compose).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'unsupported-source', cursor: -1 });
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toEqual({
      status: 'legacy-fallback',
      cursor: -1,
      reason: 'unsupported-source',
    });
    expect(store().durableRenderProjection).toBeNull();
  });

  it('keeps legacy visible while a logical append is composed, then promotes durable presentation', async () => {
    const layer = rasterLayer();
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(makeComposite());

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    await act(async () => {
      await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(store().renderSelector.source).toBe('durable');
    expect(store().durableRenderProjection).not.toBeNull();

    const updatedLayer = { ...layer, opacity: 0.5 };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: updatedLayer } },
          historyItem: {
            id: 'opacity-edit',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });

    expect(store().historyIndex).toBe(1);
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durablePresentation).toEqual({ status: 'unpublished', cursor: null, reason: null });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().renderSelector.source).toBe('durable');
    expect(store().durablePresentation.status).toBe('durable');
    expect(store().durablePresentation.cursor).toBe(store().durableDocument?.cursor);
    expect(store().durableRenderProjection).not.toBeNull();
  });

  it('background-publishes a durable reorder without entering pending', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(makeComposite());

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });

    act(() => {
      dispatch()({
        type: 'REORDER_LAYERS',
        payload: { layerToMoveId: layerId, afterWhichLayerId: null },
      });
    });

    expect(store().renderSelector.source).toBe('legacy');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().renderSelector.source).toBe('durable');
    expect(store().durablePresentation.status).toBe('durable');
  });

  it('keeps an unsupported legacy-tool append on the complete legacy presentation path', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const { store, dispatch } = renderWithProbe();
    const layer = legacyToolLayer();
    replaceDocument(dispatch(), { [layerId]: layer });

    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: { ...layer, opacity: 0.5 } } },
          historyItem: {
            id: 'legacy-tool-opacity-edit',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(compose).not.toHaveBeenCalled();
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toEqual({
      status: 'legacy-fallback',
      cursor: store().durableDocument?.cursor,
      reason: 'unsupported-source',
    });
    expect(store().durableRenderProjection).toBeNull();
  });

  for (const actionName of [
    NEW_LAYER_ACTION,
    MERGE_ACTION,
    REPLACE_LAYER_SOURCE_ACTION,
    SET_DOCUMENT_FRAME_ACTION,
  ] as const) {
    it(`does not background-compose a ${actionName} append`, async () => {
      const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
      const { store, dispatch, unmount } = renderWithProbe();
      const layer = rasterLayer();
      replaceDocument(dispatch(), { [layerId]: layer });

      act(() => {
        dispatch()({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { [layerId]: layer } },
            historyItem: { id: `${actionName}-append`, actionName, layerId },
          },
        });
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(compose).not.toHaveBeenCalled();
      expect(store().renderSelector.source).toBe('legacy');
      expect(store().durablePresentation.status).toBe('unpublished');
      unmount();
    });
  }

  it('appends a typed text replacement while keeping its presentation on the legacy selector', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const oldSource = textLayerSource('Before', pos);
    const nextSource = textLayerSource('After', pos);
    const oldCanvas = canvas(pos.width, pos.height);
    const nextCanvas = canvas(pos.width, pos.height);
    const oldLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      source: oldSource,
      bitmap: null,
      tmpCanvas: oldCanvas,
    };
    const nextLayer: Layer = { ...oldLayer, source: nextSource, bitmap: null, tmpCanvas: nextCanvas };
    const { store, dispatch, unmount } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: oldLayer });
    const legacyBaselineId = store().history[0]?.id;
    expect(legacyBaselineId).toBeDefined();
    expect(store().durableStatus).toBe('current');
    compose.mockClear();

    const replacementItem: HistoryItem = {
      id: 'typed-text-replacement',
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId,
      args: { source: nextSource },
    };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: { updates: { layers: { [layerId]: nextLayer } }, historyItem: replacementItem },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const durableEntry = store().durableDocument?.history.at(-1);
    if (durableEntry?.operation.kind !== 'replace-layer-source') {
      throw new Error('typed replacement did not publish a durable replace-layer-source entry');
    }
    expect(durableEntry.operation.source.kind).toBe('text');
    expect(durableEntry.operation.source.args.text).toBe('After');
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([replacementItem.id]);
    expect(store().durableDocument?.cursor).toBe(0);
    expect(store().historyIndex).toBe(1);
    expect(store().history.map((entry) => entry.id)).toEqual([legacyBaselineId, replacementItem.id]);
    expect(store().durableStatus).toBe('current');
    expect(store().history.at(-1)?.args).toEqual({ source: nextSource });
    expect(store().history.at(-1)?.args).not.toHaveProperty('bitmap');
    expect(store().history.at(-1)?.args).not.toHaveProperty('tmpCanvas');
    expect(store().layers[layerId].source).toEqual(nextSource);
    expect(store().layers[layerId].tmpCanvas).toBe(nextCanvas);
    expect(store().layers[layerId].tmpCanvas).not.toBe(oldCanvas);
    expect(store().layers[layerId].bitmap).toBeNull();
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toEqual({ status: 'unpublished', cursor: null, reason: null });
    expect(store().durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();

    replayHistoryTo(dispatch(), { [layerId]: nextLayer }, store().history, store().deletedLayers, store().historyIndex);
    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(outcome).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: 0,
    });
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: 0,
    });
    expect(store().durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();
    unmount();
  });

  it('truncates an undone typed text replacement when a new replacement is committed', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const originalSource = textLayerSource('Before', pos);
    const firstReplacementSource = textLayerSource('First', pos);
    const secondReplacementSource = textLayerSource('Second', pos);
    const originalCanvas = canvas(pos.width, pos.height);
    const firstReplacementCanvas = canvas(pos.width, pos.height);
    const secondReplacementCanvas = canvas(pos.width, pos.height);
    const originalLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      source: originalSource,
      bitmap: null,
      tmpCanvas: originalCanvas,
    };
    const firstReplacementLayer: Layer = {
      ...originalLayer,
      source: firstReplacementSource,
      bitmap: null,
      tmpCanvas: firstReplacementCanvas,
    };
    const { store, dispatch, unmount } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: originalLayer });
    const baselineHistoryId = store().history[0]?.id;
    expect(baselineHistoryId).toBeDefined();
    compose.mockClear();

    const firstReplacementItem: HistoryItem = {
      id: 'typed-text-replacement-first',
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId,
      args: { source: firstReplacementSource },
    };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: firstReplacementLayer } },
          historyItem: firstReplacementItem,
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Legacy history counts the opening baseline; durable history stores only operations.
    expect(store().historyIndex).toBe(1);
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([firstReplacementItem.id]);
    expect(store().durableDocument?.cursor).toBe(0);

    replayHistoryTo(dispatch(), { [layerId]: originalLayer }, store().history, store().deletedLayers, 0);
    expect(store().historyIndex).toBe(0);
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([firstReplacementItem.id]);
    expect(store().durableDocument?.cursor).toBe(-1);

    const secondReplacementItem: HistoryItem = {
      id: 'typed-text-replacement-second',
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId,
      args: { source: secondReplacementSource },
    };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: {
              [layerId]: {
                ...originalLayer,
                source: secondReplacementSource,
                tmpCanvas: secondReplacementCanvas,
              },
            },
          },
          historyItem: secondReplacementItem,
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().history.map((entry) => entry.id)).toEqual([baselineHistoryId, secondReplacementItem.id]);
    expect(store().historyIndex).toBe(1);
    expect(store().history.at(-1)?.args).toEqual({ source: secondReplacementSource });
    expect(store().history.at(-1)?.args).not.toHaveProperty('tmpCanvas');
    expect(store().history.at(-1)?.args).not.toHaveProperty('bitmap');
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([secondReplacementItem.id]);
    expect(store().durableDocument?.history.at(-1)?.operation).toMatchObject({
      kind: 'replace-layer-source',
      source: { kind: 'text', args: { text: 'Second' } },
    });
    expect(store().durableDocument?.cursor).toBe(0);
    expect(store().durableStatus).toBe('current');
    expect(store().layers[layerId].source).toEqual(secondReplacementSource);
    expect(store().layers[layerId].tmpCanvas).toBe(secondReplacementCanvas);
    expect(store().layers[layerId].tmpCanvas).not.toBe(originalCanvas);
    expect(store().layers[layerId].tmpCanvas).not.toBe(firstReplacementCanvas);
    expect(store().layers[layerId].bitmap).toBeNull();
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toEqual({ status: 'unpublished', cursor: null, reason: null });
    expect(compose).not.toHaveBeenCalled();
    unmount();
  });

  it('uses renderer-incompatible fallback when a disabled text replacement leaves an unsupported baseline', async () => {
    const composite = makeComposite();
    const releaseComposite = vi.spyOn(composite, 'release');
    const closeCompositeBitmap = vi.spyOn(composite.bitmap as ImageBitmap, 'close');
    const materialized = composite.layers[layerId];
    if (!materialized) throw new Error('the mocked text presentation layer is missing');
    expect(composite.bitmap).not.toBe(materialized.bitmap);
    const closeMaterializedBitmap = vi.spyOn(materialized.bitmap as ImageBitmap, 'close');
    const releaseMaterializedLayer = vi.spyOn(materialized.lease, 'release');
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async (replay) => {
      // StoreContext must compose the replay output after the disabled source edit
      // is skipped, leaving the baseline text source in place.
      expect(replay.layers[layerId]?.snapshot.source).toMatchObject({
        kind: 'text',
        args: expect.objectContaining({ text: 'Before' }),
      });
      return composite;
    });
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const source = textLayerSource('Before', pos);
    const layer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      source,
      bitmap: null,
      tmpCanvas: canvas(pos.width, pos.height),
    };
    const replacementItem: HistoryItem = {
      id: 'disabled-text-replacement',
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId,
      args: { source: textLayerSource('After', pos) },
      disabled: true,
    };
    const { store, dispatch, unmount } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    const entries = [...store().history, replacementItem];
    replayHistoryTo(dispatch(), { [layerId]: layer }, entries, {}, 1);
    const durableHistoryIdsBeforePublish = store().durableDocument?.history.map((entry) => entry.id);
    const durableCursorBeforePublish = store().durableDocument?.cursor;
    expect(store().history.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
    expect(store().historyIndex).toBe(1);
    expect(store().durableDocument?.history.at(-1)).toMatchObject({
      id: replacementItem.id,
      enabled: false,
      operation: { kind: 'replace-layer-source' },
    });
    // The legacy cursor includes the opening baseline row; the durable cursor indexes
    // only its converted operation rows, so this disabled replacement maps to 0.
    expect(durableCursorBeforePublish).toBe(0);

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'renderer-incompatible', cursor: 0 });
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'renderer-incompatible',
      detail: expect.stringContaining('source kind text is unsupported'),
    });
    expect(store().history.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
    expect(store().historyIndex).toBe(1);
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual(durableHistoryIdsBeforePublish);
    expect(store().durableDocument?.cursor).toBe(durableCursorBeforePublish);
    expect(store().durablePresentation.cursor).toBe(0);
    expect(compose).toHaveBeenCalledTimes(1);
    expect(composite.takeLayers).toHaveBeenCalledOnce();
    expect(releaseComposite).toHaveBeenCalledOnce();
    expect(releaseMaterializedLayer).toHaveBeenCalledOnce();
    expect(closeCompositeBitmap).toHaveBeenCalledOnce();
    expect(closeMaterializedBitmap).toHaveBeenCalledOnce();
    unmount();
  });

  it('keeps a disabled-row cursor behind the ownership gate when its prefix contains a typed replacement', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const originalSource = textLayerSource('Before', pos);
    const activeSource = textLayerSource('Middle', pos);
    const disabledSource = textLayerSource('After', pos);
    const originalLayer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      source: originalSource,
      bitmap: null,
      tmpCanvas: canvas(pos.width, pos.height),
    };
    const activeLayer: Layer = {
      ...originalLayer,
      source: activeSource,
      tmpCanvas: canvas(pos.width, pos.height),
    };
    const entries: HistoryItem[] = [
      baselineItem({ [layerId]: originalLayer }),
      {
        id: 'active-typed-text-replacement',
        actionName: REPLACE_LAYER_SOURCE_ACTION,
        layerId,
        args: { source: activeSource },
      },
      {
        id: 'disabled-typed-text-replacement',
        actionName: REPLACE_LAYER_SOURCE_ACTION,
        layerId,
        args: { source: disabledSource },
        disabled: true,
      },
    ];
    const { store, dispatch, unmount } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: originalLayer });

    replayHistoryTo(dispatch(), { [layerId]: activeLayer }, entries, {}, 2);
    expect(store().historyIndex).toBe(2);
    const activeRuntimeLayer = store().layers[layerId];
    expect(activeRuntimeLayer.tmpCanvas).toBe(activeLayer.tmpCanvas);
    expect(activeRuntimeLayer.bitmap).toBe(activeLayer.bitmap);
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([
      'active-typed-text-replacement',
      'disabled-typed-text-replacement',
    ]);
    expect(store().durableDocument?.history.map((entry) => entry.enabled)).toEqual([true, false]);
    expect(store().durableDocument?.cursor).toBe(1);

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'ownership-unproven', cursor: 1 });
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: 1,
    });
    expect(store().layers[layerId].tmpCanvas).toBe(activeRuntimeLayer.tmpCanvas);
    expect(store().layers[layerId].bitmap).toBe(activeRuntimeLayer.bitmap);
    expect(store().durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();

    replayHistoryTo(dispatch(), { [layerId]: activeLayer }, entries, {}, 1);
    expect(store().historyIndex).toBe(1);
    expect(store().durableDocument?.history.map((entry) => entry.id)).toEqual([
      'active-typed-text-replacement',
      'disabled-typed-text-replacement',
    ]);
    expect(store().durableDocument?.cursor).toBe(0);
    outcome = undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'ownership-unproven', cursor: 0 });
    expect(store().durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: 0,
    });
    expect(store().layers[layerId].tmpCanvas).toBe(activeLayer.tmpCanvas);
    expect(store().layers[layerId].bitmap).toBe(activeLayer.bitmap);
    expect(compose).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps rotated crops on the legacy selector until the frame-parity gate is explicit', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const { store, dispatch, unmount } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    compose.mockClear();

    const nextFrame = { x: 30, y: 25, width: 220, height: 170 };
    const transform = rotationAffineAroundPoint(-Math.PI / 5, {
      x: nextFrame.x + nextFrame.width / 2,
      y: nextFrame.y + nextFrame.height / 2,
    });
    const localTransform = documentAffineToLayerLocal(transform, layer.pos);
    const localBounds = getAffineBounds(localTransform, { width: layer.pos.width, height: layer.pos.height });
    const transformedLayer = {
      ...layer,
      operations: [...layer.operations, createAffineLayerOperation(localTransform, 'rotated-crop:layer-1')],
    };

    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            documentFrame: nextFrame,
            layers: { [layerId]: transformedLayer },
          },
          historyItem: {
            id: 'rotated-crop',
            actionName: SET_DOCUMENT_FRAME_ACTION,
            layerId: 'document',
            args: { previousFrame: defaultFrame, nextFrame, transform },
          },
        },
      });
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(compose).not.toHaveBeenCalled();
    expect(store().documentFrame).toEqual(nextFrame);
    expect(transformedLayer.pos).toEqual(layer.pos);
    expect(localBounds.width).toBeGreaterThan(0);
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation.status).toBe('unpublished');
    expect(store().durableDocument!.history.at(-1)?.operation).toMatchObject({
      kind: 'transform-document',
      previous: defaultFrame,
      next: nextFrame,
      transform,
    });
    unmount();
  });

  it('does not enter pending while append composition is in flight, preserving preview interleaving', async () => {
    let resolveComposition!: (composite: DurableComposite) => void;
    const composition = new Promise<DurableComposite>((resolve) => {
      resolveComposition = resolve;
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument')
      .mockResolvedValueOnce(makeComposite())
      .mockReturnValue(composition);

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});
    await act(async () => {
      await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    const updatedLayer = { ...layer, opacity: 0.5 };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: updatedLayer } },
          historyItem: {
            id: 'opacity-edit',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });

    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation.status).toBe('unpublished');

    const preview = { ...updatedLayer, tmpCanvas: canvas() };
    store().previewLayers.current = { [layerId]: { layer: preview } };
    expect(store().previewLayers.current[layerId]?.layer.tmpCanvas).toBe(preview.tmpCanvas);

    await act(async () => {
      resolveComposition(makeComposite());
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().renderSelector.source).toBe('durable');
    expect(store().previewLayers.current[layerId]?.layer.tmpCanvas).toBe(preview.tmpCanvas);
  });

  it('does not publish a stale background append composition after a newer state change', async () => {
    let resolveComposition!: (composite: DurableComposite) => void;
    const composition = new Promise<DurableComposite>((resolve) => {
      resolveComposition = resolve;
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument')
      .mockResolvedValueOnce(makeComposite())
      .mockReturnValue(composition);

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});
    await act(async () => {
      await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: { ...layer, opacity: 0.5 } } },
          historyItem: {
            id: 'opacity-edit',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });
    expect(store().renderSelector.source).toBe('legacy');

    act(() => {
      dispatch()({ type: 'SET_SIZE', payload: { width: 500, height: 400 } });
    });
    const selectorAfterSize = store().renderSelector;

    await act(async () => {
      resolveComposition(makeComposite());
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().renderSelector).toBe(selectorAfterSize);
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durableStatus).toBe('stale');
  });

  it('rejects an older background append when a newer append commits', async () => {
    let resolveFirst!: (composite: DurableComposite) => void;
    const firstComposition = new Promise<DurableComposite>((resolve) => {
      resolveFirst = resolve;
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument')
      .mockResolvedValueOnce(makeComposite())
      .mockReturnValueOnce(firstComposition)
      .mockResolvedValueOnce(makeComposite());

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});
    await act(async () => {
      await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    for (const [id, opacity] of [
      ['first-opacity-edit', 0.5],
      ['second-opacity-edit', 0.75],
    ] as const) {
      act(() => {
        dispatch()({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { [layerId]: { ...layer, opacity } } },
            historyItem: {
              id,
              actionName: SET_LAYER_OPACITY_ACTION,
              layerId,
              args: { opacity },
            },
          },
        });
      });
    }

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      resolveFirst(makeComposite());
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store().historyIndex).toBe(2);
    expect(store().renderSelector.source).toBe('durable');
    expect(store().durablePresentation.status).toBe('durable');
    expect(store().durablePresentation.cursor).toBe(store().durableDocument?.cursor);
  });

  it('rejects a navigation publication when the selector is legacy rather than pending', async () => {
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(makeComposite());

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    await act(async () => {
      await Promise.resolve();
    });
    expect(store().renderSelector.source).toBe('legacy');

    const before = store().layers;
    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome?.status).toBe('stale');
    expect(store().layers).toBe(before);
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation.status).toBe('unpublished');
    expect(store().durableRenderProjection).toBeNull();
  });

  it('cannot change the selector when a publication is stale', async () => {
    const layer = rasterLayer();
    const composite = makeComposite();
    let resolveComposition!: () => void;
    const composition = new Promise<void>((resolve) => {
      resolveComposition = resolve;
    });
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => {
      await composition;
      return composite;
    });

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});
    expect(store().renderSelector.source).toBe('pending');

    const publication = store().publishDurableNavigationPresentation();
    expect(store().renderSelector.source).toBe('pending');

    act(() => {
      dispatch()({ type: 'SET_SIZE', payload: { width: 500, height: 400 } });
    });
    const selectorAfterSize = store().renderSelector;
    expect(selectorAfterSize.source).toBe('legacy');

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      resolveComposition();
      outcome = await publication;
      await Promise.resolve();
    });

    expect(outcome?.status).toBe('stale');
    expect(store().renderSelector).toBe(selectorAfterSize);
    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durablePresentation.status).toBe('unpublished');
    expect(store().durableRenderProjection).toBeNull();
    expect(store().durableStatus).toBe('stale');
  });

  it('rejects a durable publication superseded by a newer replay at the same cursor', async () => {
    let resolveComposition!: (composite: DurableComposite) => void;
    const composition = new Promise<DurableComposite>((resolve) => {
      resolveComposition = resolve;
    });
    const composite = makeComposite();
    const takeLayers = vi.spyOn(composite, 'takeLayers');
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockReturnValue(composition);

    const { store, dispatch } = renderWithProbe();
    const layer = rasterLayer();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    let olderAttempt = 0;
    let newerAttempt = 0;
    let publication!: Promise<DurableNavigationPresentationOutcome>;
    act(() => {
      olderAttempt = store().beginHistoryReplayPresentation(store().documentId, store().documentRevision);
      publication = store().publishDurableNavigationPresentation(olderAttempt);
    });
    act(() => {
      newerAttempt = store().beginHistoryReplayPresentation(store().documentId, store().documentRevision);
    });

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      resolveComposition(composite);
      outcome = await publication;
      await Promise.resolve();
    });

    expect(newerAttempt).toBeGreaterThan(olderAttempt);
    expect(outcome).toEqual({ status: 'stale', reason: 'stale', cursor: -1 });
    expect(takeLayers).not.toHaveBeenCalled();
    expect(composite.release).toHaveBeenCalledTimes(1);
    expect(store().layers[layerId].tmpCanvas).toBeNull();
    expect(store().renderSelector.source).toBe('pending');
    expect(store().durableRenderProjection).toBeNull();

    act(() => {
      store().cancelHistoryReplayPresentation(newerAttempt);
    });
  });

  it('scopes pending replay ownership to the document identity and revision that started it', () => {
    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), {}, 'doc-1');

    const firstDocumentRevision = store().documentRevision;
    const attemptId = store().beginHistoryReplayPresentation(store().documentId, firstDocumentRevision);
    expect(store().hasPendingHistoryReplayPresentation('doc-1', firstDocumentRevision)).toBe(true);

    // Replacing a document can preserve its ID. The revision is the generation
    // that distinguishes the replacement from the pending replay's owner.
    replaceDocument(dispatch(), {}, 'doc-1');
    const replacementDocumentRevision = store().documentRevision;

    expect(replacementDocumentRevision).toBeGreaterThan(firstDocumentRevision);
    expect(store().hasPendingHistoryReplayPresentation('doc-1', firstDocumentRevision)).toBe(true);
    expect(store().hasPendingHistoryReplayPresentation('doc-1', replacementDocumentRevision)).toBe(false);
    store().cancelHistoryReplayPresentation(attemptId);
    expect(store().hasPendingHistoryReplayPresentation('doc-1', firstDocumentRevision)).toBe(false);
  });

  it('retains a published projection lease until its document exits', async () => {
    const pos = { x: 0, y: 0, width: 100, height: 80 };
    const sourceBitmap = createMockImageBitmap(pos.width, pos.height);
    const layer: Layer = {
      ...createMockLayer({ id: layerId, pos }),
      bitmap: sourceBitmap,
      source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
    };
    const materializedBitmap = createMockImageBitmap(pos.width, pos.height);
    const releaseMaterialized = vi.fn();
    const materialized: MaterializedLayer = {
      layerId,
      bitmap: materializedBitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: 'published-projection-retirement',
        bitmap: materializedBitmap,
        byteSize: pos.width * pos.height * 4,
        metadata: pos,
        release: releaseMaterialized,
      },
    };
    const layers = { [layerId]: materialized };
    const releaseDetached = vi.fn(() => releaseMaterialized());
    const composite: DurableComposite = {
      bitmap: materializedBitmap,
      frame: defaultFrame,
      layers,
      takeLayers: () => ({ layers, release: releaseDetached }),
      release: vi.fn(),
    };
    vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composite);

    const { store, dispatch } = renderWithProbe();
    replaceDocument(dispatch(), { [layerId]: layer });
    replayTo(dispatch(), { [layerId]: layer }, {});

    let outcome: DurableNavigationPresentationOutcome | undefined;
    await act(async () => {
      outcome = await store().publishDurableNavigationPresentation();
      await Promise.resolve();
    });

    expect(outcome?.status).toBe('durable');
    expect(store().durableRenderProjection?.layers[layerId].bitmap).toBe(materializedBitmap);
    expect(store().durableRenderProjection?.layers[layerId].tmpCanvas).toBeNull();
    expect(releaseMaterialized).not.toHaveBeenCalled();

    replaceDocument(dispatch(), { [layerId]: layer }, 'doc-2');
    await act(async () => {
      await Promise.resolve();
    });

    expect(store().documentId).toBe('doc-2');
    expect(store().durableRenderProjection).toBeNull();
    expect(releaseMaterialized).toHaveBeenCalledOnce();
  });

  it('keeps a projection lease live after a presentation-only commit, because tmpCanvas survives in the layer record', async () => {
    // HANDOFF §63 invariant: every presentation bitmap borrowed by the AssetRegistry
    // is represented by the layer/history liveness set BEFORE retireUnreferenced
    // can close it. The projection clears on a logical append, but if the layer
    // record that the commit carries still names the bitmap via tmpCanvas, the
    // walk in collectLivePresentationBitmaps must keep the lease from firing.
    const { store, dispatch, materializedBitmap, releaseMaterialized } = await publishDurableWithLease(
      'commit-preserves-tmp-canvas-lease'
    );

    // A presentation-only commit (SET_LAYER_OPACITY_ACTION) preserves tmpCanvas
    // in the updated layer record. The projection is cleared, but the bitmap
    // survives via layer.tmpCanvas in the liveness walk.
    const updatedLayer = { ...store().layers[layerId], opacity: 0.5 };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: updatedLayer } },
          historyItem: {
            id: 'opacity-edit',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });

    expect(store().renderSelector.source).toBe('legacy');
    expect(store().durableRenderProjection).toBeNull();
    expect(store().layers[layerId].tmpCanvas).toBe(materializedBitmap);
    // The lease must NOT fire: tmpCanvas still names the bitmap in the live set.
    expect(releaseMaterialized).not.toHaveBeenCalled();
  });

  it('releases a projection lease after a commit that drops tmpCanvas from the layer record', async () => {
    const { store, dispatch, releaseMaterialized } = await publishDurableWithLease('commit-drops-tmp-canvas-lease');

    // A commit that explicitly nulls tmpCanvas removes the bitmap from the live set;
    // the projection is already cleared, so retirement must fire the lease.
    const updatedLayer = { ...store().layers[layerId], opacity: 0.5, tmpCanvas: null };
    act(() => {
      dispatch()({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: updatedLayer } },
          historyItem: {
            id: 'opacity-edit-2',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.5 },
          },
        },
      });
    });

    expect(store().durableRenderProjection).toBeNull();
    expect(store().layers[layerId].tmpCanvas).toBeNull();
    expect(releaseMaterialized).toHaveBeenCalledOnce();
  });
});
