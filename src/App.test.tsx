import { useState } from 'react';
import { WorkspaceProviderWithAuthority } from './contexts/WorkspaceContext.tsx';
import { createEditorAuthority } from './contexts/editor-authority.ts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { compile } from 'tailwindcss';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import App from './App';
import { setViewportWidth } from './test/setup.ts';
import { edgePlacement } from './util/edge-placement.ts';
import type { useScreenMode } from './contexts/ScreenMode.tsx';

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
const screenModeHandle = vi.hoisted(() => ({ current: null as null | ReturnType<typeof useScreenMode> }));

vi.mock('./components/Menu/Menu', () => ({ default: () => <div>Menu</div> }));
vi.mock('./components/Footer/Footer', () => ({ default: () => <div>Footer</div> }));
vi.mock('./components/SidebarLeft/SidebarLeft', () => ({ default: () => <div>SidebarLeft</div> }));
const sidebarCrash = vi.hoisted(() => ({ on: false }));
vi.mock('./components/SidebarRight/SidebarRight', () => ({
  default: () => {
    if (sidebarCrash.on) throw new Error('the dock failed');
    return <div>SidebarRight</div>;
  },
}));
vi.mock('./components/Main/Main.tsx', () => ({ default: () => <div>Main</div> }));
// Reports the props it was handed, so the surface flags `AppContainer` owns are observable
// without mounting the real mobile tree.
vi.mock('./components/Mobile/MobileShell.tsx', () => ({
  MobileShell: ({
    isToolSheetOpen,
    onToggleToolSheet,
    isLayersOpen,
    onToggleLayers,
  }: {
    isToolSheetOpen?: boolean;
    onToggleToolSheet: () => void;
    isLayersOpen?: boolean;
    onToggleLayers: () => void;
  }) => (
    <div
      data-testid="mobile-shell-props"
      data-tool-sheet={String(Boolean(isToolSheetOpen))}
      data-layers={String(Boolean(isLayersOpen))}
    >
      MobileShell
      <button type="button" onClick={onToggleToolSheet}>
        Tool options
      </button>
      <button type="button" onClick={onToggleLayers}>
        Layers
      </button>
    </div>
  ),
}));
vi.mock('./components/Common/AppKeyboardShortcuts.tsx', () => ({ AppKeyboardShortcuts: () => <div>Shortcuts</div> }));
vi.mock('./components/Common/SelectionShortcuts.tsx', () => ({ SelectionShortcuts: () => null }));
vi.mock('./components/Common/AdjustmentShortcuts.tsx', () => ({ AdjustmentShortcuts: () => null }));
// Renders nothing, so the region order below is unchanged, and hands the test the real
// `ScreenModeProvider`'s value so a mode change can be driven without the keyboard layer.
vi.mock('./components/Common/ScreenModeShortcuts.tsx', async () => {
  const { useScreenMode } = await import('./contexts/ScreenMode.tsx');
  return {
    ScreenModeShortcuts: () => {
      screenModeHandle.current = useScreenMode();
      return null;
    },
  };
});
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

describe('App', () => {
  beforeEach(() => {
    dispatch.mockClear();
    useStoreMock.mockClear();
    storeState.hasImage = false;
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    localStorage.setItem('lightshopy_landing_viewed', 'true');
    setViewportWidth(1280, 800);
  });

  afterEach(() => {
    setViewportWidth(1280, 800);
  });

  it('composes every application region exactly once', () => {
    render(<App />);

    for (const region of ['Menu', 'Footer', 'SidebarLeft', 'SidebarRight', 'Main', 'Shortcuts']) {
      expect(screen.getByText(region)).toBeInTheDocument();
    }
    expect(screen.getAllByText('Main')).toHaveLength(1);
  });

  it('reads the store as a [state, dispatch] tuple', () => {
    render(<App />);

    const [state, storeDispatch] = useStoreMock.mock.results[0].value as [typeof storeState, typeof dispatch];
    expect(state).toBe(storeState);
    expect(storeDispatch).toBe(dispatch);
  });
});

/**
 * The desktop-first contract.
 *
 * Everything above pins app composition and store access. These pin the shell's shape, because
 * that is what a mobile addition can break without any test noticing: presence assertions
 * pass for a region that moved, and a JS breakpoint is a silent remount of the canvas.
 */
