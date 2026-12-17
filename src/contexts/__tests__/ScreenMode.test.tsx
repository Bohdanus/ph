import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chromeVisibility,
  nextScreenMode,
  ScreenModeProvider,
  useScreenMode,
  type ChromeVisibility,
  type ScreenMode,
} from '../ScreenMode.tsx';

const ALL_SHOWN: ChromeVisibility = { header: true, options: true, tools: true, panels: true, footer: true };
const NONE_SHOWN: ChromeVisibility = { header: false, options: false, tools: false, panels: false, footer: false };

describe('chromeVisibility', () => {
  it.each<[ScreenMode, boolean, ChromeVisibility]>([
    ['standard', false, ALL_SHOWN],
    ['standard', true, { header: true, options: false, tools: false, panels: false, footer: true }],
    ['full-with-menu', false, { ...ALL_SHOWN, footer: false }],
    ['full-with-menu', true, { header: true, options: false, tools: false, panels: false, footer: false }],
    ['full', false, NONE_SHOWN],
    ['full', true, NONE_SHOWN],
  ])('%s with panels hidden=%s', (mode, panelsHidden, expected) => {
    expect(chromeVisibility(mode, panelsHidden)).toEqual(expected);
  });
});

describe('nextScreenMode', () => {
  it.each<[ScreenMode, 1 | -1, ScreenMode]>([
    ['standard', 1, 'full-with-menu'],
    ['full-with-menu', 1, 'full'],
    ['full', 1, 'standard'],
    ['standard', -1, 'full'],
    ['full', -1, 'full-with-menu'],
    ['full-with-menu', -1, 'standard'],
  ])('steps %s by %i to %s', (mode, direction, expected) => {
    expect(nextScreenMode(mode, direction)).toBe(expected);
  });
});

