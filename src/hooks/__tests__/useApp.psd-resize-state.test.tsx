import { useLayoutEffect } from 'react';
import {
  registerDocumentSurface,
  publishDocumentSurfaces,
  hasUnfreedDocumentSurfaces,
  leftSurfacesUnfreed,
} from '../../util/document-surfaces.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const failures = new Map<string, Error>();
const writes = new Map<string, string[]>();
let resizeFailureInjected = false;
beforeEach(() => {
  resizeFailureInjected = false;
  expect(pageView().hasUnsettledMemory()).toBe(false);
  expect(pageView().heavyHeld()).toBe(false);
  expect(hasUnfreedDocumentSurfaces()).toBe(false);
  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set').mockImplementation(function (
    this: HTMLCanvasElement,
    value: number
  ) {
    descriptor.set!.call(this, value);
    const name = this.dataset.resizeProbe;
    if (name) writes.get(name)?.push(name + ':width=' + value);
    const failure = failures.get(this.dataset.resizeFailure ?? '');
    if (failure) throw failure;
  });
});
afterEach(() => {
  // A failed beforeEach must not retry page debt owned by a different test.
  const ownsResizeFailure = resizeFailureInjected;
  if (ownsResizeFailure) failures.clear();
  try {
    if (ownsResizeFailure) {
      // Clearing the injected setter fault is not physical custody settlement.
      expect(pageView().retryUnsettledMemory()).toBe(false);
    }
    // Non-owning tests verify cleanup but never retry another test's debt.
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(pageView().heavyHeld()).toBe(false);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
  } finally {
    resizeFailureInjected = false;
    writes.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    historyFailure.error = null;
  }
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
  useLayoutEffect(() => {
    publishDocumentSurfaces(store.canvasRef, store.documentId);
  }, [store.canvasRef, store.documentId]);
  return { store, dispatch, app: useApp() };
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  for (const name of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const) {
    const ref = result.current.store[name];
    registerDocumentSurface(ref, {
      current: () => ref.current,
      replace: (next) => {
        ref.current = next;
      },
    });
  }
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
  const result = document.createElement('canvas');
  result.width = 1;
  result.height = 1;
  if (failure) {
    resizeFailureInjected = true;
    const key = String(failures.size);
    failures.set(key, failure);
    result.dataset.resizeFailure = key;
  }
  return result;
}

describe('PSD import resize failure', () => {
  it.each(['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const)(
    'preserves the outgoing tool state when %s cannot resize',
    async (failingRef) => {
      const { result, args, previews } = setup();
      const argsSnapshot = structuredClone(args);
      const previewsSnapshot = structuredClone(previews);
      const failure = new Error('resize failed');
      act(() => {
        for (const ref of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const) {
          result.current.store[ref].current = canvas(ref === failingRef ? failure : undefined);
        }
      });
      const outgoingRefs = ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const;
      const outgoing = outgoingRefs.map((ref) => result.current.store[ref].current);
      const mutable = { ...size } as unknown as HTMLCanvasElement;
      const owned = { ...size, close: vi.fn() } as unknown as ImageBitmap;
      const decode = vi.fn(async () => owned);
      vi.stubGlobal('createImageBitmap', decode);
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
      expect(result.current.store.currentArgs.current).toEqual(argsSnapshot);
      expect(result.current.store.previewLayers.current).toBe(previews);
      expect(result.current.store.previewLayers.current).toEqual(previewsSnapshot);
      expect(owned.close).toHaveBeenCalledTimes(1);
      expect(leftSurfacesUnfreed(failure)).toBe(true);
      const expectOutgoingUnchanged = () => {
        for (const [index, ref] of outgoingRefs.entries()) {
          expect(result.current.store[ref].current).toBe(outgoing[index]);
        }
        expect(outgoing.map((surface) => [surface?.width, surface?.height])).toEqual([
          [1, 1],
          [1, 1],
          [1, 1],
        ]);
      };
      expectOutgoingUnchanged();
      expect(hasUnfreedDocumentSurfaces()).toBe(true);
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().heavyHeld()).toBe(false);
      // The logical import may end; the exact shared retirement obligation still fences producers.

      // The staged setter had changed the physical size before throwing, so a 0x0 value alone
      // is not proof of confirmed retirement. A fresh independent producer stays out.
      await act(async () => {
        await expect(
          result.current.app.setImageFromUpload({ fileName: 'refused.psd', document: incoming })
        ).resolves.toBe(false);
      });
      expect(decode).toHaveBeenCalledOnce();
      expect(result.current.store.documentId).toBe('old-document');
      expect(result.current.store.currentArgs.current).toBe(args);
      expect(result.current.store.currentArgs.current).toEqual(argsSnapshot);
      expect(result.current.store.previewLayers.current).toBe(previews);
      expect(result.current.store.previewLayers.current).toEqual(previewsSnapshot);
      expectOutgoingUnchanged();
      expect(leftSurfacesUnfreed(failure)).toBe(true);
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().heavyHeld()).toBe(false);
      expect(owned.close).toHaveBeenCalledTimes(1);

      // Remove only the injected fault and settle the actual held page receipt before a fresh import.
      failures.clear();
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(hasUnfreedDocumentSurfaces()).toBe(false);
      expect(pageView().heavyHeld()).toBe(false);
      expect(leftSurfacesUnfreed(failure)).toBe(false);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      await act(async () => {
        await expect(
          result.current.app.setImageFromUpload({ fileName: 'fresh.psd', document: incomingPsd() })
        ).resolves.toBe(true);
      });
      expect(result.current.store.documentId).not.toBe('old-document');
      expect(pageView().hasUnsettledMemory()).toBe(false);
      expect(pageView().heavyHeld()).toBe(false);
      expect(hasUnfreedDocumentSurfaces()).toBe(false);
      expect(result.current.store.currentArgs.current).toEqual({});
      expect(result.current.store.previewLayers.current).toEqual({});
      for (const [index, ref] of outgoingRefs.entries()) {
        const published = result.current.store[ref].current;
        expect(published).not.toBe(outgoing[index]);
        expect([published?.width, published?.height]).toEqual([size.width, size.height]);
      }
      // The fresh blank PSD neither decodes again nor reuses the closed staged bitmap.
      expect(decode).toHaveBeenCalledOnce();
      expect(result.current.store.layers.next?.source?.kind).toBe('blank');
      expect(result.current.store.layers.next?.bitmap).not.toBe(owned);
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
  const result = canvas(failure);
  const key = result.dataset.resizeFailure;
  delete result.dataset.resizeFailure;
  result.width = 10;
  result.height = 10;
  if (key) result.dataset.resizeFailure = key;
  result.dataset.resizeProbe = name;
  writes.set(name, log);
  return result;
}

function incomingPsd() {
  return { size, warnings: [], layers: { next: blankLayer('next') } };
}

describe('PSD import resize ordering and the window before the dispatch', () => {
  it('prepares main, tool and rectangle surfaces in order', async () => {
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

  it('leaves the main canvas at its outgoing backing size when a later overlay cannot resize', async () => {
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
    expect(log).toEqual([
      'canvasRef:width=20',
      'toolOverlayRef:width=20',
      'canvasRef:width=0',
      'toolOverlayRef:width=0',
    ]);
    expect(result.current.store.rectOverlayRef.current!.width).toBe(10);
  });

  it('preserves the outgoing tool state when building the history baseline throws', async () => {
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
