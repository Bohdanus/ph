/**
 * PEWORK-1197: SET_ACTIVE_LAYER accepts only null or the id of a layer of the current document, checked through the
 * real provider and the real layer writers rather than a hand-built reducer call.
 *
 * What the reducer decides is made of three things this file pins from the outside:
 *  - order: a layer is focusable as soon as the dispatch that creates it has run, even in the same turn, and not before;
 *  - lifetime: a removed layer, and an id of the document that was replaced, are refused; the same id in the new
 *    document is accepted (that case needs the session guard, not the reducer);
 *  - shape: anything that is not a string key of the layers record is refused with no change at all, including names
 *    every object inherits and a record that holds nothing.
 *
 * A refusal leaves the very same store object: no history entry, revision, dirty flag, durable state or render.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 800, height: 600 };

function documentLayer(id: string, order: number, isBedrock: boolean, extra: Partial<Layer> = {}): Layer {
  return {
    ...createMockLayer({ id, name: id, order, isBedrock, pos: { x: 0, y: 0, ...SIZE } }),
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock,
      ...(isBedrock ? { size: { ...SIZE } } : { pos: { x: 0, y: 0, ...SIZE } }),
    },
    ...extra,
  } as Layer;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function openDocument(documentId: string, layers: LayersRecord, activeLayerId: string | null) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const replace = (id: string, next: LayersRecord, active: string | null) =>
    act(() => {
      result.current.store.canvasRef.current = document.createElement('canvas');
      result.current.store.toolOverlayRef.current = document.createElement('canvas');
      result.current.store.previewLayers.current = {};
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: id,
          history: [
            {
              id: `baseline-${id}`,
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: Object.keys(next)[0]!,
              documentSource: { layers: next, size: SIZE, frame: documentFrameFromSize(SIZE) },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: next,
            totalSize: SIZE,
            documentFrame: documentFrameFromSize(SIZE),
            hasImage: true,
            activeLayerId: active,
          },
        },
      });
    });
  replace(documentId, layers, activeLayerId);
  return { result, replace };
}

/** Everything the focus must never touch. */
const UNTOUCHED: Array<keyof StoreData> = [
  'layers',
  'history',
  'historyIndex',
  'documentRevision',
  'branchRevision',
  'hasUnsavedChanges',
  'durableDocument',
  'durableStatus',
  'renderSelector',
  'deletedLayers',
];

function expectOnlyFocusChanged(before: StoreData, after: StoreData, focus: string | null) {
  expect(after.activeLayerId).toBe(focus);
  for (const key of UNTOUCHED) expect(after[key]).toBe(before[key]);
}

beforeEach(() => {
  resetDocumentGestures();
});
afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
});

function twoLayers() {
  return {
    bottom: documentLayer('bottom', 0, true, { locked: true }),
    top: documentLayer('top', 1, false),
    hidden: documentLayer('hidden', 2, false, { visible: false }),
  } as LayersRecord;
}

