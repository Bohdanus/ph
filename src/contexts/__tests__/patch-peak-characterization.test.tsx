import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

const size = { width: 8, height: 8 };
const frame = documentFrameFromSize(size);
const args = {
  toolName: 'patch',
  sourceRect: { x: 1, y: 1, width: 6, height: 6 },
  donorPoint: { x: 0, y: 0 },
  diffusion: 2,
} as const;

function fixture(): Layer {
  const pixels = new Uint8ClampedArray(8 * 8 * 4);
  for (let i = 0; i < 64; i += 1) pixels.set([(i * 19) % 256, (i * 31) % 256, (i * 7) % 256, 255], i * 4);
  const bitmap = { ...size, pixels, close() {} } as unknown as ImageBitmap;
  const pos = { x: 0, y: 0, ...size };
  return {
    id: 'target',
    name: 'Target',
    order: 0,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: 'target.png', isBedrock: false, pos },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

beforeEach(() => {
  setExportMemoryPolicy(null);
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const image = readPixelSource(source);
    if (!image) throw new Error('Expected pixel source');
    return { width: image.width, height: image.height, pixels: image.data, close() {} };
  });
});
afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Patch allocation characterization', () => {
  it('records dense solver storage on the real preview and commit path', async () => {
    const target = fixture();
    const original = Array.from(readPixelSource(target.bitmap)!.data);
    const layers = { target };
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    try {
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'pe1169-patch',
            history: [
              {
                id: 'baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'target',
                documentSource: { layers, size, frame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'target', hasImage: true },
          },
        });
      });
      const allocations: { type: string; length: number }[] = [];
      const track = (
        name: string,
        ctor: typeof Float64Array | typeof Float32Array | typeof Int32Array | typeof Uint8Array
      ) =>
        new Proxy(ctor, {
          construct(constructorTarget, constructorArgs, newTarget) {
            if (typeof constructorArgs[0] === 'number') allocations.push({ type: name, length: constructorArgs[0] });
            return Reflect.construct(constructorTarget, constructorArgs, newTarget);
          },
        });
      vi.stubGlobal('Float64Array', track('f64', Float64Array));
      vi.stubGlobal('Float32Array', track('f32', Float32Array));
      vi.stubGlobal('Int32Array', track('i32', Int32Array));
      vi.stubGlobal('Uint8Array', track('u8', Uint8Array));
      const history = result.current.store.history;
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: args })).toBe(true);
      });
      expect(result.current.store.history).toBe(history);
      expect(allocations).toContainEqual({ type: 'u8', length: 100 });
      expect(allocations).toContainEqual({ type: 'i32', length: 100 });
      expect(allocations).toContainEqual({ type: 'i32', length: 36 });
      expect(allocations).toContainEqual({ type: 'f32', length: 192 });
      expect(allocations.filter((a) => a.type === 'f64' && a.length === 36).length).toBeGreaterThanOrEqual(3);
      let accepted = false;
      await act(async () => {
        accepted = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: args });
      });
      expect(accepted).toBe(true);
      expect(result.current.store.history).toHaveLength(history.length + 1);
      expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
      expect(Array.from(readPixelSource(target.bitmap)!.data)).toEqual(original);
      await act(async () => {
        await result.current.history.undo();
      });
    } finally {
      unmount();
    }
  });

  it('refuses an over-budget preview and commit before allocating a canvas', async () => {
    const target = fixture();
    const original = Array.from(readPixelSource(target.bitmap)!.data);
    const layers = { target };
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    try {
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'pe1169-budget',
            history: [
              {
                id: 'baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'target',
                documentSource: { layers, size, frame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'target', hasImage: true },
          },
        });
      });
      const ledger = new WorkspaceMemoryLedger(2000);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
      const smallArgs = { ...args, sourceRect: { x: 1, y: 1, width: 2, height: 2 } };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let first = false;
      await act(async () => {
        first = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: smallArgs });
      });
      expect(first).toBe(true);
      const history = result.current.store.history;
      const index = result.current.store.historyIndex;
      const dirty = result.current.store.hasUnsavedChanges;
      const currentLayer = result.current.store.layers.target;
      const priorPixels = Array.from(readPixelSource(currentLayer.tmpCanvas ?? currentLayer.bitmap)!.data);
      const allocations: number[][] = [];
      const canvas = OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        new Proxy(canvas, {
          construct(constructorTarget, constructorArgs, newTarget) {
            allocations.push(constructorArgs as number[]);
            return Reflect.construct(constructorTarget, constructorArgs, newTarget);
          },
        })
      );
      const previousPreview = result.current.store.previewLayers.current.target;
      let preview = true;
      let commit = true;
      act(() => {
        preview = result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: args });
      });
      expect(result.current.store.previewLayers.current.target).toBe(previousPreview);
      await act(async () => {
        commit = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: args });
      });
      expect(preview).toBe(false);
      expect(commit).toBe(false);
      expect(allocations).toEqual([]);
      expect(result.current.store.history).toBe(history);
      expect(result.current.store.historyIndex).toBe(index);
      expect(result.current.store.hasUnsavedChanges).toBe(dirty);
      const afterRefusal = result.current.store.layers.target;
      expect(Array.from(readPixelSource(afterRefusal.tmpCanvas ?? afterRefusal.bitmap)!.data)).toEqual(priorPixels);
      expect(Array.from(readPixelSource(target.bitmap)!.data)).toEqual(original);
      expect(ledger.snapshot().openReservations).toBe(0);
      await act(async () => {
        commit = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: smallArgs });
      });
      expect(commit).toBe(true);
      expect(result.current.store.history).toHaveLength(history.length + 1);
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.historyIndex).toBe(index);
      const restored = result.current.store.layers.target;
      expect(Array.from(readPixelSource(restored.tmpCanvas ?? restored.bitmap)!.data)).toEqual(priorPixels);
    } finally {
      unmount();
    }
  });

  it('charges the previous preview and releases reservations on allocation failure and cancellation', () => {
    const target = fixture();
    const layers = { target };
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    try {
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'pe1169-preview',
            history: [
              {
                id: 'baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'target',
                documentSource: { layers, size, frame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'target', hasImage: true },
          },
        });
      });
      const ledger = new WorkspaceMemoryLedger(1500);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
      const small = { ...args, sourceRect: { x: 1, y: 1, width: 2, height: 2 } };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: small })).toBe(true);
      });
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: small })).toBe(false);
      });
      expect(ledger.snapshot().openReservations).toBe(0);
      act(() => {
        result.current.layers.cancelLayerPreview('target');
      });
      const canvas = OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        new Proxy(canvas, {
          construct() {
            throw new Error('injected allocation failure');
          },
        })
      );
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: small })).toBe(false);
      });
      expect(ledger.snapshot().openReservations).toBe(0);
      expect(ledger.snapshot().headroomBytes).toBe(0);
      vi.stubGlobal('OffscreenCanvas', canvas);
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: small })).toBe(true);
      });
      act(() => {
        result.current.layers.cancelLayerPreview('target');
      });
      ledger.assertConsistent();
    } finally {
      unmount();
    }
  });

  it('refuses before staging a higher-density backing', () => {
    const target = fixture();
    const logical = { x: 0, y: 0, width: 4, height: 4 };
    target.pos = logical;
    target.source = undefined;
    const layers = { target };
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    try {
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'pe1169-backing',
            history: [
              {
                id: 'baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'target',
                documentSource: { layers, size, frame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'target', hasImage: true },
          },
        });
      });
      const ledger = new WorkspaceMemoryLedger(1);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
      const canvas = OffscreenCanvas;
      const allocations: number[][] = [];
      vi.stubGlobal(
        'OffscreenCanvas',
        new Proxy(canvas, {
          construct(constructorTarget, constructorArgs, newTarget) {
            allocations.push(constructorArgs as number[]);
            return Reflect.construct(constructorTarget, constructorArgs, newTarget);
          },
        })
      );
      vi.spyOn(console, 'error').mockImplementation(() => {});
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'target', toolArgs: args })).toBe(false);
      });
      expect(allocations).toEqual([]);
      expect(ledger.snapshot().openReservations).toBe(0);
    } finally {
      unmount();
    }
  });
});
