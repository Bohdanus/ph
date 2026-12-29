import WorkspaceCarousel from './components/PhotoCarousel/WorkspaceCarousel.tsx';
import { useEffect, useRef, useState } from 'react';
import Menu from './components/Menu/Menu';
import Footer from './components/Footer/Footer';
import SidebarLeft from './components/SidebarLeft/SidebarLeft';
import SidebarRight from './components/SidebarRight/SidebarRight';
import Main from './components/Main/Main.tsx';
import { MobileShell } from './components/Mobile/MobileShell.tsx';

import { ThemeProvider } from './contexts/ThemeContext';
import { StoreProvider, useStore } from './contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from './contexts/WorkspaceContext.tsx';
import { SecondPhotoProvider } from './contexts/SecondPhotoProvider.tsx';
import { UnsavedChangesProvider } from './contexts/UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave } from './contexts/AutoSaveContext.tsx';
import { CurrentToolProvider } from './contexts/useCurrentTool.tsx';
import { FileProvider } from './contexts/useFile.tsx';
import { SaveDialogLiveStoreBridge } from './contexts/save-dialog-live-store.tsx';
import { KeyboardEventsProvider } from './hooks/useKeyboardEvents.tsx';
import { AppKeyboardShortcuts } from './components/Common/AppKeyboardShortcuts.tsx';
import { SelectionShortcuts } from './components/Common/SelectionShortcuts.tsx';
import { AdjustmentShortcuts } from './components/Common/AdjustmentShortcuts.tsx';
import { ScreenModeShortcuts } from './components/Common/ScreenModeShortcuts.tsx';
import { ErrorBoundary } from './components/Common/ErrorBoundary.tsx';
import { useIsMobileViewport } from './hooks/useMediaQuery.ts';
import { RightPanelVisibilityProvider, useRightPanelVisibility } from './contexts/RightPanelVisibility.tsx';
import { PanelLayoutProvider, usePanelLayout } from './contexts/PanelLayout.tsx';
import { ScreenModeProvider, useScreenMode, type ChromeRegion } from './contexts/ScreenMode.tsx';
import { edgePlacement } from './util/edge-placement.ts';
import { useApp } from './hooks/useApp.ts';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from './testing/e2e-startup.ts';
import { LandingPage } from './components/LandingPage/LandingPage.tsx';
import { FirstRunChooser } from './components/FirstRunChooser/FirstRunChooser.tsx';
import { guardStrayFileDrops } from './util/file-drop-guard.ts';

const LANDING_PAGE_VIEWED_KEY = 'lightshopy_landing_viewed';

const E2E_DEFAULT_BLANK_IMAGE = {
  color: '#ffffff',
  opacity: 1,
  size: { width: 800, height: 600 },
  isBedrock: true,
} as const;

/**
 * Most canvas E2Es use the former clean 800x600 startup document as their baseline.
 * The production app now starts at the home screen; this opt-in restores that baseline
 * only in Vite development when the shared Playwright fixture marks the tab. Keeping
 * the marker in session storage also gives reload tests the same fresh document, while
 * Playwright's per-test browser context prevents it from leaking into another test.
 */
function E2EDefaultDocument() {
  const [{ hasImage }] = useStore();
  const { isCheckingAutosave } = useAutoSave();
  const { setBlankImage } = useApp();
  const startedRef = useRef(false);

  useEffect(() => {
    if (!import.meta.env.DEV || isCheckingAutosave || hasImage || startedRef.current) return;

    try {
      if (window.sessionStorage.getItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY) !== '1') return;
    } catch {
      return;
    }

    startedRef.current = true;
    setBlankImage(E2E_DEFAULT_BLANK_IMAGE, { hasUnsavedChanges: false });
  }, [hasImage, isCheckingAutosave, setBlankImage]);

  return null;
}

/**
 * Each region hides from the grid container rather than from inside its component, so the five
 * components carry one `data-chrome` attribute and no knowledge of screen modes. A hidden item is
 * `display: none`, which an `auto` track collapses to nothing, so the canvas takes the space.
 * Whole literals, because Tailwind only generates classes it finds spelled out in the source.
 */
