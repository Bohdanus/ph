// PEWORK-1904: with a crop pending and a desktop menu open, Escape cancelled the crop and left the menu open, because
// the crop tool listens at window capture, ahead of the header's own dismissal.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

const draft = () => probe.tool.toolArgs;
const escape = async () => {
  await userEvent.setup().keyboard('{Escape}');
  await flush();
};

async function openMenu(name: string) {
  await userEvent.setup().click(menuButton(name));
  await flush();
  expect(menu(name)).toBeInTheDocument();
}

describe('Escape in an open desktop menu with a crop pending', () => {
  it.each([
    ['its own button', () => menuButton('file')],
    ['a menu item', () => menu('file')!.querySelector<HTMLElement>('button:not([disabled])')!],
    ['nothing', () => null],
    ['a control outside the header', () => document.getElementById('crop-delete-pixels')],
  ])('closes the menu from %s and keeps the draft', async (_name, control) => {
    await openMenu('file');
    const target = control();
    act(() => {
      if (target) target.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
    });
    const before = { picture: picture(), draft: draft() };

    await escape();

    expect(menu('file')).not.toBeInTheDocument();
    expect({ picture: picture(), draft: draft() }).toEqual(before);
    expect(menuButton('file')).toHaveFocus();
  });

  it('ignores a hidden menu and lets the canvas cancel once', async () => {
    await openMenu('file');
    screen.getByRole('banner').style.display = 'none';
    screen.getByTestId('workspace-container').focus();
    await escape();
    expect(pendingRect()).toBeNull();
    expect(menu('file')).toBeInTheDocument();
  });

  it('keeps the draft from an open submenu', async () => {
    await openMenu('image');
    const adjustments = screen.getByRole('button', { name: /Adjustments/ });
    await userEvent.setup().click(adjustments);
    await flush();
    const before = { picture: picture(), draft: draft() };

    await escape();

    expect(menu('image')).not.toBeInTheDocument();
    expect({ picture: picture(), draft: draft() }).toEqual(before);
  });

  it('only cancels on a fresh canvas Escape after focus restoration', async () => {
    await openMenu('file');
    const { historyIndex } = picture();
    await escape();

    fireEvent.keyDown(menuButton('file'), { key: 'Escape', repeat: true });
    await flush();
    expect(pendingRect()).toEqual(RECT);

    await escape();
    expect(pendingRect()).toEqual(RECT);
    screen.getByTestId('workspace-container').focus();
    await escape();
    expect(pendingRect()).toBeNull();
    expect(picture().historyIndex).toBe(historyIndex);
  });

  it('still closes the menu when nothing has been drawn', async () => {
    act(() => probe.tool.setToolArgs({ toolName: 'crop', rect: null, preRatioRect: null, aspectRatio: null }));
    await flush();
    await openMenu('file');

    await escape();

    expect(menu('file')).not.toBeInTheDocument();
  });

  it('cancels the crop when no menu is open', async () => {
    await escape();

    expect(pendingRect()).toBeNull();
  });
});
