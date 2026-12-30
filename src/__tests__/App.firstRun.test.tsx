import { useState } from 'react';
import { WorkspaceProviderWithAuthority } from '../contexts/WorkspaceContext.tsx';
import { createEditorAuthority } from '../contexts/editor-authority.ts';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { forwardRef, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App.tsx';

/**
 * The first-run chooser as the shell hosts it. The editor's heavy regions are stubs and the providers pass their
 * children through, because what is under test is the host: when the modal opens, what stays reachable beneath it,
 * and what a later visit finds. The chooser itself is the real component, driven through the real
 * `useImageChooser` over mocked `useApp` / `useFile` entry points.
 */
const LANDING_KEY = 'lightshopy_landing_viewed';

const setBlankImage = vi.hoisted(() => vi.fn());
// An admitted New moves the import revision; the chooser reports completion only for one that did (PEWORK-1748).
const importRevision = vi.hoisted(() => ({ current: 0 }));
const openNewImageDialog = vi.hoisted(() => vi.fn());
const openLoadImageDialog = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = { hasImage: false, toolName: null as string | null, documentId: 'uninitialized' };
  return Object.assign(state, { getCurrentState: () => state, isWorkspaceShell: () => false });
});
const autosaveState = vi.hoisted(() => ({
  isCheckingAutosave: false,
  autosaveMetadata: null as object | null,
}));
const passthrough = vi.hoisted(
  () =>
    ({ children }: { children?: ReactNode }) =>
      children
);

vi.mock('../hooks/useApp.ts', () => ({
  useApp: () => ({ setBlankImage, setImageFromUpload: vi.fn() }),
  documentImportRevision: () => importRevision.current,
  overtakeDocumentImports: vi.fn(),
}));
vi.mock('../contexts/useFile.tsx', () => ({
  FileProvider: passthrough,
  // The one open custody (PEWORK-1748) is free: a New takes a hold and gives it back.
  useFile: () => ({
    openNewImageDialog,
    openLoadImageDialog,
    reserveOpen: () => ({ isLive: () => true, release: () => undefined }),
  }),
  useOptionalFile: () => undefined,
}));
vi.mock('../contexts/StoreContext.tsx', () => ({
  StoreProvider: passthrough,
  WorkspaceProvider: ({ children }: { children: React.ReactNode }) => {
    const [authority] = useState(createEditorAuthority);
    return <WorkspaceProviderWithAuthority authority={authority}>{children}</WorkspaceProviderWithAuthority>;
  },
  useStore: () => [storeState, vi.fn()],
}));
vi.mock('../contexts/AutoSaveContext.tsx', () => ({
  AutoSaveProvider: passthrough,
  useAutoSave: () => autosaveState,
}));
vi.mock('../contexts/ThemeContext', () => ({ ThemeProvider: passthrough }));
vi.mock('../contexts/UnsavedChangesContext.tsx', () => ({ UnsavedChangesProvider: passthrough }));
vi.mock('../contexts/useCurrentTool.tsx', () => ({ CurrentToolProvider: passthrough }));
vi.mock('../hooks/useKeyboardEvents.tsx', () => ({ KeyboardEventsProvider: passthrough }));
vi.mock('../contexts/RightPanelVisibility.tsx', () => ({
  RightPanelVisibilityProvider: passthrough,
  useRightPanelVisibility: () => ({ isOpen: true }),
}));
vi.mock('../contexts/PanelLayout.tsx', () => ({
  PanelLayoutProvider: passthrough,
  usePanelLayout: () => ({ dockSide: 'right', toolsSide: 'left', effectiveDockWidth: 250 }),
}));
vi.mock('../contexts/ScreenMode.tsx', () => ({
  ScreenModeProvider: passthrough,
  useScreenMode: () => ({
    visibility: { header: true, options: true, tools: true, panels: true, footer: true },
  }),
}));
vi.mock('../hooks/useMediaQuery.ts', () => ({ useIsMobileViewport: () => false }));
vi.mock('../components/Common/AppKeyboardShortcuts.tsx', () => ({ AppKeyboardShortcuts: () => null }));
vi.mock('../components/Common/SelectionShortcuts.tsx', () => ({ SelectionShortcuts: () => null }));
vi.mock('../components/Common/AdjustmentShortcuts.tsx', () => ({ AdjustmentShortcuts: () => null }));
vi.mock('../components/Common/ScreenModeShortcuts.tsx', () => ({ ScreenModeShortcuts: () => null }));
vi.mock('../components/Menu/Menu', () => ({ default: () => <header data-testid="menu-stub" /> }));
vi.mock('../components/Footer/Footer', () => ({ default: () => <footer data-testid="footer-stub" /> }));
vi.mock('../components/SidebarLeft/SidebarLeft', () => ({ default: () => null }));
vi.mock('../components/SidebarRight/SidebarRight', () => ({ default: () => null }));
vi.mock('../components/Mobile/MobileShell.tsx', () => ({ MobileShell: () => null }));
vi.mock('../components/Main/Main.tsx', () => ({
  default: forwardRef(function MainStub(
    { chooserFocusRef }: { chooserFocusRef?: Ref<HTMLButtonElement> },
    _ref: Ref<unknown>
  ) {
    return (
      <main data-testid="main-stub">
        <section data-testid="start-page">
          <button data-testid="empty-editor-custom" ref={chooserFocusRef} type="button">
            Custom size…
          </button>
        </section>
      </main>
    );
  }),
}));

