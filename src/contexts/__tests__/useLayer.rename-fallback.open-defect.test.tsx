/**
 * OPEN DEFECT (PEWORK-1198, found in review; low severity, a contract decision for the owner): a rename may carry fields
 * beyond `name`, and its runtime layer takes the durable boundary's derived patch (the name alone). When the boundary
 * cannot derive one, the writer falls back to the validated snapshot of the caller's patch, and that snapshot still
 * holds every extra field. The fallback is meant to keep the old behaviour for a malformed rename, but it lets a caller
 * reach the live layer with a field that has no durable entry to replay it from: the layer then differs from what
 * Undo, Redo, save and reload reconstruct.
 *
 * Two ways in, both through the real provider:
 *  - a name the boundary cannot read (a number) next to a position: the live layer takes the position;
 *  - a valid rename next to a position while the planner throws: the live layer takes the position as well.
 *
 * No panel sends either shape today (every rename site passes `{ name: string }` alone), and the source comment says the
 * lenient fallback is kept deliberately, so this is a decision for the owner and not a user-visible bug. The candidate
 * commit bac69ad75 refused both shapes.
 *
 * `it.fails` marks the behaviour as known: each test PASSES while the live layer takes the extra field and FAILS the
 * day the fallback is narrowed to the name; then turn them into plain `it` and rename this file. If the owner decides
 * the lenient fallback stays, delete this file instead.
 * Lives under src/, so no meta-test registration is needed.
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
  it.fails('leaves the position alone when the name is one the durable boundary cannot read', () => {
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

  it.fails('leaves the position alone when the planner throws on a valid rename', () => {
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
