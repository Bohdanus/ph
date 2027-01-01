import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

const size = { width: 1, height: 1 };
const frame = { x: 0, y: 0, ...size };
const red = [210, 35, 18, 255];
const blue = [12, 88, 194, 255];
const layerId = 'art';

function bitmap(rgba: number[]) {
  const pixels = Uint8ClampedArray.from(rgba);
  return {
    ...size,
    pixels,
    close: vi.fn(() => {
      pixels.fill(0);
    }),
  };
}

function photo(
  documentId: string,
  backing: ImageBitmap | null,
  preview: OffscreenCanvas | null = null
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = {
    ...createMockLayer({ id: layerId, order: 0, name: layerId, isBedrock: false, pos: frame }),
    bitmap: backing,
    tmpCanvas: preview,
  };
  const layers = { [layerId]: layer };
  return {
    documentId,
    history: [
      {
        id: documentId + '-open',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId,
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: layerId,
      fileName: documentId + '.png',
      hasImage: true,
      hasUnsavedChanges: true,
      totalSize: size,
      documentFrame: frame,
    },
  };
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, owner: useEditorWorkspace() };
}

function mount() {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  const currentCanvas = new OffscreenCanvas(1, 1);
  const staleCanvas = new OffscreenCanvas(1, 1);
  const stale = bitmap(blue);
  const accepted = bitmap(red);
  const incoming = bitmap(blue);
  const decode = vi.fn(
    async (source: unknown) => (source === staleCanvas ? stale : accepted) as unknown as ImageBitmap
  );
  vi.stubGlobal('createImageBitmap', decode);
  const { result } = renderHook(useHarness, { wrapper: Wrapper });
  const api = () => result.current;
  const live = () => api().store.getCurrentState();
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: photo('photo-a', null, currentCanvas) }));
  const workspace = api().owner.workspace;
  const sessionA = workspace.getSnapshot().activeId;
  if (!sessionA) throw new Error('Photo A did not obtain a session');
  const incomingPhoto = photo('photo-b', incoming as unknown as ImageBitmap);
  const promote = async () => {
    await act(async () => {
      api().store.promoteLayerPresentation([
        { layerId, canvas: staleCanvas },
        { layerId, canvas: currentCanvas },
      ]);
    });
    expect(decode.mock.calls.map(([source]) => source)).toEqual([staleCanvas, currentCanvas]);
    expect(stale.close).toHaveBeenCalledOnce();
  };
  const snapshot = () => api().store.censusPresentationHoldings();
  return { api, live, accepted, stale, incoming, incomingPhoto, promote, sessionA, workspace, snapshot };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('promotion retirement after a semantic photo change', () => {
  it('keeps the active accepted bitmap when stale cleanup leaves the same photo live', async () => {
    const editor = mount();
    await editor.promote();
    expect(editor.live().layers[layerId]?.bitmap).toBe(editor.accepted);
    expect(editor.accepted.close).not.toHaveBeenCalled();
    expect(editor.snapshot()).toContainEqual({ bitmap: editor.accepted, documentIds: ['photo-a'], leases: 0 });
  });

  it('refuses a destructive replacement during stale cleanup, and retires the outgoing bitmap once it is made after', async () => {
    const editor = mount();
    editor.stale.close.mockImplementation(() => {
      editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: editor.incomingPhoto });
    });
    await editor.promote();
    expect(editor.live().documentId).toBe('photo-a');
    expect(editor.live().layers[layerId]?.bitmap).toBe(editor.accepted);
    expect(editor.accepted.close).not.toHaveBeenCalled();
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: editor.incomingPhoto }));
    expect(editor.live().documentId).toBe('photo-b');
    expect(editor.accepted.close).toHaveBeenCalledOnce();
    expect(editor.incoming.close).not.toHaveBeenCalled();
    expect(editor.snapshot().some((holding) => holding.bitmap === editor.accepted)).toBe(false);
  });

  // Stale native-result close is a controlled callback. Add and Switch use the actual semantic workspace.
  it('defers Add during stale cleanup and keeps the accepted backing when A is then parked', async () => {
    const editor = mount();
    const add = vi.fn(() => editor.api().owner.addPhoto({ label: 'photo-b.png', payload: editor.incomingPhoto }));
    editor.stale.close.mockImplementation(() => {
      add();
    });
    await editor.promote();
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.results[0]?.value).toMatchObject({ ok: false, reason: 'busy' });
    expect(editor.live().documentId).toBe('photo-a');
    expect(editor.live().layers[layerId]?.bitmap).toBe(editor.accepted);
    expect(editor.accepted.close).not.toHaveBeenCalled();
    act(() => expect(add()).toMatchObject({ ok: true }));
    expect(editor.live().documentId).toBe('photo-b');
    expect(editor.live().history.map(({ id }) => id)).toEqual(['photo-b-open']);
    expect(editor.incoming.close).not.toHaveBeenCalled();

    const parked = editor.workspace.getSnapshot().sessions.find(({ id }) => id === editor.sessionA);
    expect(parked?.data.documentId).toBe('photo-a');
    expect.soft(editor.accepted.close).not.toHaveBeenCalled();
    expect.soft(editor.snapshot()).toContainEqual({ bitmap: editor.accepted, documentIds: ['photo-a'], leases: 0 });

    await act(async () => {
      expect(await editor.workspace.switchTo(editor.sessionA)).toMatchObject({ ok: true });
    });
    expect(editor.live().documentId).toBe('photo-a');
    expect(editor.live().layers[layerId]?.bitmap).toBe(editor.accepted);
    expect(editor.live().history.map(({ id }) => id)).toEqual(['photo-a-open']);
    expect(editor.live().hasUnsavedChanges).toBe(true);
    const output = document.createElement('canvas');
    Object.assign(output, size);
    expect(drawLayersToCanvas(output, Object.values(editor.live().layers), frame)).toBe(true);
    expect.soft([...readPixelSource(output)!.data]).toEqual(red);
  });
});
