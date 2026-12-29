// PEWORK-1870: the autosave notice's buttons keep their Enter. The crop tool listens at window capture, ahead of a
// button's native activation, so a pending crop took the key and the notice could not be dismissed from the keyboard.
// The lasso tools yield to a focused button through the shortcut hook (PEWORK-1871); their registration is mirrored here
// against the real notice. The real slot ownership runs against a lock another tab holds.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider } from '../../../contexts/AutoSaveContext.tsx';
import { AUTOSAVE_SLOT_LOCK_NAME } from '../../../contexts/autosave-slot-ownership.ts';
import { PanelLayoutProvider } from '../../../contexts/PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../../../contexts/RightPanelVisibility.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { StrictWebLocks, installWebLocks } from '../../../contexts/__tests__/fake-web-locks.ts';
import { useApp } from '../../../hooks/useApp.ts';
import { KeyboardEventsProvider, useKeyDownShortcut } from '../../../hooks/useKeyboardEvents.tsx';
import Crop from '../../ToolbarsRight/Crop/Crop.tsx';
import Main from '../Main.tsx';

// The global setup gives every suite a tab that owns the slot at once; this one needs the real module.
vi.mock('../../../contexts/autosave-slot-ownership.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/autosave-slot-ownership.ts')>()),
}));
// jsdom has no IndexedDB. A tab without the slot never opens it; it only has to count as available.
vi.mock('../../../contexts/autosave-storage.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/autosave-storage.ts')>()),
  isAutosaveAvailable: () => true,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  tool: ReturnType<typeof useCurrentTool>;
};
const claimed = vi.fn();
/** Registered as the lasso tools register their Enter, and standing where they stand: under the shortcut provider. */
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const tool = useCurrentTool();
  useKeyDownShortcut({
    key: 'Enter',
    preventDefault: true,
    mutatesDocument: false,
    onKeyDown: claimed,
  });
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, tool });
  });
  return null;
}

const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
const live = () => probe.store.getCurrentState();
const picture = () => ({ historyIndex: live().historyIndex, frame: live().documentFrame });
const pendingRect = () => (probe.tool.toolArgs as { rect?: unknown }).rect;
const RECT = { x1: 5, y1: 5, x2: 25, y2: 20 };
const notice = () => screen.queryByTestId('autosave-slot-notice');
const dismiss = () => screen.getByRole('button', { name: 'Dismiss autosave notice' });
const indicator = () => screen.getByTestId('autosave-slot-indicator');

let restoreLocks: () => void;
beforeEach(async () => {
  claimed.mockReset();
  const locks = new StrictWebLocks();
  restoreLocks = installWebLocks(locks);
  // Another tab holds the recovery slot for the whole test.
  void locks.request(
    AUTOSAVE_SLOT_LOCK_NAME,
    () =>
      new Promise<never>(() => {
        // Never settles: the slot stays taken.
      })
  );
  render(
    <FileProvider>
      <StoreProvider>
        <UnsavedChangesProvider>
          <KeyboardEventsProvider>
            <CurrentToolProvider>
              <AutoSaveProvider>
                <PanelLayoutProvider>
                  <RightPanelVisibilityProvider>
                    <Probe />
                    <Crop />
                    <Main />
                  </RightPanelVisibilityProvider>
                </PanelLayoutProvider>
              </AutoSaveProvider>
            </CurrentToolProvider>
          </KeyboardEventsProvider>
        </UnsavedChangesProvider>
      </StoreProvider>
    </FileProvider>
  );
  await flush();
  act(() => {
    probe.app.setBlankImage({ color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true });
  });
  await flush();
  act(() => probe.dispatch({ type: 'SET_TOOL_NAME', payload: 'crop' }));
  await flush();
  act(() => probe.tool.setToolArgs({ toolName: 'crop', rect: RECT, preRatioRect: null, aspectRatio: null }));
  await flush();
  // The notice waits out a short grace, for a reload that is granted the slot at once.
  await screen.findByTestId('autosave-slot-notice', {}, { timeout: 5_000 });
  expect(pendingRect()).toEqual(RECT);
});

afterEach(() => {
  cleanup();
  restoreLocks();
});

describe('Enter on the autosave notice with a crop pending', () => {
  it('dismisses the notice, then reopens it from the indicator, and leaves the draft alone', async () => {
    const user = userEvent.setup();
    const before = picture();
    act(() => dismiss().focus());
    await user.keyboard('{Enter}');
    expect(notice()).not.toBeInTheDocument();
    expect(indicator()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(notice()).toBeInTheDocument();
    expect(dismiss()).toHaveFocus();
    expect(picture()).toEqual(before);
    expect(pendingRect()).toEqual(RECT);
    expect(claimed).not.toHaveBeenCalled();
  });

  it('keeps notice Escape local, then cancels on canvas Escape', async () => {
    const user = userEvent.setup();
    const before = picture();
    act(() => dismiss().focus());
    await user.keyboard('{Escape}');
    expect(pendingRect()).toEqual(RECT);
    screen.getByTestId('workspace-container').focus();
    await user.keyboard('{Escape}');
    expect(pendingRect()).toBeNull();
    expect(picture()).toEqual(before);
  });

  it('still applies the crop on Enter away from the notice', async () => {
    const user = userEvent.setup();
    const before = picture();
    await user.keyboard('{Enter}');
    expect(picture().historyIndex).toBe(before.historyIndex + 1);
    expect(picture().frame).not.toEqual(before.frame);
  });

  it('requires canvas focus to apply after using Delete Cropped Pixels', async () => {
    const user = userEvent.setup();
    const before = picture();
    act(() => screen.getByRole('checkbox', { name: 'Delete Cropped Pixels' }).focus());
    await user.keyboard('{Enter}');
    expect(pendingRect()).toEqual(RECT);
    expect(picture()).toEqual(before);
    screen.getByTestId('workspace-container').focus();
    await user.keyboard('{Enter}');
    expect(picture().historyIndex).toBe(before.historyIndex + 1);
  });

  it('still gives a tool shortcut its Enter away from the notice', async () => {
    const user = userEvent.setup();
    act(() => probe.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' }));
    await flush();
    await user.keyboard('{Enter}');
    expect(claimed).toHaveBeenCalledOnce();
  });
});
