import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Main from '../Main.tsx';
import DesktopHeader from '../../DesktopHeader/DesktopHeader.tsx';
import WorkspaceCarousel from '../../PhotoCarousel/WorkspaceCarousel.tsx';
import { MobileMenuDrawer } from '../../Mobile/MobileMenuDrawer.tsx';
import { MobileLayersDrawer } from '../../Mobile/MobileLayersDrawer.tsx';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { captureDocumentSlice } from '../../../contexts/document-slice.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { guardStrayFileDrops } from '../../../util/file-drop-guard.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { SecondPhotoOpenContext } from '../../../contexts/second-photo-open-context.ts';

/**
 * PEWORK-1421: the start page, the drop target and File > New/Open while photos are parked and none is active. FIXTURE, NOT THE
 * MOUNTED RUNTIME TRANSITION: nothing in production parks the live photo yet (PEWORK-581 S4), so `parkLive` does it by hand.
 */
const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../../../contexts/image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), toolArgs: { toolName: 'draw' } }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
// The fixture's photos mount a tool area that needs the real tool provider; no tool is used here.
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: () => null }));

const REASON = 'To start or open another image, first choose an open photo or close them all.';
const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = {
    base: createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
};
const handle = {} as Handle;
function Probe() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return null;
}

function mount(extra?: ReactNode) {
  render(
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>
          <UnsavedChangesProvider>
            <Probe />
            <DesktopHeader />
            <Main />
            {extra}
          </UnsavedChangesProvider>
        </WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
}

function parkLive() {
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  // The only open session cannot be parked, so there is a second one to close again.
  act(() => {
    handle.owner.addPhoto({ label: 'b', payload: payload('b') });
  });
  act(() => {
    const { activeId } = handle.owner.workspace.getSnapshot();
    expect(handle.owner.workspace.parkActive(activeId, captureDocumentSlice(handle.store.getCurrentState()))).toBe(
      true
    );
    handle.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
  });
}

async function closeAll() {
  await act(async () => {
    for (const { id } of handle.owner.workspace.getSnapshot().sessions) {
      await handle.owner.closePhoto(id, async () => 'discard');
    }
  });
}

const fileMenu = () => {
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  return [screen.getByTestId('header-file-new-button'), screen.getByTestId('header-file-open-button')];
};

/** Returns whether the browser's own open-the-file default was left to run. */
const drop = () => {
  const file = new File(['x'], 'c.png', { type: 'image/png' });
  return fireEvent.drop(screen.getByRole('main'), { dataTransfer: { types: ['Files'], files: [file] } });
};

afterEach(async () => {
  loadDocumentFile.mockReset();
  vi.restoreAllMocks();
  // An activation returns its memory after the paint; a policy cannot be removed before that.
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
  });
  setExportMemoryPolicy(null);
});

