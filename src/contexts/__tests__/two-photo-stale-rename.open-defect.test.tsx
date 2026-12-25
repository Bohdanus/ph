/**
 * OPEN DEFECT (PEWORK-1464 review).
 *
 * FAILS ON PURPOSE at this source: the two cases that state the wanted behaviour are `it.fails`, so the file is green while the defect exists and
 * goes red the moment it is fixed, at which point `it.fails` becomes `it`.
 *
 * The defect: the Layers panel keeps the id of the layer being renamed in its own state. While that layer is gone
 * (removed, or taken away by an undo) the photo is not held, but the id is still there, so when the layer comes back (undo
 * of the removal, redo) its name is open for typing again with nothing focused, and the photo is held again: Add Photo,
 * switching and closing are refused with "Finish the current edit before adding another photo." until the user clicks
 * into that name and out of it. Nothing on screen says which edit is unfinished.
 *
 * Reproduction (found by the seeded journeys, shrunk): start renaming a layer | remove that layer | undo | add a photo.
 */
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admission = vi.hoisted(() => ({ reserve: vi.fn() }));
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
  async function renameThenRemoveThenUndo() {
    const h = mount();
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    const row = screen.getAllByTestId('layer-row')[0];
    const layerId = row.getAttribute('data-layer-id')!;
    const name = row.querySelector('[data-testid="layer-name"]') as HTMLElement;
    fireEvent.doubleClick(name);
    name.textContent = 'Sky';
    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(1));
    await act(async () => {
      await h.editor.current.history.undo();
    });
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    return h;
  }

  it('control: with the layer gone the photo is not held', async () => {
    const h = mount();
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    const row = screen.getAllByTestId('layer-row')[0];
    const layerId = row.getAttribute('data-layer-id')!;
    fireEvent.doubleClick(row.querySelector('[data-testid="layer-name"]')!);
    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(1));
    act(() => h.editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
    await waitFor(() => expect(h.sessions()).toHaveLength(2));
  });

  it.fails('does not open its name for typing again', async () => {
    await renameThenRemoveThenUndo();
    expect(document.querySelectorAll('[data-testid="layer-name"][contenteditable="true"]')).toHaveLength(0);
  });

  it.fails('does not hold the photo, so another can be added', async () => {
    const h = await renameThenRemoveThenUndo();
    act(() => h.editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
    await waitFor(() => expect(h.sessions()).toHaveLength(2));
  });
});