beforeEach(() => {
  importRevision.current = 0;
  setBlankImage.mockImplementation(() => {
    importRevision.current += 1;
  });
  window.localStorage.clear();
  window.sessionStorage.clear();
  storeState.hasImage = false;
  autosaveState.isCheckingAutosave = false;
  autosaveState.autosaveMetadata = null;
  openNewImageDialog.mockResolvedValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start' }));
const chooser = () => screen.getByRole('dialog', { name: 'Create a new image' });
const editorGrid = () => screen.getByTestId('menu-stub').parentElement as HTMLElement;

describe('first run', () => {
  it('shows the landing page and no dialog before Start', () => {
    render(<App />);

    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('main-stub')).toBeNull();
  });

  it('opens exactly one modal chooser over the editor when Start is clicked, and stores the existing flag', () => {
    render(<App />);

    start();

    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(chooser()).getByRole('button', { name: 'Custom size…' })).toHaveFocus();
    expect(window.localStorage.getItem(LANDING_KEY)).toBe('true');
    // Nothing else was persisted for the chooser.
    expect(window.localStorage.length).toBe(1);
  });

  it('makes the empty editor underneath inert while the modal is open', () => {
    render(<App />);

    start();

    expect(editorGrid()).toHaveAttribute('inert');
    expect(editorGrid()).toContainElement(screen.getByTestId('start-page'));
  });

  it('does not open a second dialog when Start is activated twice', () => {
    render(<App />);
    const button = screen.getByRole('button', { name: 'Start' });

    fireEvent.click(button);
    fireEvent.click(button);

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('keeps the ordinary empty editor, usable, after the modal is dismissed', () => {
    render(<App />);
    start();

    fireEvent.keyDown(chooser(), { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(editorGrid()).not.toHaveAttribute('inert');
    expect(screen.getByTestId('start-page')).toBeInTheDocument();
    expect(setBlankImage).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(LANDING_KEY)).toBe('true');
  });

  it('returns focus to the empty editor chooser after the modal is dismissed', async () => {
    render(<App />);
    start();

    fireEvent.click(within(chooser()).getByRole('button', { name: 'Close' }));
    await act(async () => undefined);

    expect(screen.getByTestId('empty-editor-custom')).toHaveFocus();
  });

  it('closes the modal once a choice has created a document', () => {
    render(<App />);
    start();

    fireEvent.click(within(chooser()).getByTestId('main-preset-landscape-button'));

    expect(setBlankImage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not reopen after it was dismissed and the editor re-renders', () => {
    const { rerender } = render(<App />);
    start();
    fireEvent.keyDown(chooser(), { key: 'Escape' });

    rerender(<App />);

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('never opens for a returning visitor', () => {
    window.localStorage.setItem(LANDING_KEY, 'true');

    render(<App />);

    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(editorGrid()).not.toHaveAttribute('inert');
    expect(screen.getByTestId('start-page')).toBeInTheDocument();
  });

  it('never opens over a document that is already there', () => {
    storeState.hasImage = true;
    render(<App />);

    start();

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(editorGrid()).not.toHaveAttribute('inert');
  });

  it('waits for the autosave check, and for a recovery offer, before opening', () => {
    autosaveState.isCheckingAutosave = true;
    const { rerender } = render(<App />);
    start();
    expect(screen.queryByRole('dialog')).toBeNull();

    autosaveState.isCheckingAutosave = false;
    autosaveState.autosaveMetadata = {};
    rerender(<App />);
    expect(screen.queryByRole('dialog')).toBeNull();

    autosaveState.autosaveMetadata = null;
    rerender(<App />);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('closes for good when a document appears while it is open', () => {
    const { rerender } = render(<App />);
    start();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    storeState.hasImage = true;
    rerender(<App />);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Even if the document goes away again (a closed document), the first run is over.
    storeState.hasImage = false;
    rerender(<App />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still starts when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    render(<App />);

    start();

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    vi.restoreAllMocks();
  });
});
