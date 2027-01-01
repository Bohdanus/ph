import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { DeferredAssetSettlement, DurableConversionAttempt } from '../history-adapter.ts';
import { createDurableDocument } from '../history-adapter.ts';
import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const { convertLegacyHistorySafelyMock } = vi.hoisted(() => ({
  convertLegacyHistorySafelyMock: vi.fn(),
}));

// Keep every real export and only force the conversion itself to fail, so the
// store's fail-closed boundary is exercised without stubbing the whole adapter.
vi.mock('../history-adapter.ts', async (importActual) => {
  const actual = await importActual<typeof import('../history-adapter.ts')>();
  return { ...actual, convertLegacyHistorySafely: convertLegacyHistorySafelyMock };
});

const layerId = 'layer-1';
const initialSize = { width: 400, height: 300 };
const defaultFrame = { x: 0, y: 0, width: 400, height: 300 };

function createBlankLayer(id = layerId): Layer {
  const pos = { x: 0, y: 0, width: 100, height: 80 };
  return {
    id,
    name: 'Layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
    operations: [],
  };
}

function baselineItem(id = 'baseline'): HistoryItem {
  return {
    id,
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: {
      layers: { [layerId]: createBlankLayer() },
      size: initialSize,
      frame: defaultFrame,
    },
  };
}

function toolItem(id: string, toolName: string, args: Record<string, unknown> = {}): HistoryItem {
  return { id, actionName: TOOL_ACTION, layerId, args: { toolName, ...args } };
}

function createStoreProbe() {
  const probeRef: { current: { store: StoreData; dispatch: StoreDispatch } | null } = { current: null };
  const Probe = () => {
    const [store, dispatch] = useStore();
    useEffect(() => {
      probeRef.current = { store, dispatch };
    }, [store, dispatch]);
    return null;
  };
  return {
    Probe,
    getProbe: () => {
      if (!probeRef.current) throw new Error('Probe not rendered');
      return probeRef.current;
    },
    store: () => probeRef.current?.store as StoreData,
    dispatch: () => probeRef.current?.dispatch as StoreDispatch,
  };
}

function renderWithProbe() {
  const { Probe, getProbe } = createStoreProbe();
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  return { getProbe, dispatch: () => getProbe().dispatch, store: () => getProbe().store };
}

function currentAttempt(documentId = 'mock-durable-doc'): DurableConversionAttempt {
  const document = createDurableDocument({
    documentId,
    documentRevision: 0,
    branchRevision: 0,
    durableRevision: 1,
    cursor: -1,
    baseline: {
      frame: defaultFrame,
      layers: [],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: null,
    },
    history: [],
  });
  return { status: 'current', document, diagnostics: [], legacyCursorToDurableCursor: [-1] };
}

function conversionOptions() {
  return expect.objectContaining({
    documentId: expect.any(String),
    documentRevision: expect.any(Number),
    branchRevision: expect.any(Number),
    durableRevision: expect.any(Number),
  });
}