const HIDE_CHROME_CLASS: Readonly<Record<ChromeRegion, string>> = {
  header: '[&>[data-chrome=header]]:hidden',
  options: '[&>[data-chrome=options]]:hidden',
  tools: '[&>[data-chrome=tools]]:hidden',
  panels: '[&>[data-chrome=panels]]:hidden',
  footer: '[&>[data-chrome=footer]]:hidden',
};

function AppContainer({ firstRun }: { firstRun: boolean }) {
  // The first-run chooser is shell state, not landing-page state: it outlives the landing page that opened it, and
  // it is never persisted. A reload starts a new `App`, so only the click on Start itself can open it.
  const [firstRunPending, setFirstRunPending] = useState(firstRun);
  const chooserFocusRef = useRef<HTMLButtonElement>(null);
  const { isCheckingAutosave, autosaveMetadata } = useAutoSave();
  const [isLayersDrawerOpen, setIsLayersDrawerOpen] = useState(false);
  const [isToolSheetOpen, setIsToolSheetOpen] = useState(false);
  const [{ hasImage, toolName }] = useStore();
  // An image that is already there (restored, opened, created) ends the first run for good. Adjusted during render
  // so the modal never flashes over a document.
  if (hasImage && firstRunPending) setFirstRunPending(false);
  // Held back while the workspace is still being checked for a restorable document or is offering one, so the
  // chooser never competes with the recovery prompt or covers a document about to be restored.
  const firstRunChooserOpen = firstRunPending && !isCheckingAutosave && !autosaveMetadata && !hasImage;
  // A dismissal leaves the ordinary empty editor, so focus goes to its primary action. It is done here, after the
  // commit that lifts `inert`, rather than by the dialog's own focus restore: that one runs while the editor is
  // still inert, and the button's ref is not attached yet when the dialog mounts in the same commit as the editor.
  const wasFirstRunChooserOpen = useRef(false);
  useEffect(() => {
    if (wasFirstRunChooserOpen.current && !firstRunChooserOpen && !hasImage) chooserFocusRef.current?.focus();
    wasFirstRunChooserOpen.current = firstRunChooserOpen;
  }, [firstRunChooserOpen, hasImage]);
  const layout = usePanelLayout();
  const isMobile = useIsMobileViewport();
  const { isOpen: isRightPanelOpen } = useRightPanelVisibility();
  const { visibility } = useScreenMode();
  const hiddenChromeClasses = (Object.keys(HIDE_CHROME_CLASS) as ChromeRegion[])
    .filter((region) => !visibility[region])
    .map((region) => HIDE_CHROME_CLASS[region])
    .join(' ');
  const isDockFullHeight = !toolName || !hasImage || layout.dockSide !== layout.toolsSide;
  const rightPanelPlacement = edgePlacement(layout.dockSide, isDockFullHeight ? 'full' : 'bottom');
  // A full-height dock also takes the footer row, where the photo notices are. While one is up, the dock ends above that
  // row, so its bottom buttons and the notice are both in reach (PEWORK-1421).
  const dockClearsNotices = isDockFullHeight
    ? '[&:has([data-photo-notice])>:is(#right-panel,.right-dock-stand-in)]:[grid-row:3/4]'
    : '';

  // Close both mobile surfaces on leaving the mobile band.
  //
  // The mobile shell is mounted at every width and hidden with `md:hidden`, and
  // `display: none` hides without unmounting — so a surface left open on a phone stays
  // rendered on desktop, and `MobileToolSheet` holds a second live instance of the active
  // tool's options panel next to the one `ToolbarHorizontal` owns: duplicate
  // `id="font-size-input"`, duplicate `id="font-family-select"`, duplicate window Escape
  // listeners. Resetting the flags here, where they live, is the fix; unmounting the shell
  // is not, because the always-mounted design is what keeps the canvas alive across a
  // crossing.
  //
  // Adjusted during render rather than in an effect — React's documented pattern for
  // resetting state on an external change, and it avoids the extra render pass a setState
  // in an effect body costs.
  const [wasMobile, setWasMobile] = useState(isMobile);
  if (wasMobile !== isMobile) {
    setWasMobile(isMobile);
    if (!isMobile) {
      setIsToolSheetOpen(false);
      setIsLayersDrawerOpen(false);
    }
  }

  return (
    // The two side tracks are `auto`, not a fixed `250px`, because the dock's width is now the
    // user's to choose and the tablet collapse still has to work. `SidebarRight` collapses by
    // rendering `display: none`, and a `display: none` item contributes nothing to an `auto`
    // track but 250px of nothing to a fixed one — so the width has to live on the element
    // (`SidebarRight.tsx`) and the track has to stay content-sized. The `max-lg:` override that
    // used to give the tablet band the same width is gone for that reason: the element now
    // carries the width at every width.
    //
    // The `left` and `right` area NAMES are unchanged, and so is the DOM order of the children.
    // Re-docking swaps which component claims which area, which is a grid placement and not a
    // reorder, so the focus order the shell has always had is intact.
    <>
      {import.meta.env.DEV && <E2EDefaultDocument />}
      {firstRunChooserOpen && <FirstRunChooser onClose={() => setFirstRunPending(false)} />}
      {/* Inert, not unmounted, while the first-run chooser is up: the empty editor's own chooser stays rendered
          underneath for the visitor to return to, but nothing in it can be reached or activated. */}
      <div
        inert={firstRunChooserOpen}
        className={`grid h-full grid-rows-[auto_auto_1fr_auto] grid-cols-[auto_1fr_auto] [grid-template-areas:'header_header_header''toolbar_toolbar_toolbar''left_main_right''footer_footer_footer'] max-md:grid-cols-1 max-md:grid-rows-[auto_1fr_auto] max-md:[grid-template-areas:'header''main''bottom'] dark:bg-gray-900 ${hiddenChromeClasses} ${dockClearsNotices}`}
      >
        <AppKeyboardShortcuts />
        <SelectionShortcuts />
        <AdjustmentShortcuts />
        <ScreenModeShortcuts />
        <Menu />
        <SidebarLeft />

        {/* The canvas and the tool sidebar are the two regions that own user work.
          Each is contained on its own so a throw in one still leaves the other,
          the menu and the footer usable. */}
        <ErrorBoundary
          label="Canvas"
          fallbackClassName="relative overflow-y-auto mobile-safe-bottom"
          fallbackStyle={{ gridArea: 'main' }}
        >
          <Main chooserFocusRef={chooserFocusRef} />
        </ErrorBoundary>

        <ErrorBoundary
          label="Right sidebar"
          fallbackClassName={`right-dock-stand-in relative flex min-h-0 flex-col overflow-y-auto bg-gray-100 dark:bg-gray-800 dark:border-gray-700 max-md:hidden ${
            layout.dockSide === 'left' ? 'border-r border-gray-300' : 'border-l border-gray-300'
          } ${isRightPanelOpen && visibility.panels ? rightPanelPlacement : 'hidden'}`}
          fallbackStyle={{ width: layout.effectiveDockWidth }}
        >
          <SidebarRight />
        </ErrorBoundary>
        {/* Below 768px the carousel takes the bottom row. The margins lift it clear of the fixed bar, over the
          padding <main> already reserves for that bar; with no carousel they cancel out. The collapsed tool sheet
          (present with a document and a tool) floats above the bar, so a carousel clears that too. */}
        <div
          data-chrome="footer"
          className={`[grid-area:footer] min-w-0 max-md:relative max-md:-mt-[calc(4rem+env(safe-area-inset-bottom,0px))] max-md:mb-[calc(4rem+env(safe-area-inset-bottom,0px))] max-md:[grid-area:bottom] ${
            toolName && hasImage
              ? 'max-md:has-[[data-testid=photo-carousel-root]]:mb-[calc(7.5rem+env(safe-area-inset-bottom,0px))]'
              : ''
          }`}
        >
          <WorkspaceCarousel />
          <Footer />
        </div>

        {/* Mounted unconditionally and hidden with `md:hidden`, rather than swapped in by a
          `isMobile` ternary.

          A ternary makes crossing 768px an unmount: the two branches are both Fragments, so
          React reconciles them positionally, and every index holds a different element
          type. `<Main>` is at index 4 on desktop and would sit elsewhere on mobile, so the
          canvas — every canvas, every overlay, every in-flight gesture — is destroyed and
          rebuilt. Drag a window under 768px and back, and a desktop user loses a half-drawn
          stroke. The regions already carry `max-md:hidden` precisely so this crossing is a
          pure `display` flip; keeping the mobile shell mounted restores that, and it also
          means the desktop DOM order is unchanged and the mobile shell cannot be blamed
          for a desktop regression.

          Both trees are mounted below and above the boundary, so the mobile shell's store
          subscriptions stay live on desktop. That is a deliberate trade: the store only
          dispatches on discrete events, not per pointer-move, so a handful of extra
          subscribers costs nothing per frame — while a remount costs the user's work. */}
        <MobileShell
          isToolSheetOpen={isToolSheetOpen}
          onToggleToolSheet={() => setIsToolSheetOpen((open) => !open)}
          isLayersOpen={isLayersDrawerOpen}
          onToggleLayers={() => setIsLayersDrawerOpen((open) => !open)}
        />
      </div>
    </>
  );
}

