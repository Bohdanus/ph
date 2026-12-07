import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';

import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import type { Layer, LayerSource } from '../layer-types.ts';

const layerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, width: 400, height: 300 };

function blankLayer(): Layer {
  const pos = { x: 0, y: 0, width: 400, height: 300 };
  const source: Extract<LayerSource, { kind: 'blank' }> = {
    kind: 'blank',
    color: '#ffffff',
    opacity: 1,
    isBedrock: false,
    pos,
  };
  return {
    id: layerId,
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
    source,
    operations: [],
  };
}

function renderProbe() {
  const ref: { current: { store: StoreData; dispatch: StoreDispatch } | null } = { current: null };
  function Probe() {
    const [store, dispatch] = useStore();
    useEffect(() => {
      ref.current = { store, dispatch };
    }, [dispatch, store]);
    return null;
  }
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  return () => {
    if (!ref.current) throw new Error('Store probe has not rendered');
    return ref.current;
  };
}

function replaceDocument(get: ReturnType<typeof renderProbe>, documentId: string) {
  act(() => {
    get().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [],
        historyIndex: -1,
        updates: {
          layers: { [layerId]: blankLayer() },
          activeLayerId: layerId,
          totalSize: size,
          documentFrame: frame,
        },
      },
    });
  });
}

describe('StoreContext view preferences across document replacement', () => {
  // Scrubby Zoom and Pixel Grid are application preferences in Photoshop: opening, creating,
  // closing or reverting a document resets the view transform but never toggles them.
  it.each([
    { scrubbyZoomEnabled: false, showPixelGrid: false },
    { scrubbyZoomEnabled: true, showPixelGrid: false },
    { scrubbyZoomEnabled: false, showPixelGrid: true },
  ])('keeps %o and resets the view transform when the document is replaced', (preferences) => {
    const get = renderProbe();
    replaceDocument(get, 'first-document');
    act(() => get().store.setViewState({ ...preferences, zoom: 2.5, panX: 40, panY: -15, rotation: 30 }));

    replaceDocument(get, 'second-document');

    const view = get().store.viewState;
    expect(view.scrubbyZoomEnabled).toBe(preferences.scrubbyZoomEnabled);
    expect(view.showPixelGrid).toBe(preferences.showPixelGrid);
    expect(view).toMatchObject({ zoom: 1, panX: 0, panY: 0, rotation: 0, fitToScreen: true });
  });
});