describe('App shell layout', () => {
  beforeEach(() => {
    setViewportWidth(1280, 800);
    storeState.hasImage = true;
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    localStorage.setItem('lightshopy_landing_viewed', 'true');
  });

  it('keeps the desktop regions in their original DOM order', () => {
    const { container } = render(<App />);

    // Grid areas place these visually, so the order is free — but it is the order keyboard
    // focus follows, and it is what a careless edit to this JSX silently reorders. The
    // mobile shell is appended last, so desktop focus order is unchanged.
    //
    // Each region's LABEL, not its whole `textContent`: the `MobileShell` mock carries
    // toggle buttons beside its label, so the aggregate text is not the region name.
    const grid = container.firstElementChild as HTMLElement;
    const regions = Array.from(grid.children).map((child) => child.firstChild?.textContent);

    expect(regions).toEqual(['Shortcuts', 'Menu', 'SidebarLeft', 'Main', 'SidebarRight', 'Footer', 'MobileShell']);
  });

  it('hides a region from the grid container by its data-chrome name, without unmounting it', () => {
    const { container } = render(<App />);
    const grid = container.firstElementChild as HTMLElement;

    expect(grid.className).not.toContain('[data-chrome=');

    act(() => screenModeHandle.current!.cycleScreenMode(1));
    expect(grid.className).toContain('[&>[data-chrome=footer]]:hidden');
    expect(grid.className).not.toContain('[&>[data-chrome=header]]:hidden');

    act(() => screenModeHandle.current!.togglePanels());
    for (const region of ['options', 'tools', 'panels']) {
      expect(grid.className).toContain(`[&>[data-chrome=${region}]]:hidden`);
    }
    expect(screen.getByText('Footer')).toBeInTheDocument();
  });

  it('preserves the desktop grid template and adds the tablet column rule', () => {
    const { container } = render(<App />);

    const classes = (container.firstElementChild as HTMLElement).className;

    // The desktop areas are load-bearing: five regions are assigned to `header`, `toolbar`,
    // `left`, `main`, `right` and `footer`, and a dropped area string silently leaves
    // children auto-placed.
    expect(classes).toContain(
      "[grid-template-areas:'header_header_header''toolbar_toolbar_toolbar''left_main_right''footer_footer_footer']"
    );
    expect(classes).toContain('grid-rows-[auto_auto_1fr_auto]');
    // BOTH side tracks are `auto`, at every width. The dock's width is the user's to choose,
    // and the tablet collapse reclaims it by rendering `display: none` — which contributes
    // nothing to an `auto` track and a full 250px of nothing to a fixed one. The former
    // `max-lg:grid-cols-[auto_1fr_auto]` is therefore gone: a single `auto` template at
    // every breakpoint is the same behaviour with one rule instead of two, and the paired
    // assertion below is what it depends on.
    expect(classes).toContain('grid-cols-[auto_1fr_auto]');
    expect(classes).not.toContain('250px');
    // Below the mobile boundary the shell is header / main / bottom.
    expect(classes).toContain("max-md:[grid-template-areas:'header''main''bottom']");
    expect(classes).toContain('max-md:grid-rows-[auto_1fr_auto]');
  });

  // The companion fact — the 250px lives on the dock ELEMENT, not on a track — is asserted in
  // `SidebarRight.test.tsx`, because this file mocks `SidebarRight` out entirely and there is
  // no element here to measure.

  it('mounts the mobile shell on desktop too, so the breakpoint crossing is a CSS flip', () => {
    render(<App />);

    // If this were conditional on a media query, crossing 768px would unmount and rebuild
    // the canvas. Mounting both and hiding with `md:hidden` keeps the crossing free of
    // React work, which is how it worked before the mobile shell existed.
    expect(screen.getByText('MobileShell')).toBeInTheDocument();
  });

  it('does not remount the canvas when the viewport crosses the mobile boundary', () => {
    render(<App />);
    const before = screen.getByText('Main');

    // `useStore` is a hook of the store tree, so its call count is a lower bound on the
    // renders that reached it. The node-identity checks below are only worth anything if a
    // crossing RE-RENDERS: identity is trivially preserved when nothing happened at all,
    // so a `setViewportWidth` that stopped delivering its `change` event, or a shell
    // that stopped subscribing, would leave all five of these assertions green while
    // the boundary stopped doing anything.
    const renders = () => useStoreMock.mock.calls.length;

    const step = (width: number, rerendered: boolean) => {
      const beforeCrossing = renders();
      act(() => {
        setViewportWidth(width);
      });
      expect({ width, rerendered: renders() > beforeCrossing }).toEqual({ width, rerendered });
      // Whatever the render count did, the canvas is the same DOM node throughout.
      expect(screen.getByText('Main')).toBe(before);
    };

    step(500, true);
    step(1600, true);

    // Crossing the tablet band changes RightPanelVisibilityProvider context, so
    // AppContainer re-renders. The canvas must remain the same node regardless.
    step(900, true);
    step(500, true);
    step(1280, true);
  });

  it('renders the same region set at every width, because hiding is not unmounting', () => {
    for (const width of [360, 767, 768, 900, 1023, 1024, 1600]) {
      setViewportWidth(width);

      const view = render(<App />);
      for (const region of ['Menu', 'Footer', 'SidebarLeft', 'SidebarRight', 'Main', 'MobileShell']) {
        expect({ width, region, present: screen.queryByText(region) !== null }).toEqual({
          width,
          region,
          present: true,
        });
      }
      view.unmount();
    }
  });
});

