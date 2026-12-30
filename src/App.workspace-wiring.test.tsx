import { useState } from 'react';
import { WorkspaceProviderWithAuthority } from './contexts/WorkspaceContext.tsx';
import { createEditorAuthority } from './contexts/editor-authority.ts';
// Reviewer proposal for PEWORK-628 (commits f0615d482, 8f41f34d8, 6b9798da2). Goes at src/App.workspace-wiring.test.tsx. Passes at HEAD.
// Why: with App.tsx reverted to its parent of f0615d482 (no WorkspaceProvider, no workspace-fed unload guard, no carousel) ALL
// 392 tests of the batch still pass: nothing proves the three production wirings. Kills mutants M66 (the unload guard is mounted
// without the workspace, so a dirty parked photo no longer prompts on page unload) and M67 (WorkspaceCarousel is not mounted).
// Same module mocks as src/App.test.tsx; the real WorkspaceProvider runs over the mocked store.
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { setViewportWidth } from './test/setup.ts';

type Snapshot = { activeId: string | null; sessions: readonly { id: string; data: { documentId?: string } }[] };
const dispatch = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = {
    canvasRef: { current: null },
    containerRef: { current: null },
    toolOverlayRef: { current: null },
    rectOverlayRef: { current: null },
    hasImage: true,
    hasUnsavedChanges: false,
    currentArgs: { current: {} },
    toolArgs: { toolName: 'reposition' },
    layers: {},
    toolName: 'reposition',
    fileName: 'a.png',
    totalSize: { width: 800, height: 600 },
    documentId: 'doc-a',
    documentRevision: 1,
    branchRevision: 0,
    history: [],
    historyIndex: 0,
    deletedLayers: {},
    activeLayerId: null,
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    selections: [],
    activeSelectionId: null,
    selectionDraft: { status: 'idle' },
    selectionCleared: null,
    durableDocument: null,
    durableStatus: 'current',
    durableDiagnostics: [],
    durablePresentation: {},
    durableRenderProjection: null,
    renderSelector: {},
  };
  return Object.assign(state, { getCurrentState: () => state });
});
const captured = vi.hoisted(() => ({ workspace: undefined as undefined | { getSnapshot: () => Snapshot } }));
const useStoreMock = vi.hoisted(() => vi.fn());

vi.mock('./components/Menu/Menu', () => ({ default: () => <div>Menu</div> }));
vi.mock('./components/Footer/Footer', () => ({ default: () => <div>Footer</div> }));
vi.mock('./components/SidebarLeft/SidebarLeft', () => ({ default: () => <div>SidebarLeft</div> }));
vi.mock('./components/SidebarRight/SidebarRight', () => ({ default: () => <div>SidebarRight</div> }));
vi.mock('./components/Main/Main.tsx', () => ({ default: () => <div>Main</div> }));
vi.mock('./components/Mobile/MobileShell.tsx', () => ({ MobileShell: () => <div>MobileShell</div> }));
vi.mock('./components/Common/AppKeyboardShortcuts.tsx', () => ({ AppKeyboardShortcuts: () => <div>Shortcuts</div> }));
vi.mock('./components/Common/SelectionShortcuts.tsx', () => ({ SelectionShortcuts: () => null }));
vi.mock('./components/Common/AdjustmentShortcuts.tsx', () => ({ AdjustmentShortcuts: () => null }));
vi.mock('./components/Common/ScreenModeShortcuts.tsx', () => ({ ScreenModeShortcuts: () => null }));
vi.mock('./components/PhotoCarousel/WorkspaceCarousel.tsx', () => ({
  default: () => <div data-testid="workspace-carousel-mount" />,
}));
vi.mock('./contexts/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}));
vi.mock('./contexts/StoreContext.tsx', () => ({
  StoreProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  WorkspaceProvider: ({ children }: { children: React.ReactNode }) => {
    const [authority] = useState(createEditorAuthority);
    return <WorkspaceProviderWithAuthority authority={authority}>{children}</WorkspaceProviderWithAuthority>;
  },
  useStore: () => useStoreMock(),
}));
vi.mock('./contexts/useCurrentTool.tsx', () => ({
  CurrentToolProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useCurrentTool: () => ({ toolArgs: storeState.toolArgs, getToolArgsForCommit: () => null }),
}));
vi.mock('./contexts/useFile.tsx', () => ({
  FileProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  // No file context in this tree: Add Photo holds no Open custody here.
  useOptionalFile: () => undefined,
}));
vi.mock('./hooks/useKeyboardEvents.tsx', () => ({
  KeyboardEventsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./contexts/UnsavedChangesContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./contexts/UnsavedChangesContext.tsx')>();
  return {
    ...actual,
    UnsavedChangesProvider: (props: Parameters<typeof actual.UnsavedChangesProvider>[0]) => {
      captured.workspace = props.workspace as typeof captured.workspace;
      return <actual.UnsavedChangesProvider {...props} />;
    },
  };
});

describe('App mounts the multi-photo workspace pieces', () => {
  beforeEach(() => {
    captured.workspace = undefined;
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    localStorage.setItem('lightshopy_landing_viewed', 'true');
    setViewportWidth(1280, 800);
  });

  it('hands the unload guard the workspace owner registry, which already holds the live photo', () => {
    render(<App />);
    expect(captured.workspace).toBeDefined();
    const snapshot = captured.workspace!.getSnapshot();
    expect(snapshot.sessions.map((session) => session.data.documentId)).toEqual(['doc-a']);
    expect(snapshot.activeId).toBe(snapshot.sessions[0]!.id);
  });

  it('mounts the carousel in the footer chrome cell, directly under the grid and ahead of the footer', () => {
    const { container } = render(<App />);
    const mount = screen.getByTestId('workspace-carousel-mount');
    const cell = mount.parentElement!;
    expect(cell).toHaveAttribute('data-chrome', 'footer');
    expect(cell.className).toContain('[grid-area:footer]');
    // Below 768px the template has no footer area: the cell takes the bottom row, clear of the fixed bar.
    expect(cell).toHaveClass(
      'max-md:[grid-area:bottom]',
      'max-md:relative',
      'max-md:-mt-[calc(4rem+env(safe-area-inset-bottom,0px))]',
      'max-md:mb-[calc(4rem+env(safe-area-inset-bottom,0px))]',
      // The store mock has a document and a tool, so the collapsed tool sheet is up.
      'max-md:has-[[data-testid=photo-carousel-root]]:mb-[calc(7.5rem+env(safe-area-inset-bottom,0px))]'
    );
    expect(cell.parentElement).toBe(container.firstElementChild);
    expect(Array.from(cell.children).map((child) => child.textContent)).toEqual(['', 'Footer']);
  });
});
