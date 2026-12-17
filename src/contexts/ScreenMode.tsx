import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Photoshop's three screen modes, in the order `F` cycles them forward and `Shift+F` backward
 * (https://helpx.adobe.com/photoshop/using/default-keyboard-shortcuts.html, "View images").
 *
 *  - `standard` — every piece of shell chrome.
 *  - `full-with-menu` — "a full-screen window with a menu bar ... but no title bar or scroll bars"
 *    (https://helpx.adobe.com/photoshop/using/viewing-images.html). The toolbar, options bar and
 *    panels stay; what goes is the document window's own frame, and in this app that frame's one
 *    piece outside the canvas is the status bar (`Footer`).
 *  - `full` — "no interface elements" (same page): the canvas alone. The browser Fullscreen API is
 *    asked for the whole page, and if it refuses the shell still hides its chrome inside the window.
 */
export const SCREEN_MODES = ['standard', 'full-with-menu', 'full'] as const;
export type ScreenMode = (typeof SCREEN_MODES)[number];

/** The shell regions a screen mode or `Tab` can hide, named for their `data-chrome` attribute. */
export type ChromeRegion = 'header' | 'options' | 'tools' | 'panels' | 'footer';
export type ChromeVisibility = Readonly<Record<ChromeRegion, boolean>>;

/**
 * Which regions show for a screen mode and the `Tab` toggle.
 *
 * "Press Tab to hide all panels, including the Tools panel and Options bar"
 * (https://helpx.adobe.com/photoshop/desktop/get-started/learn-the-basics/hide-show-panels.html).
 * The menu bar is not a panel and stays, and so does the status bar, which belongs to the document
 * window rather than the panel set. `full` hides everything whatever the toggle says.
 */
export function chromeVisibility(mode: ScreenMode, panelsHidden: boolean): ChromeVisibility {
  if (mode === 'full') return { header: false, options: false, tools: false, panels: false, footer: false };

  return {
    header: true,
    options: !panelsHidden,
    tools: !panelsHidden,
    panels: !panelsHidden,
    footer: mode === 'standard',
  };
}

/** `F` steps forward and `Shift+F` back, wrapping at both ends as Photoshop's cycle does. */
export function nextScreenMode(mode: ScreenMode, direction: 1 | -1): ScreenMode {
  const index = SCREEN_MODES.indexOf(mode);
  return SCREEN_MODES[(index + direction + SCREEN_MODES.length) % SCREEN_MODES.length];
}

type ScreenModeContextValue = {
  screenMode: ScreenMode;
  panelsHidden: boolean;
  visibility: ChromeVisibility;
  cycleScreenMode: (direction: 1 | -1) => void;
  exitFullScreen: () => void;
  togglePanels: () => void;
};

const ScreenModeContext = createContext<ScreenModeContextValue | undefined>(undefined);

const requestPageFullscreen = (): Promise<void> => {
  const root = document.documentElement;
  if (typeof root.requestFullscreen !== 'function') return Promise.reject(new Error('Fullscreen API unavailable'));
  return root.requestFullscreen();
};

const exitPageFullscreen = () => {
  // Only the page's own fullscreen is ours to leave: another element (a video the user expanded) that
  // happens to be fullscreen at the moment of a screen-mode change is not something this provider put there.
  if (document.fullscreenElement !== document.documentElement || typeof document.exitFullscreen !== 'function') return;
  // A rejection here means the page already left fullscreen, which is the state being asked for.
  document.exitFullscreen().catch(() => undefined);
};

export const ScreenModeProvider = ({ children }: { children: React.ReactNode }) => {
  const [screenMode, setScreenMode] = useState<ScreenMode>('standard');
  const [panelsHidden, setPanelsHidden] = useState(false);
  // Set only once the browser has granted fullscreen, so a `fullscreenchange` that leaves it is
  // read as the user pressing the browser's own exit (Esc, the exit bar) and not as our request
  // being refused.
  const ownsFullscreenRef = useRef(false);
  // The grant is asynchronous, so the mode can have moved on by the time it lands.
  const requestedModeRef = useRef<ScreenMode>('standard');
  // Every accepted mode change takes a new sequence number, so a settlement can tell whether it still
  // belongs to the latest intent. `pendingSeqRef` is the in-flight fullscreen request of that intent.
  const requestSeqRef = useRef(0);
  const pendingSeqRef = useRef<number | null>(null);
  const disposedRef = useRef(false);

  const applyScreenMode = useCallback((mode: ScreenMode) => {
    requestedModeRef.current = mode;
    setScreenMode(mode);
    const seq = ++requestSeqRef.current;

    if (mode === 'full') {
      pendingSeqRef.current = seq;
      requestPageFullscreen()
        .then(() => {
          if (disposedRef.current) {
            // The provider is gone: nothing may be claimed or changed, but the page was put into
            // fullscreen on its behalf, so leave it.
            exitPageFullscreen();
            return;
          }
          if (requestSeqRef.current === seq) {
            pendingSeqRef.current = null;
            ownsFullscreenRef.current = true;
          } else if (requestedModeRef.current !== 'full') {
            // The latest intent is some other mode: this grant arrived after the user moved on.
            exitPageFullscreen();
          }
          // Otherwise a newer full request exists and settles on its own; an older grant must not
          // claim ownership for it.
        })
        .catch(() => {
          // No permission, no user activation, or no API: the in-window hide still applies.
          if (requestSeqRef.current !== seq) return;
          pendingSeqRef.current = null;
          // An earlier request of this same intent may already have put the page into fullscreen
          // (its grant was left unclaimed for this one to settle). If this one is refused, that
          // fullscreen is still ours, or Esc would leave the shell stuck in `full` with its chrome hidden.
          if (!disposedRef.current && document.fullscreenElement === document.documentElement) {
            ownsFullscreenRef.current = true;
          }
        });
      return;
    }

    pendingSeqRef.current = null;
    ownsFullscreenRef.current = false;
    exitPageFullscreen();
  }, []);

  const cycleScreenMode = useCallback(
    (direction: 1 | -1) => applyScreenMode(nextScreenMode(screenMode, direction)),
    [applyScreenMode, screenMode]
  );

  const exitFullScreen = useCallback(() => applyScreenMode('standard'), [applyScreenMode]);

  const togglePanels = useCallback(() => setPanelsHidden((hidden) => !hidden), []);

  useEffect(() => {
    // The browser consumes `Esc` in fullscreen before any page `keydown`, so this is how that
    // exit reaches the shell; Photoshop's `Esc` returns to Standard Screen Mode the same way.
    const handleFullscreenChange = () => {
      // While a request is in flight any notification may belong to an earlier transition, so only a
      // settled, owned fullscreen can be read as the user leaving it.
      if (pendingSeqRef.current !== null) return;
      if (document.fullscreenElement || !ownsFullscreenRef.current) return;
      ownsFullscreenRef.current = false;
      requestedModeRef.current = 'standard';
      setScreenMode('standard');
    };

    disposedRef.current = false;
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      disposedRef.current = true;
      // Leave only a fullscreen this provider owns or has asked for.
      if (ownsFullscreenRef.current || pendingSeqRef.current !== null) exitPageFullscreen();
      ownsFullscreenRef.current = false;
      pendingSeqRef.current = null;
    };
  }, []);

  const value = useMemo(
    () => ({
      screenMode,
      panelsHidden,
      visibility: chromeVisibility(screenMode, panelsHidden),
      cycleScreenMode,
      exitFullScreen,
      togglePanels,
    }),
    [cycleScreenMode, exitFullScreen, panelsHidden, screenMode, togglePanels]
  );

  return <ScreenModeContext.Provider value={value}>{children}</ScreenModeContext.Provider>;
};

export function useScreenMode(): ScreenModeContextValue {
  const context = useContext(ScreenModeContext);
  if (!context) throw new Error('useScreenMode must be used within a ScreenModeProvider');
  return context;
}
