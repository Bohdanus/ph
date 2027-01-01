// PEWORK-2254: Escape while a save is encoding must not close the dialog under it. The real providers and entry point are
// mounted; the encoder and the download are stood in.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppKeyboardShortcuts } from '../../components/Common/AppKeyboardShortcuts.tsx';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import Main from '../../components/Main/Main.tsx';
import { MobileHeader } from '../../components/Mobile/MobileHeader.tsx';
import { useApp } from '../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../hooks/useKeyboardEvents.tsx';
import { downloadBlob } from '../image-load-save-utils.ts';
import { PanelLayoutProvider } from '../PanelLayout.tsx';
import { savePsd } from '../psd-utils.ts';
import { RightPanelVisibilityProvider } from '../RightPanelVisibility.tsx';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider } from '../useFile.tsx';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  downloadBlob: vi.fn(),
}));
vi.mock('../psd-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../psd-utils.ts')>()),
  savePsd: vi.fn(),
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

const probe = {} as { store: ReturnType<typeof useStore>[0]; app: ReturnType<typeof useApp> };
function Probe() {
  const [store] = useStore();
  const app = useApp();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app });
  });
  return null;
}

const tree = (
  <FileProvider>
    <StoreProvider>
      <SaveDialogLiveStoreBridge />
      <UnsavedChangesProvider>
        <CurrentToolProvider>
          <KeyboardEventsProvider>
            <PanelLayoutProvider>
              <RightPanelVisibilityProvider>
                <Probe />
                <AppKeyboardShortcuts />
                <DesktopHeader />
                <MobileHeader onToggleLayers={() => undefined} isLayersOpen={false} onOpenMenu={() => undefined} />
                <Main />
              </RightPanelVisibilityProvider>
            </PanelLayoutProvider>
          </KeyboardEventsProvider>
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  </FileProvider>
);

const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
const live = () => probe.store.getCurrentState();
const saved = () => ({ fileName: live().fileName, unsaved: live().hasUnsavedChanges });
const dialog = () => screen.queryByTestId('save-dialog-submit-button');
const filename = () => screen.getByLabelText('Filename') as HTMLInputElement;

beforeEach(async () => {
  vi.mocked(savePsd).mockReset();
  vi.mocked(downloadBlob).mockReset();
  render(tree);
  await flush();
  act(() => {
    probe.app.setBlankImage({ color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true });
  });
  await flush();
});

afterEach(cleanup);

it('holds the dialog and the typed name through Escape while the encoder runs, then saves once', async () => {
  let encode!: (bytes: ArrayBuffer) => void;
  vi.mocked(savePsd).mockReturnValue(
    new Promise<ArrayBuffer>((resolve) => {
      encode = resolve;
    })
  );
  fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: true });
  fireEvent.change(await screen.findByLabelText('Format'), { target: { value: 'psd' } });
  fireEvent.change(filename(), { target: { value: 'kept' } });
  fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  await waitFor(() => expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(1));

  fireEvent.keyDown(filename(), { key: 'Escape' });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await flush();

  expect(dialog()).not.toBeNull();
  expect(filename().value).toBe('kept');
  expect(saved()).toEqual({ fileName: '', unsaved: true });

  await act(async () => encode(new ArrayBuffer(8)));
  await flush();

  expect(vi.mocked(downloadBlob)).toHaveBeenCalledTimes(1);
  expect(saved()).toEqual({ fileName: 'kept', unsaved: false });
  expect(dialog()).toBeNull();
});