describe('StoreContext buildDurableDocument fail-closed boundary', () => {
  it('stores an unavailable conversion-failed diagnostic when the conversion throws on a commit', () => {
    convertLegacyHistorySafelyMock.mockImplementation(() => {
      throw new Error('durable conversion exploded');
    });
    const { getProbe, dispatch } = renderWithProbe();
    const blur = toolItem('blur-edit', 'blur', { radius: 4 });

    let threw = false;
    act(() => {
      try {
        dispatch()({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: { updates: { fileName: 'edited.psd' }, historyItem: blur },
        });
      } catch {
        threw = true;
      }
    });

    expect(threw).toBe(false);
    const store = getProbe().store;
    expect(store.durableStatus).toBe('unavailable');
    expect(store.durableDocument).toBeNull();
    expect(store.durableDiagnostics).toEqual([
      { severity: 'error', code: 'conversion-failed', message: 'durable conversion exploded' },
    ]);
    // The legacy runtime state stays authoritative after a durable failure.
    expect(store.history).toEqual([blur]);
    expect(store.historyIndex).toBe(0);
    expect(store.fileName).toBe('edited.psd');
    expect(store.hasUnsavedChanges).toBe(true);
    expect(convertLegacyHistorySafelyMock).toHaveBeenCalledTimes(1);
    expect(convertLegacyHistorySafelyMock).toHaveBeenCalledWith([blur], conversionOptions());
  });

  it('fails closed on a document replacement without losing the replacement state', () => {
    convertLegacyHistorySafelyMock.mockImplementation(() => {
      throw new Error('replacement conversion exploded');
    });
    const { getProbe, dispatch } = renderWithProbe();
    const history = [baselineItem(), toolItem('blur-edit', 'blur', { radius: 4 })];

    act(() => {
      dispatch()({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'doc-failure',
          history,
          historyIndex: 1,
          updates: { fileName: 'failed.psd', totalSize: initialSize },
        },
      });
    });

    const store = getProbe().store;
    expect(store.durableStatus).toBe('unavailable');
    expect(store.durableDocument).toBeNull();
    expect(store.durableDiagnostics).toEqual([
      { severity: 'error', code: 'conversion-failed', message: 'replacement conversion exploded' },
    ]);
    expect(store.documentId).toBe('doc-failure');
    expect(store.history).toBe(history);
    expect(store.historyIndex).toBe(1);
    expect(store.fileName).toBe('failed.psd');
  });

  it('fails closed on a history replay and keeps the replayed timeline', () => {
    convertLegacyHistorySafelyMock.mockImplementation(() => {
      throw new Error('replay conversion exploded');
    });
    const { getProbe, dispatch } = renderWithProbe();
    const baseline = baselineItem();
    const blur = toolItem('blur-edit', 'blur', { radius: 4 });

    act(() => {
      dispatch()({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { fileName: 'replayed.psd' },
          timeline: { entries: [baseline, blur], cursor: 1, branchRevision: 3 },
        },
      });
    });

    const store = getProbe().store;
    expect(store.durableStatus).toBe('unavailable');
    expect(store.durableDocument).toBeNull();
    expect(store.durableDiagnostics).toEqual([
      { severity: 'error', code: 'conversion-failed', message: 'replay conversion exploded' },
    ]);
    expect(store.history).toEqual([baseline, blur]);
    expect(store.historyIndex).toBe(1);
    expect(store.branchRevision).toBe(3);
  });

  it('stringifies a non-Error conversion failure into the diagnostic message', () => {
    convertLegacyHistorySafelyMock.mockImplementation(() => {
      // Non-Error throws reach the boundary from conversion internals.
      return (() => {
        throw { toString: () => 'conversion returned a broken promise' };
      })();
    });
    const { getProbe, dispatch } = renderWithProbe();

    act(() => {
      dispatch()({ type: 'COMMIT_DOCUMENT_EDIT', payload: { historyItem: toolItem('blur-edit', 'blur') } });
    });

    const store = getProbe().store;
    expect(store.durableStatus).toBe('unavailable');
    expect(store.durableDocument).toBeNull();
    expect(store.durableDiagnostics).toEqual([
      { severity: 'error', code: 'conversion-failed', message: 'conversion returned a broken promise' },
    ]);
  });

  it('recovers a current durable sidecar once the conversion stops throwing', () => {
    convertLegacyHistorySafelyMock.mockImplementationOnce(() => {
      throw new Error('transient conversion failure');
    });
    const { getProbe, dispatch } = renderWithProbe();

    act(() => {
      dispatch()({ type: 'COMMIT_DOCUMENT_EDIT', payload: { historyItem: toolItem('blur-edit', 'blur') } });
    });
    expect(getProbe().store.durableStatus).toBe('unavailable');

    convertLegacyHistorySafelyMock.mockImplementation(() => currentAttempt('recovered-doc'));
    act(() => {
      dispatch()({ type: 'COMMIT_DOCUMENT_EDIT', payload: { historyItem: toolItem('color-edit', 'color') } });
    });

    const store = getProbe().store;
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument?.documentId).toBe('recovered-doc');
    expect(store.durableDiagnostics).toEqual([]);
    expect(convertLegacyHistorySafelyMock).toHaveBeenCalledTimes(2);
  });

  it('passes the pending document identity, revision and cursor to the conversion', () => {
    convertLegacyHistorySafelyMock.mockImplementation(() => currentAttempt('doc-options'));
    const { getProbe, dispatch } = renderWithProbe();
    const history = [baselineItem(), toolItem('blur-edit', 'blur', { radius: 4 })];

    act(() => {
      dispatch()({
        type: 'REPLACE_DOCUMENT',
        payload: { documentId: 'doc-options', history, historyIndex: 1, updates: { totalSize: initialSize } },
      });
    });

    expect(convertLegacyHistorySafelyMock).toHaveBeenCalledWith(history, {
      // A replacement can still be refused after it converted, so it settles the conversion's assets itself.
      deferAssetSettlement: true,
      documentId: 'doc-options',
      documentRevision: 1,
      branchRevision: 0,
      durableRevision: 1,
      initialSize: { width: 400, height: 300 },
      initialFrame: defaultFrame,
      initialResolution: null,
    });
    expect(getProbe().store.durableStatus).toBe('current');
  });
});

