// PEWORK-1895: with a crop pending, Escape in the open Crop settings popover cancelled the crop and left the popover
// open, because the crop tool listens at window capture, ahead of anything the popover could do.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider } from '../../../../contexts/AutoSaveContext.tsx';
import { PanelLayoutProvider } from '../../../../contexts/PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../../../../contexts/RightPanelVisibility.tsx';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider } from '../../../../contexts/UnsavedChangesContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { FileProvider } from '../../../../contexts/useFile.tsx';
import { useApp } from '../../../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import Crop from '../Crop.tsx';
import Main from '../../../Main/Main.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }),
}));
vi.mock('../../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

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
const RECT = { x1: 5, y1: 5, x2: 25, y2: 20 };
const trigger = () => screen.getByRole('button', { name: 'Crop settings' });
const popover = () => screen.queryByRole('menu', { name: 'Crop settings menu' });
const draft = () => probe.tool.toolArgs;

async function setDraft(rect: typeof RECT | null) {
  act(() => probe.tool.setToolArgs({ toolName: 'crop', rect, preRatioRect: null, aspectRatio: null }));
  await flush();
}

beforeEach(async () => {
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
  await setDraft(RECT);
});

afterEach(cleanup);

/** Open the popover, then leave focus on the named control inside it. */
async function openWithFocusOn(control: () => HTMLElement) {
  const user = userEvent.setup();
  await user.click(trigger());
  expect(popover()).toBeInTheDocument();
  act(() => control().focus());
  expect(control()).toHaveFocus();
  return user;
}

describe('Escape in the open Crop settings popover', () => {
  it.each([
    ['the Settings button', trigger],
    ['Grid divisions', () => screen.getByLabelText('Grid divisions')],
    ['Overlay visibility', () => screen.getByLabelText('Overlay visibility')],
  ])('dismisses it from %s and keeps the draft and the picture', async (_name, control) => {
    const user = await openWithFocusOn(control);
    const before = { picture: picture(), draft: draft() };

    await user.keyboard('{Escape}');

    expect(popover()).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
    expect({ picture: picture(), draft: draft() }).toEqual(before);
  });

  it('cancels the crop on the next canvas Escape, once the popover is gone', async () => {
    const user = await openWithFocusOn(trigger);
    const { historyIndex } = picture();

    await user.keyboard('{Escape}{Escape}');
    expect(draft()).toMatchObject({ rect: RECT });
    screen.getByTestId('workspace-container').focus();
    await user.keyboard('{Escape}');
    await flush();

    expect(draft()).toMatchObject({ rect: null });
    expect(picture().historyIndex).toBe(historyIndex);
  });

  it('ignores the repeats of a held key, so dismissing cannot run on into the crop', async () => {
    const user = await openWithFocusOn(trigger);
    await user.keyboard('{Escape}');

    fireEvent.keyDown(trigger(), { key: 'Escape', repeat: true });
    await flush();

    expect(draft()).toMatchObject({ rect: RECT });
  });

  it('dismisses the popover when there is no draft', async () => {
    await setDraft(null);
    const user = await openWithFocusOn(trigger);

    await user.keyboard('{Escape}');

    expect(popover()).not.toBeInTheDocument();
  });

  it('dismisses only the popover when focus drops to body', async () => {
    const user = await openWithFocusOn(trigger);
    act(() => trigger().blur());

    await user.keyboard('{Escape}');
    await flush();

    expect(popover()).not.toBeInTheDocument();
    expect(draft()).toMatchObject({ rect: RECT });
    screen.getByTestId('workspace-container').focus();
    await user.keyboard('{Escape}');
    await flush();
    expect(draft()).toMatchObject({ rect: null });
  });
});
