/**
 * PEWORK-1198: a rename may carry fields beyond `name`, and its runtime layer takes the durable boundary's derived
 * patch (the name alone). When the boundary cannot derive one, the fallback takes the named property alone too: an
 * extra field would have no durable entry to replay it from, so the live layer would differ from what Undo, Redo,
 * save and reload reconstruct.
 *
 * Two ways into the fallback, both through the real provider: a name the boundary cannot read (a number), and a valid
 * rename while the planner throws. Each sends a position next to the name.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { planHistoryAppend } from '../history-append.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});
vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return { ...actual, planHistoryAppend: vi.fn(actual.planHistoryAppend) };
});

const SIZE = { width: 800, height: 600 };
const MOVED = { x: 99, y: 99, width: 1, height: 1 };

function documentLayer(id: string, order: number, isBedrock: boolean): Layer {
  return {
    ...createMockLayer({ id, name: id, order, isBedrock, pos: { x: 0, y: 0, ...SIZE } }),
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock,
      ...(isBedrock ? { size: { ...SIZE } } : { pos: { x: 0, y: 0, ...SIZE } }),
    },
  } as Layer;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function open() {
  const layers = { base: documentLayer('base', 0, true), target: documentLayer('target', 1, false) } as LayersRecord;
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-rename-fallback',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size: SIZE, frame: documentFrameFromSize(SIZE) },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: SIZE, documentFrame: documentFrameFromSize(SIZE), hasImage: true },
      },
    });
  });
  return result;
}

beforeEach(() => {
  resetDocumentGestures();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.mocked(planHistoryAppend).mockClear();
  vi.restoreAllMocks();
});

describe('a rename that falls back to the caller snapshot (PEWORK-1198 follow-up)', () => {
  it('leaves the position alone when the name is one the durable boundary cannot read', () => {
    const result = open();
    const pos = result.current.store.layers.target!.pos;
    act(() =>
      result.current.layers.updateLayer(
        'target',
        { name: 42, pos: MOVED } as unknown as Partial<Layer>,
        RENAME_LAYER_ACTION
      )
    );
    expect(result.current.store.layers.target!.pos).toEqual(pos);
  });

  it('leaves the position alone when the planner throws on a valid rename', () => {
    const result = open();
    const pos = result.current.store.layers.target!.pos;
    vi.mocked(planHistoryAppend).mockImplementationOnce(() => {
      throw new Error('planner unavailable');
    });
    act(() =>
      result.current.layers.updateLayer(
        'target',
        { name: 'Renamed', pos: MOVED } as Partial<Layer>,
        RENAME_LAYER_ACTION
      )
    );
    expect(result.current.store.layers.target!.pos).toEqual(pos);
  });
});