/**
 * A deferred conversion has registered assets that nothing has kept yet: whoever asked for the deferral settles it exactly once, on
 * every way out that the Store can reach, and a failure to settle never changes what was published or replaces the error that was
 * already leaving.
 */
describe('StoreContext settles a deferred conversion on every exit', () => {
  function deferredAttempt(documentId: string, settlement: { commit: () => void; rollback: () => void }) {
    return { ...currentAttempt(documentId), settlement: settlement as unknown as DeferredAssetSettlement };
  }
  const settlementSpy = () => ({ commit: vi.fn(), rollback: vi.fn() });
  const replace = (documentId: string) => ({
    type: 'REPLACE_DOCUMENT' as const,
    payload: {
      documentId,
      history: [baselineItem()],
      historyIndex: 0,
      updates: { totalSize: initialSize },
    },
  });

  it('commits a replacement it published, once, with the document it published', () => {
    const settlement = settlementSpy();
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('settled-doc', settlement));
    const { getProbe, dispatch } = renderWithProbe();
    act(() => dispatch()(replace('settled-doc')));
    expect(getProbe().store.durableDocument?.documentId).toBe('settled-doc');
    expect(settlement.commit).toHaveBeenCalledOnce();
    expect(settlement.commit).toHaveBeenCalledWith(getProbe().store.durableDocument);
    expect(settlement.rollback).not.toHaveBeenCalled();
  });

  it('keeps a published replacement when its settlement fails, and reports the failure', () => {
    const settlement = settlementSpy();
    settlement.commit.mockImplementation(() => {
      throw new Error('reconcile exploded');
    });
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('kept-doc', settlement));
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { getProbe, dispatch } = renderWithProbe();
      let threw = false;
      act(() => {
        try {
          dispatch()(replace('kept-doc'));
        } catch {
          threw = true;
        }
      });
      expect(threw).toBe(false);
      expect(getProbe().store.durableDocument?.documentId).toBe('kept-doc');
      expect(settlement.commit).toHaveBeenCalledOnce();
      expect(settlement.rollback).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledWith(
        'Unable to settle the assets of a durable conversion',
        expect.objectContaining({ message: 'reconcile exploded' })
      );
    } finally {
      report.mockRestore();
    }
  });

  it('rolls a conversion back when the projection of what follows it throws, so nobody is handed a settlement it cannot settle', () => {
    const settlement = settlementSpy();
    // The cursor lookup that follows the conversion throws: the conversion has already registered, and the caller never sees it.
    const throwing = new Proxy([] as number[], {
      get() {
        throw new Error('cursor map exploded');
      },
    });
    convertLegacyHistorySafelyMock.mockImplementation(() => ({
      ...deferredAttempt('failed-doc', settlement),
      legacyCursorToDurableCursor: throwing,
    }));
    const { getProbe, dispatch } = renderWithProbe();
    act(() => dispatch()(replace('failed-doc')));
    expect(getProbe().store.durableStatus).toBe('unavailable');
    expect(settlement.rollback).toHaveBeenCalledOnce();
    expect(settlement.commit).not.toHaveBeenCalled();
  });

  it('commits a fallback append it published, and a settlement that fails does not undo it', () => {
    const settlement = settlementSpy();
    settlement.commit.mockImplementation(() => {
      throw new Error('reconcile exploded');
    });
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('fallback-doc', settlement));
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { getProbe, dispatch } = renderWithProbe();
      const blur = toolItem('blur-edit', 'blur', { radius: 4 });
      let threw = false;
      act(() => {
        try {
          dispatch()({
            type: 'COMMIT_DOCUMENT_EDIT',
            payload: { updates: { fileName: 'edited.psd' }, historyItem: blur },
          });
        } catch {
          threw = true;
        }
      });
      expect(threw).toBe(false);
      expect(getProbe().store.history).toEqual([blur]);
      expect(settlement.commit).toHaveBeenCalledOnce();
      expect(settlement.rollback).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledWith(
        'Unable to settle the assets of a durable conversion',
        expect.objectContaining({ message: 'reconcile exploded' })
      );
    } finally {
      report.mockRestore();
    }
  });

  it('rolls a conversion back when the diagnostics of an Open cannot be merged into it', () => {
    const settlement = settlementSpy();
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('malformed-doc', settlement));
    const { dispatch } = renderWithProbe();
    let threw = false;
    act(() => {
      try {
        dispatch()({
          ...replace('malformed-doc'),
          payload: { ...replace('malformed-doc').payload, durableDiagnostics: 7 as unknown as never },
        });
      } catch {
        threw = true;
      }
    });
    expect(threw).toBe(true);
    expect(settlement.rollback).toHaveBeenCalledOnce();
    expect(settlement.commit).not.toHaveBeenCalled();
  });

  it('rolls a fallback append back when the diagnostics of the edit cannot be merged into it', () => {
    const settlement = settlementSpy();
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('merge-doc', settlement));
    const { dispatch } = renderWithProbe();
    const blur = toolItem('blur-edit', 'blur', { radius: 4 });
    let threw = false;
    act(() => {
      try {
        // An error diagnostic first sends the edit to the whole-timeline fallback; the scan for what kind of error it is then reaches
        // the element after it, which cannot be read.
        dispatch()({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { fileName: 'edited.psd' },
            historyItem: blur,
            durableDiagnostics: [{ severity: 'error', code: 'unrelated', message: 'x' } as never, null as never],
          },
        });
      } catch {
        threw = true;
      }
    });
    expect(threw).toBe(true);
    expect(convertLegacyHistorySafelyMock).toHaveBeenCalledOnce();
    expect(settlement.rollback).toHaveBeenCalledOnce();
    expect(settlement.commit).not.toHaveBeenCalled();
  });

  it('rolls a replacement back when its projection throws after the conversion', () => {
    const settlement = settlementSpy();
    convertLegacyHistorySafelyMock.mockImplementation(() => deferredAttempt('projected-doc', settlement));
    const { getProbe, dispatch } = renderWithProbe();
    const failure = new Error('the updates could not be read');
    const updates = { totalSize: initialSize };
    Object.defineProperty(updates, 'fileName', {
      enumerable: true,
      get() {
        throw failure;
      },
    });
    let thrown: unknown;
    act(() => {
      try {
        dispatch()({
          ...replace('projected-doc'),
          payload: { ...replace('projected-doc').payload, updates: updates as never },
        });
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBe(failure);
    expect(getProbe().store.durableDocument?.documentId).not.toBe('projected-doc');
    expect(settlement.rollback).toHaveBeenCalledOnce();
    expect(settlement.commit).not.toHaveBeenCalled();
  });
});
