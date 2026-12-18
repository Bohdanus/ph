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

const historyFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('../../contexts/history-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/history-utils.ts')>();
  return {
    ...actual,
    createHistoryItem: (...args: Parameters<typeof actual.createHistoryItem>) => {
      if (historyFailure.error) throw historyFailure.error;
      return actual.createHistoryItem(...args);
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  historyFailure.error = null;
});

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

const REFS = ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const;

/** A canvas that starts at the outgoing 10x10 and logs every width write; `failure` makes the write throw. */
function trackedCanvas(name: string, log: string[], failure?: Error): HTMLCanvasElement {
  let width = 10;
  return {
    get width() {
      return width;
    },
    set width(value: number) {
      log.push(`${name}:width=${value}`);
      if (failure) throw failure;
      width = value;
    },
    height: 10,
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

function incomingPsd() {
  return { size, warnings: [], layers: { next: blankLayer('next') } };
}

describe('PSD import resize ordering and the window before the dispatch', () => {
  it('resizes the main canvas, then the tool overlay, then the rect overlay', async () => {
    const { result } = setup();
    const log: string[] = [];
    act(() => {
      for (const ref of REFS) result.current.store[ref].current = trackedCanvas(ref, log);
    });
    await act(async () => {
      await result.current.app.setImageFromUpload({ fileName: 'next.psd', document: incomingPsd() });
    });
    expect(log).toEqual(['canvasRef:width=20', 'toolOverlayRef:width=20', 'rectOverlayRef:width=20']);
  });

  // PEWORK-630: the main canvas is resized FIRST, so a later overlay failure has already cleared its pixels while
  // the old document stays active. Flip this to a plain `it` when the resize is made atomic or reordered.
  it.fails('leaves the main canvas at its outgoing backing size when a later overlay cannot resize', async () => {
    const { result } = setup();
    const log: string[] = [];
    const failure = new Error('overlay resize failed');
    act(() => {
      result.current.store.canvasRef.current = trackedCanvas('canvasRef', log);
      result.current.store.toolOverlayRef.current = trackedCanvas('toolOverlayRef', log);
      result.current.store.rectOverlayRef.current = trackedCanvas('rectOverlayRef', log, failure);
    });
    await act(async () => {
      await expect(
        result.current.app.setImageFromUpload({ fileName: 'next.psd', document: incomingPsd() })
      ).rejects.toBe(failure);
    });
    expect(result.current.store.documentId).toBe('old-document');
    expect(result.current.store.canvasRef.current!.width).toBe(10);
    expect(result.current.store.toolOverlayRef.current!.width).toBe(10);
  });

  it('does not touch a canvas after the one that failed', async () => {
    const { result } = setup();
    const log: string[] = [];
    const failure = new Error('tool overlay resize failed');
    act(() => {
      result.current.store.canvasRef.current = trackedCanvas('canvasRef', log);
      result.current.store.toolOverlayRef.current = trackedCanvas('toolOverlayRef', log, failure);
      result.current.store.rectOverlayRef.current = trackedCanvas('rectOverlayRef', log);
    });
    await act(async () => {
      await expect(
        result.current.app.setImageFromUpload({ fileName: 'next.psd', document: incomingPsd() })
      ).rejects.toBe(failure);
    });
    expect(log).toEqual(['canvasRef:width=20', 'toolOverlayRef:width=20']);
  });

  // Everything between the tool-state reset and the dispatch must be unable to throw, or the old document stays
  // active with its preview gone: the same loss the resize reorder fixed, one statement later.
  // Known gap found by the non-author review of PEWORK-629: createHistoryItem and the REPLACE_DOCUMENT dispatch still run
  // AFTER the tool-state reset, so a throw there loses the preview and args the resize reorder was meant to keep. Flip this
  // to a plain `it` when the history item is built before the reset (the reviewer verified that hoist turns it green).
  it.fails('preserves the outgoing tool state when building the history baseline throws', async () => {
    const { result, args, previews } = setup();
    const failure = new Error('history baseline failed');
    act(() => {
      for (const ref of REFS) result.current.store[ref].current = canvas();
    });
    const owned = { ...size, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => owned)
    );
    const layer = blankLayer('next');
    const mutable = { ...size } as unknown as HTMLCanvasElement;
    layer.bitmap = mutable;
    layer.source = { kind: 'image', bitmap: mutable, pos: layer.pos, isBedrock: false };
    historyFailure.error = failure;
    await act(async () => {
      await expect(
        result.current.app.setImageFromUpload({
          fileName: 'next.psd',
          document: { size, warnings: [], layers: { next: layer } },
        })
      ).rejects.toBe(failure);
    });
    expect(result.current.store.documentId).toBe('old-document');
    expect(result.current.store.currentArgs.current).toBe(args);
    expect(result.current.store.previewLayers.current).toBe(previews);
    expect(owned.close).toHaveBeenCalledTimes(1);
  });
});
