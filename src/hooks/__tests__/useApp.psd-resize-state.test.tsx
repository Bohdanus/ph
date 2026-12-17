import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useApp } from '../useApp.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => vi.unstubAllGlobals());

const size = { width: 20, height: 10 };
function blankLayer(id: string): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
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
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: false },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp() };
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const layer = blankLayer('old');
  const layers = { old: layer };
  const frame = documentFrameFromSize(size);
  const args = { toolName: 'reposition', move: { x: 2, y: 3 } } as const;
  const previews = { old: { layer, baseLayer: layer, toolArgs: args } };
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'old-document',
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'old',
            documentSource: { layers, size, frame },
          }),
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'old', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  act(() => {
    result.current.store.currentArgs.current = args;
    result.current.store.previewLayers.current = previews;
  });
  return { result, args, previews };
}

function canvas(failure?: Error): HTMLCanvasElement {
  if (failure) {
    return {
      get width() {
        return 1;
      },
      set width(_value: number) {
        throw failure;
      },
      height: 1,
      getContext: () => null,
    } as unknown as HTMLCanvasElement;
  }
  return { width: 1, height: 1, getContext: () => null } as unknown as HTMLCanvasElement;
}

describe('PSD import resize failure', () => {
  it.each(['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const)(
    'preserves the outgoing tool state when %s cannot resize',
    async (failingRef) => {
      const { result, args, previews } = setup();
      const failure = new Error('resize failed');
      act(() => {
        for (const ref of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const) {
          result.current.store[ref].current = canvas(ref === failingRef ? failure : undefined);
        }
      });
      const mutable = { ...size } as unknown as HTMLCanvasElement;
      const owned = { ...size, close: vi.fn() } as unknown as ImageBitmap;
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => owned)
      );
      const layer = blankLayer('next');
      layer.bitmap = mutable;
      layer.source = { kind: 'image', bitmap: mutable, pos: layer.pos, isBedrock: false };
      const incoming = { size, warnings: [], layers: { next: layer } };
      await act(async () => {
        await expect(result.current.app.setImageFromUpload({ fileName: 'next.psd', document: incoming })).rejects.toBe(
          failure
        );
      });
      expect(result.current.store.documentId).toBe('old-document');
      expect(result.current.store.currentArgs.current).toBe(args);
      expect(result.current.store.previewLayers.current).toBe(previews);
      expect(owned.close).toHaveBeenCalledTimes(1);
    }
  );

  it('clears outgoing tool state when the import succeeds', async () => {
    const { result } = setup();
    act(() => {
      result.current.store.canvasRef.current = canvas();
      result.current.store.toolOverlayRef.current = canvas();
      result.current.store.rectOverlayRef.current = canvas();
    });
    const incoming = { size, warnings: [], layers: { next: blankLayer('next') } };
    await act(async () => {
      await expect(result.current.app.setImageFromUpload({ fileName: 'next.psd', document: incoming })).resolves.toBe(
        true
      );
    });
    expect(result.current.store.documentId).not.toBe('old-document');
    expect(result.current.store.currentArgs.current).toEqual({});
    expect(result.current.store.previewLayers.current).toEqual({});
  });
});
