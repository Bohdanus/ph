// PEWORK-1884 and PEWORK-1887: the desktop header's buttons keep their Enter. The crop tool listens at window capture,
// ahead of a button's native activation, so with the tool selected Enter on File, Undo or the theme toggle applied the
// pending crop, or was swallowed. Canvas Enter still applies the draft after leaving the options.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider } from '../../../contexts/AutoSaveContext.tsx';
import { PanelLayoutProvider } from '../../../contexts/PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../../../contexts/RightPanelVisibility.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { useApp } from '../../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import Crop from '../../ToolbarsRight/Crop/Crop.tsx';
import Main from '../../Main/Main.tsx';
import DesktopHeader from '../DesktopHeader.tsx';

const toggles = vi.fn();
// The layers panel toggle is only in the header at tablet width.
vi.mock('../../../hooks/useMediaQuery.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks/useMediaQuery.ts')>()),
  useIsTabletViewport: () => true,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: () => toggles() }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  tool: ReturnType<typeof useCurrentTool>;
};
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const tool = useCurrentTool();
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
const CROPPED = { x: 5, y: 5, width: 20, height: 15 };
const DRAFT = { x1: 2, y1: 2, x2: 12, y2: 10 };
const menuButton = (name: string) => screen.getByTestId(`header-${name}-menu-button`);
const menu = (name: string) => screen.queryByTestId(`header-${name}-menu`);

beforeEach(async () => {
  toggles.mockReset();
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
                    <DesktopHeader />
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
  expect(pendingRect()).toEqual(RECT);
});

afterEach(cleanup);

/** Focus a control, press Enter and let what it starts settle. */
async function enterOn(control: HTMLElement) {
  const user = userEvent.setup();
  act(() => control.focus());
  expect(control).toHaveFocus();
  await user.keyboard('{Enter}');
  await flush();
}

describe('Enter in the desktop menus with a crop pending', () => {
  it.each(['file', 'image', 'select', 'filter', 'edit', 'view'])(
    'opens the %s menu and leaves the draft, the picture and the history alone',
    async (name) => {
      const before = picture();

      await enterOn(menuButton(name));

      expect(menu(name)).toBeInTheDocument();
      expect(picture()).toEqual(before);
      expect(pendingRect()).toEqual(RECT);
    }
  );

  it('runs a menu item and does not apply the crop', async () => {
    const before = picture();
    await enterOn(menuButton('view'));

    await enterOn(screen.getByTestId('view-menu-zoom-in-button'));

    expect(menu('view')).not.toBeInTheDocument();
    expect(picture()).toEqual(before);
    expect(pendingRect()).toEqual(RECT);
  });

  it('opens a menu as well when nothing has been drawn', async () => {
    act(() => probe.tool.setToolArgs({ toolName: 'crop', rect: null, preRatioRect: null, aspectRatio: null }));
    await flush();
    const before = picture();

    await enterOn(menuButton('file'));

    expect(menu('file')).toBeInTheDocument();
    expect(picture()).toEqual(before);
  });
});

describe('Enter on the other header buttons with a crop pending', () => {
  it('toggles the theme once and applies nothing', async () => {
    const before = picture();

    await enterOn(screen.getByTestId('theme-toggle-button'));

    expect(toggles).toHaveBeenCalledTimes(1);
    expect(picture()).toEqual(before);
    expect(pendingRect()).toEqual(RECT);
  });

  it('opens the layers panel once and applies nothing', async () => {
    const toggle = screen.getByTestId('right-panel-toggle');
    const before = picture();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await enterOn(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(picture()).toEqual(before);
    expect(pendingRect()).toEqual(RECT);
  });

  const activate = {
    Enter: enterOn,
    click: async (control: HTMLElement) => {
      await userEvent.setup().click(control);
      await flush();
    },
  };

  it.each(['Enter', 'click'] as const)('Undo then Redo move one step each by %s, with a draft pending', async (way) => {
    const original = picture();
    await userEvent.setup().keyboard('{Enter}');
    await flush();
    const cropped = picture();
    expect(cropped).toEqual({ historyIndex: original.historyIndex + 1, frame: CROPPED });
    act(() => probe.tool.setToolArgs({ toolName: 'crop', rect: DRAFT, preRatioRect: null, aspectRatio: null }));
    await flush();

    await activate[way](screen.getByTestId('undo-button'));
    expect(picture()).toEqual(original);

    await activate[way](screen.getByTestId('redo-button'));
    expect(picture()).toEqual(cropped);
  });
});

describe('Canvas Enter applies the crop once, including after leaving a control', () => {
  it.each([
    ['nothing focused', () => null],
    ['the Delete Cropped Pixels box focused', () => document.getElementById('crop-delete-pixels')],
  ])('with %s', async (_name, control) => {
    const user = userEvent.setup();
    const { historyIndex } = picture();
    const target = control();
    if (target) {
      act(() => target.focus());
      const before = picture();
      await user.keyboard('{Enter}');
      await flush();
      expect(pendingRect()).toEqual(RECT);
      expect(picture()).toEqual(before);
      screen.getByTestId('workspace-container').focus();
    }

    await user.keyboard('{Enter}');
    await flush();

    expect(picture()).toEqual({ historyIndex: historyIndex + 1, frame: CROPPED });
  });
});