/**
 * Crossing the mobile boundary must not leave mobile UI rendered on the desktop path.
 *
 * Both trees are mounted and `md:hidden` decides which shows, so the crossing costs no React
 * work — but `display: none` hides without unmounting. A surface left open on a phone
 * therefore stayed mounted on desktop, and `MobileToolSheet` held a second live instance of
 * the active tool's options panel next to the one `ToolbarHorizontal` owns: duplicate
 * `id="font-size-input"`, duplicate `id="font-family-select"`, duplicate window Escape listeners.
 *
 * `MobileShell` is mocked here, so the assertions are on the flags this component owns.
 */
describe('App mobile surface reset', () => {
  beforeEach(() => {
    setViewportWidth(500, 800);
    storeState.hasImage = true;
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    localStorage.setItem('lightshopy_landing_viewed', 'true');
  });

  afterEach(() => setViewportWidth(1280, 800));

  const openMobileSurfaces = async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Tool options' }));
    return user;
  };

  it('closes the tool sheet and the layers drawer when the viewport widens', async () => {
    await openMobileSurfaces();
    await userEvent.click(screen.getByRole('button', { name: 'Layers' }));
    expect(screen.getByTestId('mobile-shell-props')).toHaveAttribute('data-layers', 'true');

    // The real `MobileShell` is what exposes these ids, so this pair is asserted through the
    // mock's contract: the props it received must go back to closed.
    const shell = () => screen.getByTestId('mobile-shell-props');
    expect(shell()).toHaveAttribute('data-tool-sheet', 'true');

    act(() => {
      setViewportWidth(1280);
    });

    expect(shell()).toHaveAttribute('data-tool-sheet', 'false');
    expect(shell()).toHaveAttribute('data-layers', 'false');
  });

  it('leaves the surfaces closed when the crossing happens with them already closed', () => {
    render(<App />);

    act(() => {
      setViewportWidth(1280);
    });

    const shell = screen.getByTestId('mobile-shell-props');
    expect(shell).toHaveAttribute('data-tool-sheet', 'false');
    expect(shell).toHaveAttribute('data-layers', 'false');
  });
});

describe('a file dragged where nothing takes it', () => {
  beforeEach(() => {
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
  });

  /** An element of its own on the page, gone with the test. */
  function place<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Record<string, string> = {}) {
    const element = document.body.appendChild(document.createElement(tag));
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    onTestFinished(() => element.remove());
    return element;
  }

  /** Whether the browser's own default, opening the file, was left to run. */
  function drag(target: Node, types: string[] = ['Files']) {
    const over = { types, dropEffect: 'copy' };
    const openedByDragOver = fireEvent.dragOver(target, { dataTransfer: over });
    const openedByDrop = fireEvent.drop(target, { dataTransfer: { types, dropEffect: 'copy' } });
    return { left: openedByDragOver && openedByDrop, cursor: over.dropEffect };
  }

  it.each([
    ['the editor', 'true'],
    ['the landing page', null],
  ])('is refused on %s with a no-drop cursor, until the app goes', (_name, viewed) => {
    if (viewed) localStorage.setItem('lightshopy_landing_viewed', viewed);
    const { unmount } = render(<App />);
    const header = place('div');

    expect(drag(header)).toEqual({ left: false, cursor: 'none' });
    expect(drag(header.appendChild(document.createTextNode('name')))).toEqual({ left: false, cursor: 'none' });
    unmount();
    expect(drag(header)).toEqual({ left: true, cursor: 'copy' });
  });

  it('refuses the drop itself, not only the hover', () => {
    render(<App />);
    expect(fireEvent.drop(place('div'), { dataTransfer: { types: ['Files'], dropEffect: 'copy' } })).toBe(false);
  });

  it('is refused under a handler that stops propagation', () => {
    render(<App />);
    const row = place('div');
    for (const type of ['dragover', 'drop']) row.addEventListener(type, (event) => event.stopPropagation());

    expect(drag(row)).toEqual({ left: false, cursor: 'none' });
  });

  it('leaves the canvas, an enabled file input and a drag without files alone', () => {
    render(<App />);
    const canvas = place('div', { 'data-file-drop-target': '' }).appendChild(document.createElement('canvas'));

    const label = canvas.parentElement!.appendChild(document.createTextNode('name'));
    for (const target of [canvas, label, place('input', { type: 'file' })]) {
      expect(drag(target)).toEqual({ left: true, cursor: 'copy' });
    }
    expect(drag(place('div'), ['application/x-layer-id'])).toEqual({ left: true, cursor: 'copy' });
    expect(drag(place('input', { type: 'file', disabled: '' }))).toEqual({ left: false, cursor: 'none' });
  });
});