function WorkspaceUnsavedChangesProvider({ children }: { children: React.ReactNode }) {
  const { workspace } = useEditorWorkspace();
  return <UnsavedChangesProvider workspace={workspace}>{children}</UnsavedChangesProvider>;
}

function EditorApp({ firstRun }: { firstRun: boolean }) {
  return (
    <FileProvider>
      <ThemeProvider>
        <StoreProvider>
          {/* FileProvider sits above the store, so its Save dialog reads the live store through this bridge
              (PEWORK-1075). Freshness and current records only: durable export selection is unchanged. */}
          <SaveDialogLiveStoreBridge />
          {/* Directly inside the store, because it reads `hasUnsavedChanges`,
              `currentArgs` and `previewLayers` from it. Above every component that can
              replace the document — the desktop header, the mobile drawer, `Main`'s drop
              handler — and below nothing that needs it. */}
          <WorkspaceProvider>
            <SecondPhotoProvider>
              <WorkspaceUnsavedChangesProvider>
                <KeyboardEventsProvider>
                  <CurrentToolProvider>
                    <AutoSaveProvider>
                      {/* Above `RightPanelVisibilityProvider` and beside it: both are shell state, and
                         neither reads the store. Order between them does not matter. */}
                      <PanelLayoutProvider>
                        <ScreenModeProvider>
                          <RightPanelVisibilityProvider>
                            <AppContainer firstRun={firstRun} />
                          </RightPanelVisibilityProvider>
                        </ScreenModeProvider>
                      </PanelLayoutProvider>
                    </AutoSaveProvider>
                  </CurrentToolProvider>
                </KeyboardEventsProvider>
              </WorkspaceUnsavedChangesProvider>
            </SecondPhotoProvider>
          </WorkspaceProvider>
        </StoreProvider>
      </ThemeProvider>
    </FileProvider>
  );
}

function App() {
  const [showApp, setShowApp] = useState(() => {
    try {
      return window.localStorage.getItem(LANDING_PAGE_VIEWED_KEY) !== null;
    } catch {
      return false;
    }
  });

  // True only for the visit on which Start was clicked. Nothing about it is stored: the landing flag keeps its
  // meaning ("the intro was seen") and a later visit finds no trace of the chooser.
  const [firstRun, setFirstRun] = useState(false);

  // Above the landing page and the editor: every state needs it.
  useEffect(() => guardStrayFileDrops(), []);

  const handleStartClick = () => {
    setFirstRun(true);
    try {
      window.localStorage.setItem(LANDING_PAGE_VIEWED_KEY, 'true');
    } catch {
      // Storage can be disabled. Let the visitor continue; the page may show again next visit.
    }
    setShowApp(true);
  };

  return showApp ? (
    <EditorApp firstRun={firstRun} />
  ) : (
    <ThemeProvider>
      <LandingPage onStart={handleStartClick} />
    </ThemeProvider>
  );
}

export default App;