describe('SET_ACTIVE_LAYER through the real provider (PEWORK-1197)', () => {
  it('focuses every layer that exists, including a locked bedrock and a hidden layer, and nothing else changes', () => {
    const { result } = openDocument('doc-a', twoLayers(), 'top');
    for (const id of ['bottom', 'hidden', 'top']) {
      const before = result.current.store;
      act(() => result.current.layers.setActiveLayer(id));
      expectOnlyFocusChanged(before, result.current.store, id);
    }
  });

  it('keeps the very same store object for the layer that is already focused and for a second null', () => {
    const { result } = openDocument('doc-a', twoLayers(), 'top');
    const focused = result.current.store;
    act(() => result.current.layers.setActiveLayer('top'));
    expect(result.current.store).toBe(focused);
    act(() => result.current.layers.setActiveLayer(null));
    const cleared = result.current.store;
    expectOnlyFocusChanged(focused, cleared, null);
    act(() => result.current.layers.setActiveLayer(null));
    expect(result.current.store).toBe(cleared);
    act(() => result.current.layers.setActiveLayer(undefined));
    expect(result.current.store).toBe(cleared);
  });

  it('refuses ids that are not own string keys of the layers, leaving the same store object', () => {
    const { result } = openDocument('doc-a', twoLayers(), 'top');
    const before = result.current.store;
    const refused: unknown[] = [
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      'valueOf',
      'isPrototypeOf',
      'prototype',
      '',
      ' ',
      'Top',
      'top ',
      ' top',
      'missing',
      0,
      1,
      Number.NaN,
      true,
      {},
      ['top'],
      new String('top'),
      Symbol('top'),
      () => 'top',
    ];
    for (const id of refused) {
      act(() => result.current.dispatch({ type: 'SET_ACTIVE_LAYER', payload: id as string }));
      expect(result.current.store).toBe(before);
    }
  });

  it('refuses a key whose record holds nothing', () => {
    const { result } = openDocument('doc-a', twoLayers(), 'top');
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...result.current.store.layers, ghost: undefined as unknown as Layer } },
      });
    });
    const before = result.current.store;
    act(() => result.current.layers.setActiveLayer('ghost'));
    expect(result.current.store).toBe(before);
  });

  it('focuses a layer in the same turn as the dispatch that creates it, and refuses it one dispatch earlier', () => {
    const { result } = openDocument('doc-a', twoLayers(), 'bottom');
    const fresh = documentLayer('fresh', 3, false);
    // Created first, focused second: the reducer decides on the state the first dispatch produced.
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...result.current.store.layers, fresh } },
      });
      result.current.layers.setActiveLayer('fresh');
    });
    expect(result.current.store.activeLayerId).toBe('fresh');

    // Focused first, created second: the id does not exist yet, so the focus is refused and stays where it was.
    const late = documentLayer('late', 4, false);
    act(() => {
      result.current.layers.setActiveLayer('late');
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...result.current.store.layers, late } },
      });
    });
    expect(result.current.store.layers.late).toBeDefined();
    expect(result.current.store.activeLayerId).toBe('fresh');
  });

  it('refuses a removed layer, and accepts it again once Undo has brought it back', async () => {
    const { result } = openDocument('doc-a', twoLayers(), 'top');
    act(() => result.current.layers.removeLayer('top'));
    expect(result.current.store.layers.top).toBeUndefined();
    const afterRemoval = result.current.store;
    act(() => result.current.layers.setActiveLayer('top'));
    expect(result.current.store).toBe(afterRemoval);
    expect(result.current.store.activeLayerId).not.toBe('top');

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.layers.top).toBeDefined();
    act(() => result.current.layers.setActiveLayer('top'));
    expect(result.current.store.activeLayerId).toBe('top');
  });

  it('refuses an id of the replaced document, and accepts the same id when the new document has such a layer', () => {
    const { result, replace } = openDocument('doc-a', twoLayers(), 'top');
    replace(
      'doc-b',
      { base: documentLayer('base', 0, true), shared: documentLayer('shared', 1, false) } as LayersRecord,
      'base'
    );
    const before = result.current.store;
    act(() => result.current.layers.setActiveLayer('hidden'));
    expect(result.current.store).toBe(before);
    act(() => result.current.layers.setActiveLayer('top'));
    expect(result.current.store).toBe(before);
    act(() => result.current.layers.setActiveLayer('shared'));
    expect(result.current.store.activeLayerId).toBe('shared');

    // The same id in another document is accepted: membership alone cannot tell documents apart (needs the session guard).
    replace(
      'doc-c',
      { base: documentLayer('base', 0, true), shared: documentLayer('shared', 1, false) } as LayersRecord,
      'base'
    );
    act(() => result.current.layers.setActiveLayer('shared'));
    expect(result.current.store.activeLayerId).toBe('shared');
  });
});