/**
 * PEWORK-1421: a full-height dock ends above the photo notices. The dock reaches down over the footer row, where a notice is
 * drawn; while one is up the shell moves the dock's bottom edge up a row, so the notice and the dock's bottom buttons are both in
 * reach. jsdom has no layout, so the rule is held where it can be: the class the shell gives its grid in each state of the
 * document and tool, and the cascade of the stylesheet Tailwind builds from exactly those classes. e2e/pressure-close-shell.spec.ts
 * measures what covers what.
 */
const DOCK_RULE = '[&:has([data-photo-notice])>:is(#right-panel,.right-dock-stand-in)]:[grid-row:3/4]';

function shellGrid(container: HTMLElement) {
  return container.firstElementChild as HTMLElement;
}

describe('the dock above photo notices', () => {
  beforeEach(() => {
    useStoreMock.mockImplementation(() => [storeState, dispatch]);
    localStorage.clear();
    localStorage.setItem('lightshopy_landing_viewed', 'true');
    setViewportWidth(1280, 800);
  });

  afterEach(() => {
    storeState.hasImage = false;
    storeState.toolName = 'reposition';
    sidebarCrash.on = false;
    vi.restoreAllMocks();
    document.head.querySelectorAll('style[data-dock-test]').forEach((style) => style.remove());
  });

  it('is in the shell grid whether or not a photo and a tool are there, because the dock is always the full height', () => {
    for (const [hasImage, toolName] of [
      [false, 'reposition'],
      [false, ''],
      [true, ''],
      [true, 'reposition'],
    ] as const) {
      storeState.hasImage = hasImage;
      storeState.toolName = toolName;
      const { container, unmount } = render(<App />);
      expect(shellGrid(container).className, `image ${hasImage}, tool "${toolName}"`).toContain(DOCK_RULE);
      unmount();
    }
  });

  it('keeps the stand-in for a dock that failed on the same full-height rows', () => {
    storeState.hasImage = true;
    storeState.toolName = 'reposition';
    sidebarCrash.on = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container } = render(<App />);
    const fallback = screen.getByTestId('error-boundary-fallback');
    expect(shellGrid(container).contains(fallback)).toBe(true);
    for (const token of edgePlacement('right', 'full').split(/\s+/)) expect(fallback.className).toContain(token);
    expect(fallback.className).not.toContain(edgePlacement('right', 'bottom'));
  });

  it('moves the dock from the rows 3 to 5 to the row 3 while a notice is in the footer, and back when it goes', async () => {
    storeState.hasImage = true;
    storeState.toolName = 'reposition';
    const { container } = render(<App />);
    const grid = shellGrid(container);
    const dock = grid.appendChild(document.createElement('aside'));
    dock.id = 'right-panel';
    const placement = edgePlacement('right', 'full');
    dock.className = placement;

    const compiler = await compile('@tailwind utilities;');
    const style = document.head.appendChild(document.createElement('style'));
    style.setAttribute('data-dock-test', '');
    style.textContent = compiler.build([...grid.className.split(/\s+/), ...placement.split(/\s+/)].filter(Boolean));

    const footer = grid.querySelector('[data-chrome="footer"]')!;
    const row = () => getComputedStyle(dock).getPropertyValue('grid-row');
    expect(row()).toBe('3/5');
    const notice = footer.appendChild(document.createElement('div'));
    notice.setAttribute('data-photo-notice', '');
    expect(row()).toBe('3/4');
    notice.remove();
    expect(row()).toBe('3/5');
    // Only a notice marks it: any other element in the footer leaves the dock where it is.
    footer.appendChild(document.createElement('div')).setAttribute('role', 'alert');
    expect(row()).toBe('3/5');
  });

  it('ends the stand-in for a failed dock above the notice row too', async () => {
    storeState.hasImage = true;
    storeState.toolName = 'reposition';
    sidebarCrash.on = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container } = render(<App />);
    const grid = shellGrid(container);
    const fallback = screen.getByTestId('error-boundary-fallback');

    const compiler = await compile('@tailwind utilities;');
    const style = document.head.appendChild(document.createElement('style'));
    style.setAttribute('data-dock-test', '');
    style.textContent = compiler.build(
      [...grid.className.split(/\s+/), ...fallback.className.split(/\s+/)].filter(Boolean)
    );

    const row = () => getComputedStyle(fallback).getPropertyValue('grid-row');
    expect(row()).toBe('3/5');
    const notice = grid.querySelector('[data-chrome="footer"]')!.appendChild(document.createElement('div'));
    notice.setAttribute('data-photo-notice', '');
    expect(row()).toBe('3/4');
  });
});
