import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Main from '../Main.tsx';
import DesktopHeader from '../../DesktopHeader/DesktopHeader.tsx';
import WorkspaceCarousel from '../../PhotoCarousel/WorkspaceCarousel.tsx';
import { MobileMenuDrawer } from '../../Mobile/MobileMenuDrawer.tsx';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { captureDocumentSlice } from '../../../contexts/document-slice.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';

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
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ patchToolArgs: vi.fn() }) }));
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

afterEach(() => {
  loadDocumentFile.mockReset();
  vi.restoreAllMocks();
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
});
