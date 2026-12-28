import { useState } from 'react';
import { WorkspaceProviderWithAuthority } from './contexts/WorkspaceContext.tsx';
import { createEditorAuthority } from './contexts/editor-authority.ts';
// Goes next to App.test.tsx (src/). PEWORK-1421 review addition.
//
// The shell installs the stray-file-drop guard once while it is mounted and removes it when it goes, however often it renders
// and whichever page (landing or editor) it shows. The same mocks as App.test.tsx keep the regions out of the way.
import { act, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { setViewportWidth } from './test/setup.ts';

const dispatch = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = {
    canvasRef: { current: null },
    containerRef: { current: null },
    toolOverlayRef: { current: null },
    rectOverlayRef: { current: null },
    hasImage: false,
    hasUnsavedChanges: false,
    currentArgs: { current: {} },
    toolArgs: { toolName: 'reposition' },
    layers: {},
    toolName: 'reposition',
    totalSize: { width: 800, height: 600 },
    documentId: 'uninitialized',
  };
  return Object.assign(state, { getCurrentState: () => state });
});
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

const guardedCalls = (spy: { mock: { calls: readonly (readonly unknown[])[] } }) =>
  spy.mock.calls.filter(([type]) => type === 'dragover' || type === 'drop');

/** Whether the browser's own default for a file dropped on a bare element of the page was left to run. */
function fileDropIsLeftToTheBrowser() {
  const place = document.body.appendChild(document.createElement('div'));
  try {
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], dropEffect: 'copy' } });
    return place.dispatchEvent(event);
  } finally {
    place.remove();
  }
}

describe('the stray-file-drop guard in the app shell', () => {
  beforeEach(() => {
    storeState.hasImage = false;
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    setViewportWidth(1280, 800);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['the editor', 'true'],
    ['the landing page', null],
  ])('is installed once on %s, kept through renders, and removed whole 50 mounts in a row', (_name, viewed) => {
    if (viewed) localStorage.setItem('lightshopy_landing_viewed', viewed);
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');

    for (let mount = 0; mount < 50; mount += 1) {
      const { unmount, rerender } = render(<App />);
      expect(guardedCalls(added)).toHaveLength((mount + 1) * 2);
      expect(fileDropIsLeftToTheBrowser()).toBe(false);
      for (let again = 0; again < 3; again += 1) rerender(<App />);
      act(() => {
        storeState.hasImage = !storeState.hasImage;
      });
      rerender(<App />);
      expect(guardedCalls(added)).toHaveLength((mount + 1) * 2);
      expect(guardedCalls(removed)).toHaveLength(mount * 2);
      unmount();
      expect(guardedCalls(removed)).toHaveLength((mount + 1) * 2);
      expect(fileDropIsLeftToTheBrowser()).toBe(true);
    }
    for (const call of [...guardedCalls(added), ...guardedCalls(removed)]) expect(call[2]).toBe(true);
  });

  it('is still there, once, under StrictMode, and gone with the app', () => {
    localStorage.setItem('lightshopy_landing_viewed', 'true');
    const { unmount } = render(
      <StrictMode>
        <App />
      </StrictMode>
    );
    expect(fileDropIsLeftToTheBrowser()).toBe(false);
    unmount();
    expect(fileDropIsLeftToTheBrowser()).toBe(true);
  });
});