describe('parked photos with nothing active', () => {
  it('leaves the ordinary empty first run alone', () => {
    mount();
    expect(screen.getByTestId('start-page')).toBeInTheDocument();
    expect(screen.queryByTestId('parked-shell')).toBeNull();
    for (const item of fileMenu()) expect(item).toBeEnabled();
  });

  it('replaces the start page and disables File > New and Open', () => {
    mount();
    parkLive();
    expect(screen.queryByTestId('start-page')).toBeNull();
    expect(screen.queryByText('Create a new image')).toBeNull();
    expect(screen.getByTestId('parked-shell')).toHaveTextContent('These photos are still open');
    for (const item of fileMenu()) expect(item).toBeDisabled();
  });

  it('refuses a dropped file before decoding it, and says so', () => {
    mount();
    parkLive();
    const before = handle.owner.workspace.getSnapshot();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(drop()).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose an open photo or close them all, then drop it again');
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(handle.owner.workspace.getSnapshot()).toBe(before);
    expect(handle.store.getCurrentState().hasImage).toBe(false);
  });

  it('refuses it too where the drag types are a DOMStringList, which has no includes', () => {
    mount();
    parkLive();
    const types = { length: 1, contains: (type: string) => type === 'Files' };
    const file = new File(['x'], 'c.png', { type: 'image/png' });
    const dataTransfer = { types, files: [file] };

    expect(fireEvent.dragOver(screen.getByRole('main'), { dataTransfer })).toBe(false);
    expect(fireEvent.drop(screen.getByRole('main'), { dataTransfer })).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose an open photo or close them all, then drop it again');
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('returns to the start page once the last parked photo is closed, with no stale refusal', async () => {
    mount();
    parkLive();
    drop();
    await closeAll();
    expect(screen.getByTestId('start-page')).toBeInTheDocument();
    expect(screen.queryByTestId('parked-shell')).toBeNull();
    parkLive();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names the state in a heading and moves focus to it', () => {
    mount();
    expect(document.activeElement).toBe(document.body);
    parkLive();
    const heading = screen.getByRole('heading', { name: 'No photo is active' });
    expect(heading).toHaveFocus();
    expect(screen.getByTestId('parked-shell')).toHaveTextContent(
      'These photos are still open. Choose one to continue, or close photos to free memory.'
    );
  });

  it('leaves focus that sits outside the canvas region where it is', () => {
    mount();
    const menu = screen.getByTestId('header-file-menu-button');
    act(() => menu.focus());
    parkLive();
    expect(menu).toHaveFocus();
  });

  it('moves focus to the start page when the keyboard closes the last parked photo', async () => {
    mount(<WorkspaceCarousel />);
    parkLive();
    for (const remaining of [1, 0]) {
      const close = screen.getAllByTestId('photo-carousel-close')[0]!;
      act(() => close.focus());
      await act(async () => {
        fireEvent.click(close);
      });
      expect(screen.queryAllByRole('tab')).toHaveLength(remaining);
    }
    expect(screen.getByRole('heading', { name: 'Create a new image' })).toHaveFocus();
  });

  it('says why File > New and Open are unavailable', () => {
    mount();
    parkLive();
    for (const item of fileMenu()) expect(item).toHaveAccessibleDescription(REASON);
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it('disables New and Open in the mobile menu, with the reason shown', () => {
    mount(<MobileMenuDrawer isOpen onClose={() => {}} />);
    const items = () => [screen.getByTestId('mobile-menu-new-button'), screen.getByTestId('mobile-menu-open-button')];
    for (const item of items()) expect(item).toBeEnabled();
    expect(screen.queryByText(REASON)).toBeNull();
    parkLive();
    for (const item of items()) {
      expect(item).toBeDisabled();
      expect(item).toHaveAccessibleDescription(REASON);
    }
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it('disables Save, which would do nothing, in both menus', () => {
    mount(<MobileMenuDrawer isOpen onClose={() => {}} />);
    parkLive();
    fileMenu();
    for (const testId of ['header-file-save-button', 'mobile-menu-save-button']) {
      expect(screen.getByTestId(testId)).toBeDisabled();
      expect(screen.getByTestId(testId)).toHaveAccessibleDescription(REASON);
    }
  });

  it('disables the Image adjustments and Free Transform, which would do nothing', () => {
    mount();
    parkLive();
    fireEvent.click(screen.getByTestId('header-image-menu-button'));
    fireEvent.click(screen.getByTestId('image-menu-adjustments-button'));
    for (const slug of ['brightness-contrast', 'curves', 'desaturate', 'invert']) {
      const item = screen.getByTestId(`image-menu-adjustments-${slug}-button`);
      expect(item).toBeDisabled();
      expect(item).toHaveAccessibleDescription(REASON);
    }
    expect(screen.getByText(REASON)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('header-edit-menu-button'));
    expect(screen.getByTestId('edit-menu-free-transform-button')).toBeDisabled();
    expect(screen.getByTestId('edit-menu-free-transform-button')).toHaveAccessibleDescription(REASON);
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it('leaves those commands as they were with a photo on screen', () => {
    mount();
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    fireEvent.click(screen.getByTestId('header-file-menu-button'));
    expect(screen.getByTestId('header-file-save-button')).toBeEnabled();
    fireEvent.click(screen.getByTestId('header-edit-menu-button'));
    expect(screen.getByTestId('edit-menu-free-transform-button')).toBeEnabled();
    expect(screen.queryByText(REASON)).toBeNull();
  });

  it('disables New Layer in the mobile layers drawer, with the reason shown', () => {
    mount(<MobileLayersDrawer isOpen onClose={() => {}} />);
    parkLive();
    const add = screen.getByTestId('mobile-add-layer-button');
    expect(add).toBeDisabled();
    expect(add).toHaveAccessibleDescription(REASON);
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it('moves focus to the canvas area, not the body, when the only parked photo is opened', async () => {
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1_000_000),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
    mount(<WorkspaceCarousel />);
    parkLive();
    await act(async () => {
      await handle.owner.closePhoto(handle.owner.workspace.getSnapshot().sessions[1]!.id, async () => 'discard');
    });
    const survivor = screen.getByRole('tab');
    act(() => survivor.focus());
    // Enter is the button's own, so the keypress has to be one a browser would turn into its click.
    await act(async () => {
      await userEvent.setup().keyboard('{Enter}');
    });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(handle.store.getCurrentState().hasImage).toBe(true);
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('leaves the canvas its file drops under the guard for the rest of the page', () => {
    onTestFinished(guardStrayFileDrops());
    mount();
    const over = (target: Element) => {
      const dataTransfer = { types: ['Files'], dropEffect: 'copy' };
      fireEvent.dragOver(target, { dataTransfer });
      return dataTransfer.dropEffect;
    };
    expect(over(screen.getByRole('main'))).toBe('copy');
    expect(over(screen.getByTestId('start-page'))).toBe('copy');
    expect(over(screen.getByTestId('header-file-menu-button'))).toBe('none');
  });

  it('says why Add Photo is unavailable, in both menus', () => {
    const secondPhoto = { enabled: true, available: true, busy: false, unavailableReason: '', openPicker: vi.fn() };
    render(
      <SecondPhotoOpenContext.Provider value={secondPhoto}>
        <FileProvider>
          <StoreProvider>
            <WorkspaceProvider>
              <UnsavedChangesProvider>
                <Probe />
                <DesktopHeader />
                <MobileMenuDrawer isOpen onClose={() => {}} />
              </UnsavedChangesProvider>
            </WorkspaceProvider>
          </StoreProvider>
        </FileProvider>
      </SecondPhotoOpenContext.Provider>
    );
    fileMenu();
    const items = () =>
      ['header-file-add-photo-button', 'mobile-menu-add-photo-button'].map((id) => screen.getByTestId(id));
    for (const item of items()) expect(item).not.toHaveAttribute('aria-describedby');
    parkLive();
    for (const item of items()) {
      expect(item).toBeDisabled();
      expect(item).toHaveAccessibleDescription(REASON);
    }
  });

  it('moves focus to the canvas area when closing again takes the photo row away', async () => {
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1_000_000),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
    mount(<WorkspaceCarousel />);
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => {
      handle.owner.addPhoto({ label: 'b', payload: payload('b') });
    });
    vi.spyOn(getAssetRegistry(), 'disposeDocument').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Close a/ }));
    });
    const retry = screen.getByRole('button', { name: 'Try closing again' });
    act(() => retry.focus());
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('main')).toHaveFocus();
  });
});
