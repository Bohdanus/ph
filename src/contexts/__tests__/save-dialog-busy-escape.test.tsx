// PEWORK-2254: Escape while a save is encoding dismisses the dialog, and the encode it leaves behind keeps its claim, marks
// nothing saved and closes no newer dialog. The real providers and entry point are mounted; the encoder and the download
// are stood in.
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

const pressSave = () => fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: true });
const submit = () => fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

it.each(['the filename field', 'the page'])('dismisses on Escape from %s while the encoder runs', async (from) => {
  let encode!: (bytes: ArrayBuffer) => void;
  vi.mocked(savePsd).mockReturnValue(
    new Promise<ArrayBuffer>((resolve) => {
      encode = resolve;
    })
  );
  pressSave();
  fireEvent.change(await screen.findByLabelText('Format'), { target: { value: 'psd' } });
  fireEvent.change(filename(), { target: { value: 'kept' } });
  submit();
  await waitFor(() => expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(1));

  fireEvent.keyDown(from === 'the page' ? document.body : filename(), { key: 'Escape' });
  await flush();
  expect(dialog()).toBeNull();
  expect(saved()).toEqual({ fileName: '', unsaved: true });

  // The encode left behind still holds the editor, so a second dialog cannot start another one.
  pressSave();
  fireEvent.change(await screen.findByLabelText('Format'), { target: { value: 'psd' } });
  fireEvent.change(filename(), { target: { value: 'second' } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  submit();
  await flush();
  expect(screen.getByTestId('save-dialog-error').textContent).toContain('Save refused');
  expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(1);

  await act(async () => encode(new ArrayBuffer(8)));
  await flush();
  expect(filename().value).toBe('second');
  expect(saved()).toEqual({ fileName: '', unsaved: true });
  vi.restoreAllMocks();
});
