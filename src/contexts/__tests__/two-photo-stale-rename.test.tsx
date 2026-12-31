/**
 * PEWORK-1464 review: the Layers panel keeps the id of the layer being renamed in its own state. If that layer goes
 * away (removed, or taken away by an undo) the edit ends with it, so bringing the layer back neither opens its name
 * for typing with nothing focused nor holds the photo.
 */
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admission = vi.hoisted(() => ({ reserve: vi.fn(), commitOutgoing: vi.fn(() => true) }));
vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: () => admission.reserve(),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import SidebarRight from '../../components/SidebarRight/SidebarRight.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { hasLayerWork } from '../../hooks/layer-work.ts';
import { pageView } from '../open-physical-scope.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../view-state.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

const SIZE = { width: 4, height: 3 };
const NAME = 'photo.png';
const PHOTO_A = 'stale-rename-a';

function photoA(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...SIZE };
  const bitmap = Object.assign(document.createElement('canvas'), SIZE);
  const layer = createMockLayer({ id: 'base', name: NAME, order: 0, isBedrock: true, pos: frame, bitmap });
  const layers = { [layer.id]: layer };
  return {
    documentId: PHOTO_A,
    history: [
      {
        id: 'open-a',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    updates: {
      fileName: NAME,
      totalSize: SIZE,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    owner: useEditorWorkspace(),
    addPhoto: useSecondPhotoOpen(),
  };
}

function mount() {
  const editor = { current: null as unknown as ReturnType<typeof useEditor> };
  const Probe = () => {
    const value = useEditor();
    useLayoutEffect(() => {
      editor.current = value;
    });
    return null;
  };
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <SecondPhotoProvider>
            <Probe />
            <SidebarRight />
          </SecondPhotoProvider>
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() }));
  const sessions = () => editor.current.owner.workspace.getSnapshot().sessions;
  return { editor, sessions };
}

beforeEach(() => {
  viewStateRef.current = DEFAULT_VIEW_STATE;
  const ledger = new WorkspaceMemoryLedger(1024);
  admission.reserve.mockImplementation(async () => {
    const bytes = SIZE.width * SIZE.height * 4;
    const reservation = reserveForHolder(ledger, bytes);
    if (!reservation.ok) throw new Error('the test ledger is full');
    return {
      ok: true,
      ...SIZE,
      finalBytes: bytes,
      peakExtraBytes: 0,
      pending: reservation.pending,
      outgoing: {
        bytes: { photo: 0, workspace: 0 },
        commit: admission.commitOutgoing,
        drain: () => ({ ok: true as const }),
        rollback: () => true,
      },
      isCurrent: () => true,
    };
  });
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: NAME,
    image: document.createElement('img'),
  }));
  vi.stubGlobal('createImageBitmap', async () => ({ ...SIZE, close: () => undefined }) as unknown as ImageBitmap);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(PHOTO_A);
  viewStateRef.current = DEFAULT_VIEW_STATE;
});

describe('a name that was being typed in a layer that went away and came back', () => {
  async function addAfterPresentationSettles(h: ReturnType<typeof mount>) {
    // Layer removal can leave actual asynchronous presentation work. The old test submitted Add
    // while this independent work still held the page, then misattributed the busy refusal to renaming.
    // Wait for that *physical* work, not for the rename hold to disappear; the latter is asserted separately.
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    await waitFor(() => {
      expect(pageView().heavyHeld()).toBe(false);
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });
    const before = h.editor.current.owner.workspace.getSnapshot();
    expect(before.sessions).toHaveLength(1);
    expect(h.editor.current.store.getCurrentState().documentId).toBe(PHOTO_A);
    act(() => h.editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
    await waitFor(() => expect(h.sessions()).toHaveLength(2));
    const after = h.editor.current.owner.workspace.getSnapshot();
    expect(after.activeId).not.toBe(before.activeId);
    expect(after.sessions.find((session) => session.id === before.activeId)?.data.documentId).toBe(PHOTO_A);
    expect(after.sessions.find((session) => session.id === after.activeId)?.data.documentId).toBe(
      h.editor.current.store.getCurrentState().documentId
    );
    expect(admission.reserve).toHaveBeenCalledOnce();
    expect(loadDocumentFile).toHaveBeenCalledOnce();
    expect(admission.commitOutgoing).toHaveBeenCalledExactlyOnceWith(
      h.editor.current.store.getCurrentState().documentId
    );
  }

  async function renameThenRemoveThenUndo() {
    const h = mount();
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    const row = screen.getAllByTestId('layer-row')[0];
    const layerId = row.getAttribute('data-layer-id')!;
    const name = row.querySelector('[data-testid="layer-name"]') as HTMLElement;
    const originalName = name.textContent;
    fireEvent.doubleClick(name);
    expect(name).toHaveAttribute('contenteditable', 'true');
    expect(hasLayerWork(PHOTO_A)).toBe(true);
    name.textContent = 'Sky';
    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(1));
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    await act(async () => {
      await h.editor.current.history.undo();
    });
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    const restored = screen
      .getAllByTestId('layer-row')
      .find((candidate) => candidate.getAttribute('data-layer-id') === layerId);
    expect(restored?.querySelector('[data-testid="layer-name"]')?.textContent).toBe(originalName);
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    return h;
  }

  it('control: with the layer gone the photo is not held', async () => {
    const h = mount();
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    const row = screen.getAllByTestId('layer-row')[0];
    const layerId = row.getAttribute('data-layer-id')!;
    const name = row.querySelector('[data-testid="layer-name"]')!;
    fireEvent.doubleClick(name);
    expect(name).toHaveAttribute('contenteditable', 'true');
    expect(hasLayerWork(PHOTO_A)).toBe(true);
    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(1));
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    expect(document.querySelectorAll('[data-testid="layer-name"][contenteditable="true"]')).toHaveLength(0);
    await addAfterPresentationSettles(h);
  });

  it('does not open its name for typing again', async () => {
    await renameThenRemoveThenUndo();
    expect(document.querySelectorAll('[data-testid="layer-name"][contenteditable="true"]')).toHaveLength(0);
  });

  it('does not hold the photo, so another can be added', async () => {
    const h = await renameThenRemoveThenUndo();
    await addAfterPresentationSettles(h);
  });
});
