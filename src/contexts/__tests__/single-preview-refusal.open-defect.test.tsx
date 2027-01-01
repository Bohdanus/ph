import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetOpenPhysicalScopeForTests, openPhysicalScope } from '../open-physical-scope.ts';
import { FileProvider, useFile } from '../useFile.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
const size = { width: 800, height: 600 };
const brush = { toolName: 'brush', lineWidth: 4 } as ToolArgs;
const layer: Layer = {
  id: 'a',
  name: 'a',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 40, height: 20 } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 40, height: 20 },
  presentationBounds: null,
  operations: [],
};
function Wrapper({ children }: PropsWithChildren) {
  return (
    <FileProvider>
      <StoreProvider>{children}</StoreProvider>
    </FileProvider>
  );
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), files: useFile() };
}
function setup() {
  const mounted = renderHook(useHarness, { wrapper: Wrapper });
  act(() => {
    mounted.result.current.store.canvasRef.current = document.createElement('canvas');
    mounted.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    mounted.result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: { a: layer },
        activeLayerId: 'a',
        totalSize: { ...size },
        documentFrame: documentFrameFromSize(size),
        hasImage: true,
      },
    });
  });
  act(() => mounted.result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: brush }));
  expect(mounted.result.current.store.previewLayers.current.a).toBeDefined();
  return mounted;
}
beforeEach(() => {
  loadDocumentFile.mockReset();
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
    new OffscreenCanvas(40, 20),
  ]) as never);
});
afterEach(() => {
  resetOpenPhysicalScopeForTests();
  resetDocumentGestures();
  vi.restoreAllMocks();
});
describe('one pending preview while Open owns the page', () => {
  it('commits once when no Open holds the page', async () => {
    const { result } = setup();
    const before = result.current.store.getCurrentState();
    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      committed = result.current.layers.commitDirtyTool();
    });
    expect(committed).not.toBeNull();
    expect(result.current.store.getCurrentState().history).toHaveLength(before.history.length + 1);
    expect(result.current.store.previewLayers.current.a).toBeUndefined();
    await act(async () => {
      await Promise.resolve();
    });
  });
  it('takes an autosave snapshot without consuming the preview', () => {
    const { result } = setup();
    const before = result.current.store.getCurrentState();
    const preview = result.current.store.previewLayers.current.a;
    const snapshot = result.current.layers.commitDirtyTool(true, undefined, { preservePreviewState: true });
    expect(snapshot?.a).toBeDefined();
    expect(result.current.store.previewLayers.current.a).toBe(preview);
    expect(result.current.store.getCurrentState().history).toHaveLength(before.history.length);
  });
  it('can commit the same preview after the pending Open fails and drains', async () => {
    const { result } = setup();
    const before = result.current.store.getCurrentState();
    const preview = result.current.store.previewLayers.current.a;
    let rejectDecode!: (error: Error) => void;
    loadDocumentFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDecode = reject;
        })
    );
    let reservation: ReturnType<typeof result.current.files.reserveOpen> = null;
    let opening: Promise<unknown> | undefined;
    act(() => {
      reservation = result.current.files.reserveOpen();
      if (!reservation) throw new Error('Open did not acquire its reservation');
      opening = result.current.files.decodeForOpen(new File(['x'], 'held.png'), () => true, reservation);
    });
    expect(openPhysicalScope().observe().decoding.length).toBe(1);
    await act(async () => {
      rejectDecode(new Error('controlled decode failure'));
      await opening?.catch(() => undefined);
      reservation?.release();
    });
    expect(result.current.store.previewLayers.current.a).toBe(preview);
    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      committed = result.current.layers.commitDirtyTool();
    });
    expect(committed).not.toBeNull();
    expect(result.current.store.previewLayers.current.a).toBeUndefined();
    expect(result.current.store.getCurrentState().history).toHaveLength(before.history.length + 1);
    await act(async () => {
      await Promise.resolve();
    });
  });

  // The pending decode is controlled. Whether a supported user path reaches the direct flush is not established.
  async function heldFlush() {
    const { result } = setup();
    const before = result.current.store.getCurrentState();
    const preview = result.current.store.previewLayers.current.a;
    let rejectDecode!: (error: Error) => void;
    loadDocumentFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDecode = reject;
        })
    );
    let reservation: ReturnType<typeof result.current.files.reserveOpen> = null;
    let opening: Promise<unknown> | undefined;
    act(() => {
      reservation = result.current.files.reserveOpen();
      if (!reservation) throw new Error('Open did not acquire its reservation');
      opening = result.current.files.decodeForOpen(new File(['x'], 'held.png'), () => true, reservation);
    });
    expect(openPhysicalScope().observe().decoding.length).toBe(1);
    const savedSnapshot = result.current.layers.commitDirtyTool(true, undefined, { preservePreviewState: true });
    expect(savedSnapshot?.a).toBeDefined();
    expect(result.current.store.previewLayers.current.a).toBe(preview);
    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      committed = result.current.layers.commitDirtyTool();
    });
    const after = result.current.store.getCurrentState();
    const remainingPreview = result.current.store.previewLayers.current.a;
    await act(async () => {
      rejectDecode(new Error('controlled decode failure'));
      await opening?.catch(() => undefined);
      reservation?.release();
    });
    return { result, before, after, preview, remainingPreview, committed };
  }

  it('retains the preview when the Store refuses the flush', async () => {
    const { before, after, preview, remainingPreview } = await heldFlush();
    expect(after.history).toHaveLength(before.history.length);
    expect(after.layers.a).toBe(before.layers.a);
    expect(remainingPreview).toBe(preview);
  });

  it('returns a refusal instead of an uncommitted layer map', async () => {
    const { before, after, committed } = await heldFlush();
    expect(after.history).toHaveLength(before.history.length);
    expect(after.layers.a).toBe(before.layers.a);
    expect(committed).toBeNull();
  });
  it('retries the same preview once after a refused flush and Open settlement', async () => {
    const { result, before, after, preview, remainingPreview, committed } = await heldFlush();
    expect(committed).toBeNull();
    expect(remainingPreview).toBe(preview);
    expect(after.layers.a).toBe(before.layers.a);
    expect(after.history).toHaveLength(before.history.length);
    expect(after.historyIndex).toBe(before.historyIndex);
    expect(after.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    let retry: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      retry = result.current.layers.commitDirtyTool();
    });
    expect(retry).not.toBeNull();
    expect(result.current.store.previewLayers.current.a).toBeUndefined();
    expect(result.current.store.getCurrentState().history).toHaveLength(before.history.length + 1);
    await act(async () => {
      await Promise.resolve();
    });
  });
});
