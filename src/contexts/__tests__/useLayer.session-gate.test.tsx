import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { HIDE_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SHOW_LAYER_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/**
 * PEWORK-576: the layer writers act on live state only for the document their render was for. These tests
 * run the REAL provider, reducer and writers with two documents that share every name a basename- or layer-keyed
 * gate would use: the same file name, the same layer ids and the same size.
 */
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

const photoLayers = (): LayersRecord => ({
  base: documentLayer('base', 0, true),
  target: documentLayer('target', 1, false),
});

function documentLayer(id: string, order: number, isBedrock: boolean): Layer {
  return {
    ...createMockLayer({ id, name: id, order, isBedrock, pos: { x: 0, y: 0, width: 800, height: 600 } }),
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock,
      ...(isBedrock ? { size: { width: 800, height: 600 } } : { pos: { x: 0, y: 0, width: 800, height: 600 } }),
    },
  } as Layer;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function openDocument(result: { current: ReturnType<typeof useHarness> }, documentId: string) {
  const layers = photoLayers();
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'photo.jpg' },
      },
    });
  });
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  openDocument(result, 'photo-a');
  return result;
}

describe('layer writers and the session gate (PEWORK-576)', () => {
  it('removes a layer in the one open photo, and Undo brings it back', () => {
    const result = setup();

    act(() => {
      result.current.layers.removeLayer('target');
    });
    expect(result.current.store.layers.target).toBeUndefined();

    act(() => {
      result.current.history.undo();
    });
    expect(result.current.store.layers.target).toBeDefined();
  });

  it('refuses a retained removal from photo A after photo B, with the same layer ids and file name, replaced it', () => {
    const result = setup();
    const fromA = result.current.layers.removeLayer;

    openDocument(result, 'photo-b');
    const historyB = result.current.store.history;
    act(() => {
      fromA('target');
    });

    expect(result.current.store.documentId).toBe('photo-b');
    expect(result.current.store.layers.target).toBeDefined();
    expect(result.current.store.history).toBe(historyB);
  });

  it('refuses retained writes after close and reopen of the same file name as a new document', () => {
    const result = setup();
    const fromFirstOpen = result.current.layers.removeLayer;

    openDocument(result, 'photo-a-reopened');
    act(() => {
      fromFirstOpen('target');
    });

    expect(result.current.store.layers.target).toBeDefined();
  });

  it('refuses a retained write when the SAME document id is replaced again, because its revision moved', () => {
    const result = setup();
    const fromFirst = result.current.layers.removeLayer;
    const revision = result.current.store.documentRevision;

    openDocument(result, 'photo-a');
    expect(result.current.store.documentRevision).toBe(revision + 1);
    act(() => {
      fromFirst('target');
    });

    expect(result.current.store.layers.target).toBeDefined();
  });

  it('refuses retained property, visibility and arrange writers from the outgoing photo', () => {
    const result = setup();
    const outgoing = result.current.layers;

    openDocument(result, 'photo-b');
    const before = result.current.store.layers;
    const historyB = result.current.store.history;
    act(() => {
      outgoing.updateLayer('target', { visible: false }, HIDE_LAYER_ACTION);
      outgoing.toggleVisibility('target');
      outgoing.moveLayerAfter('target', 'base');
    });

    expect(result.current.store.layers).toBe(before);
    expect(result.current.store.history).toBe(historyB);
  });

  it('still accepts a retained write from the current photo after a same-turn append (the branch is not identity)', () => {
    const result = setup();
    const retained = result.current.layers.updateLayer;

    act(() => {
      result.current.layers.updateLayer('target', { visible: false }, HIDE_LAYER_ACTION);
      retained('target', { visible: true }, SHOW_LAYER_ACTION);
    });

    // Baseline, the hide and the retained show: the retained writer was admitted, not dropped.
    expect(result.current.store.history.map((row) => row.actionName)).toEqual([
      OPEN_DOCUMENT_ACTION,
      HIDE_LAYER_ACTION,
      SHOW_LAYER_ACTION,
    ]);
    expect(result.current.store.historyIndex).toBe(2);
    expect(result.current.store.layers.target?.visible).toBe(true);
  });
});