describe('ScreenModeProvider', () => {
  const wrapper = ({ children }: { children: ReactNode }) => <ScreenModeProvider>{children}</ScreenModeProvider>;
  let fullscreenElement: Element | null;
  const requestFullscreen = vi.fn<() => Promise<void>>();
  const exitFullscreen = vi.fn<() => Promise<void>>();

  const enterBrowserFullscreen = () => {
    fullscreenElement = document.documentElement;
    document.dispatchEvent(new Event('fullscreenchange'));
    return Promise.resolve();
  };

  const leaveBrowserFullscreen = () => {
    fullscreenElement = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  };

  beforeEach(() => {
    fullscreenElement = null;
    requestFullscreen.mockReset().mockImplementation(enterBrowserFullscreen);
    exitFullscreen.mockReset().mockImplementation(async () => leaveBrowserFullscreen());
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenElement });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'fullscreenElement');
    Reflect.deleteProperty(document, 'exitFullscreen');
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  });

  it('starts in standard mode with every region shown', () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    expect(result.current.screenMode).toBe('standard');
    expect(result.current.visibility).toEqual(ALL_SHOWN);
  });

  it('cycles forward through all three modes, asking the browser for fullscreen only for full', async () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    act(() => result.current.cycleScreenMode(1));
    expect(result.current.screenMode).toBe('full-with-menu');
    expect(requestFullscreen).not.toHaveBeenCalled();

    await act(async () => result.current.cycleScreenMode(1));
    expect(result.current.screenMode).toBe('full');
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    await act(async () => result.current.cycleScreenMode(1));
    expect(result.current.screenMode).toBe('standard');
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it('cycles backward from standard straight to full', async () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    await act(async () => result.current.cycleScreenMode(-1));

    expect(result.current.screenMode).toBe('full');
  });

  it('returns to standard when the browser leaves fullscreen on its own (its Esc, its exit bar)', async () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });
    await act(async () => result.current.cycleScreenMode(-1));

    act(() => leaveBrowserFullscreen());

    expect(result.current.screenMode).toBe('standard');
  });

  it('keeps the in-window full mode when the browser refuses fullscreen', async () => {
    requestFullscreen.mockRejectedValue(new Error('denied'));
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    await act(async () => result.current.cycleScreenMode(-1));

    expect(result.current.screenMode).toBe('full');
    expect(result.current.visibility).toEqual(NONE_SHOWN);
  });

  it('keeps the in-window full mode with no Fullscreen API at all, and leaves it on exit', async () => {
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    await act(async () => result.current.cycleScreenMode(-1));
    expect(result.current.screenMode).toBe('full');

    act(() => result.current.exitFullScreen());
    expect(result.current.screenMode).toBe('standard');
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it('ignores a fullscreen change it did not start', () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });
    act(() => result.current.cycleScreenMode(1));

    act(() => leaveBrowserFullscreen());

    expect(result.current.screenMode).toBe('full-with-menu');
  });

  it('leaves a fullscreen grant that lands after the user has already left full mode', async () => {
    let grant: () => void = () => undefined;
    requestFullscreen.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          grant = () => {
            fullscreenElement = document.documentElement;
            resolve();
          };
        })
    );
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    act(() => result.current.cycleScreenMode(-1));
    act(() => result.current.exitFullScreen());
    await act(async () => grant());

    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(result.current.screenMode).toBe('standard');
  });

  it('toggles the panels without changing the screen mode', () => {
    const { result } = renderHook(() => useScreenMode(), { wrapper });

    act(() => result.current.togglePanels());
    expect(result.current.panelsHidden).toBe(true);
    expect(result.current.visibility).toEqual({ ...ALL_SHOWN, options: false, tools: false, panels: false });

    act(() => result.current.togglePanels());
    expect(result.current.visibility).toEqual(ALL_SHOWN);
    expect(result.current.screenMode).toBe('standard');
  });

  describe('fullscreen settlement ownership (PEWORK-588)', () => {
    /** Every request is its own deferred promise, so a test controls which grant lands when. */
    const pending: { grant: () => void; reject: () => void }[] = [];
    const deferRequests = () => {
      pending.length = 0;
      requestFullscreen.mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            pending.push({
              grant: () => {
                fullscreenElement = document.documentElement;
                resolve();
              },
              reject: () => reject(new Error('denied')),
            });
          })
      );
    };

    it('does not let an older grant claim a later full request, nor exit, and a stale exit event while that request is pending is ignored', async () => {
      deferRequests();
      const { result } = renderHook(() => useScreenMode(), { wrapper });

      act(() => result.current.cycleScreenMode(-1)); // full (request 1)
      act(() => result.current.exitFullScreen()); // standard
      act(() => result.current.cycleScreenMode(-1)); // full again (request 2)
      expect(pending).toHaveLength(2);

      await act(async () => pending[0].grant());
      expect(exitFullscreen).not.toHaveBeenCalled();
      // A delayed exit notification from before the second request now arrives, with nothing fullscreen.
      act(() => {
        fullscreenElement = null;
        document.dispatchEvent(new Event('fullscreenchange'));
      });
      expect(result.current.screenMode).toBe('full');

      await act(async () => pending[1].grant());
      expect(result.current.screenMode).toBe('full');

      // Once the current request is settled, a real browser exit still returns to standard.
      act(() => leaveBrowserFullscreen());
      expect(result.current.screenMode).toBe('standard');
    });

    it('exits a late grant when the newest intent is another non-full mode, not only standard', async () => {
      deferRequests();
      const { result } = renderHook(() => useScreenMode(), { wrapper });

      act(() => result.current.cycleScreenMode(-1)); // full
      act(() => result.current.cycleScreenMode(-1)); // full-with-menu
      await act(async () => pending[0].grant());

      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(result.current.screenMode).toBe('full-with-menu');
    });

    it('does not exit a foreign fullscreen element on an unrelated screen-mode transition', () => {
      const { result } = renderHook(() => useScreenMode(), { wrapper });
      const video = document.createElement('video');
      fullscreenElement = video;

      act(() => result.current.cycleScreenMode(1)); // full-with-menu
      act(() => result.current.cycleScreenMode(-1)); // standard

      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(fullscreenElement).toBe(video);
    });

    it('still exits the page it put into fullscreen when leaving full', async () => {
      const { result } = renderHook(() => useScreenMode(), { wrapper });
      await act(async () => result.current.cycleScreenMode(-1));
      expect(fullscreenElement).toBe(document.documentElement);

      act(() => result.current.exitFullScreen());

      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(result.current.screenMode).toBe('standard');
    });

    it('does not read our own exit from full into full-with-menu as the user leaving fullscreen', async () => {
      const { result } = renderHook(() => useScreenMode(), { wrapper });
      await act(async () => result.current.cycleScreenMode(-1)); // owned full

      await act(async () => result.current.cycleScreenMode(1)); // wraps full -> standard
      await act(async () => result.current.cycleScreenMode(1)); // standard -> full-with-menu
      expect(result.current.screenMode).toBe('full-with-menu');

      // The same transition the other way: full-with-menu has no fullscreen of its own to lose.
      await act(async () => result.current.cycleScreenMode(1)); // full-with-menu -> full
      await act(async () => result.current.cycleScreenMode(-1)); // full -> full-with-menu
      expect(exitFullscreen).toHaveBeenCalled();
      expect(result.current.screenMode).toBe('full-with-menu');
    });

    it('still owns the fullscreen an older grant produced when the newer request for the same mode is refused', async () => {
      deferRequests();
      const { result } = renderHook(() => useScreenMode(), { wrapper });

      act(() => result.current.cycleScreenMode(-1)); // full (request 1)
      act(() => result.current.cycleScreenMode(1)); // standard
      act(() => result.current.cycleScreenMode(-1)); // full again (request 2)
      await act(async () => pending[0].grant());
      await act(async () => pending[1].reject());
      expect(result.current.screenMode).toBe('full');

      act(() => leaveBrowserFullscreen());

      expect(result.current.screenMode).toBe('standard');
    });

    it('keeps the in-window fallback when the request is denied, and a later retry can be granted', async () => {
      deferRequests();
      const { result } = renderHook(() => useScreenMode(), { wrapper });

      act(() => result.current.cycleScreenMode(-1));
      await act(async () => pending[0].reject());
      expect(result.current.screenMode).toBe('full');

      act(() => result.current.exitFullScreen());
      act(() => result.current.cycleScreenMode(-1));
      await act(async () => pending[1].grant());
      act(() => leaveBrowserFullscreen());

      expect(result.current.screenMode).toBe('standard');
    });

    it('returns to standard on a genuine exit of the owned fullscreen (Escape)', async () => {
      const { result } = renderHook(() => useScreenMode(), { wrapper });
      await act(async () => result.current.cycleScreenMode(-1));

      act(() => leaveBrowserFullscreen());

      expect(result.current.screenMode).toBe('standard');
    });

    it('fences a grant that lands after the provider was disposed: leaves fullscreen, changes no state', async () => {
      deferRequests();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const view = renderHook(() => useScreenMode(), { wrapper });
      act(() => view.result.current.cycleScreenMode(-1));
      view.unmount();

      await act(async () => pending[0].grant());

      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
    });

    it('leaves fullscreen it owns when the provider unmounts, once', async () => {
      const view = renderHook(() => useScreenMode(), { wrapper });
      await act(async () => view.result.current.cycleScreenMode(-1));

      view.unmount();

      expect(exitFullscreen).toHaveBeenCalledTimes(1);
    });

    it('registers exactly one fullscreenchange listener across repeated transitions and removes it on unmount', async () => {
      const add = vi.spyOn(document, 'addEventListener');
      const remove = vi.spyOn(document, 'removeEventListener');
      const view = renderHook(() => useScreenMode(), { wrapper });
      for (let i = 0; i < 4; i++) {
        await act(async () => view.result.current.cycleScreenMode(1));
      }
      view.unmount();

      const added = add.mock.calls.filter(([type]) => type === 'fullscreenchange').length;
      const removed = remove.mock.calls.filter(([type]) => type === 'fullscreenchange').length;
      expect(added).toBe(1);
      expect(removed).toBe(1);
      add.mockRestore();
      remove.mockRestore();
    });
  });

  it('refuses to be read outside its provider', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => renderHook(() => useScreenMode())).toThrow(/ScreenModeProvider/);
    consoleError.mockRestore();
  });
});
