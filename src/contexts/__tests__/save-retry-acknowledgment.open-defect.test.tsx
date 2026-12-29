// PEWORK-1835: a save that fails and is retried in the same dialog writes the file, but the document keeps its old name
// and stays marked unsaved, because the failed attempt has already settled the only promise a caller reads. Each real
// entry point is driven through the mounted app; the encoder and the download are stood in. The `it.fails` cases pin the
// gap: drop `.fails` once a retry is acknowledged. architecture-export-retry-settlement.test.tsx (PEWORK-311) has the
// owner decision and the wider tripwires.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
const downloadedNames = () => vi.mocked(downloadBlob).mock.calls.map(([, name]) => name);
const dialog = () => screen.queryByTestId('save-dialog-submit-button');
/** The stood-in encoder's eight bytes, handed to the download as a PSD. */
function expectEncodedFile() {
  const [blob, , format] = vi.mocked(downloadBlob).mock.calls[0]!;
  expect({ size: blob.size, type: blob.type, format }).toEqual({
    size: 8,
    type: 'image/vnd.adobe.photoshop',
    format: 'psd',
  });
}

const entryPoints: ReadonlyArray<Readonly<{ entry: string; open: () => void }>> = [
  {
    entry: 'File > Save',
    open: () => {
      fireEvent.click(screen.getByTestId('header-file-menu-button'));
      fireEvent.click(screen.getByTestId('header-file-save-button'));
    },
  },
  { entry: 'Ctrl+S', open: () => fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: true }) },
  { entry: "the phone header's Export", open: () => fireEvent.click(screen.getByTestId('mobile-export-button')) },
];

/** Presses Save and waits until that attempt has reached the encoder and finished with it. */
async function submitAs(name: string) {
  const attempts = vi.mocked(savePsd).mock.calls.length;
  fireEvent.change(screen.getByLabelText('Filename'), { target: { value: name } });
  fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  await waitFor(() => expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(attempts + 1));
  await flush();
}

beforeEach(async () => {
  vi.mocked(savePsd).mockReset().mockResolvedValue(new ArrayBuffer(8));
  vi.mocked(downloadBlob).mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(tree);
  await flush();
  act(() => {
    probe.app.setBlankImage({
      color: '#ff0000',
      opacity: 1,
      size: { width: 50, height: 40 },
      isBedrock: true,
    });
  });
  await flush();
  expect(saved()).toEqual({ fileName: '', unsaved: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(entryPoints)('saving from $entry', ({ open }) => {
  async function openAsPsd() {
    open();
    fireEvent.change(await screen.findByLabelText('Format'), { target: { value: 'psd' } });
  }

  async function failOnce() {
    vi.mocked(savePsd).mockRejectedValueOnce(new Error('controlled encoder failure'));
    await openAsPsd();
    await submitAs('first-try');
    expect(screen.getByTestId('save-dialog-error')).toBeInTheDocument();
    expect(downloadedNames()).toEqual([]);
    expect(saved()).toEqual({ fileName: '', unsaved: true });
  }

  it('names the document and marks it saved when the first attempt succeeds', async () => {
    await openAsPsd();
    await submitAs('first-success');
    expect(downloadedNames()).toEqual(['first-success']);
    expect(dialog()).not.toBeInTheDocument();
    expect(saved()).toEqual({ fileName: 'first-success', unsaved: false });
  });

  it('records nothing for a failed attempt that is cancelled, and records the next save', async () => {
    await failOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(dialog()).not.toBeInTheDocument();
    expect(downloadedNames()).toEqual([]);
    expect(saved()).toEqual({ fileName: '', unsaved: true });
    await openAsPsd();
    await submitAs('second-dialog');
    expect(downloadedNames()).toEqual(['second-dialog']);
    expectEncodedFile();
    expect(dialog()).not.toBeInTheDocument();
    expect(saved()).toEqual({ fileName: 'second-dialog', unsaved: false });
  });

  describe('retried in the same dialog', () => {
    let before: ReturnType<typeof live>;
    // A hook that throws also satisfies `it.fails`; the ordinary case below shares this one, so a broken path to the
    // written file still turns the run red.
    beforeEach(async () => {
      before = live();
      await failOnce();
      await submitAs('retry-ack-probe');
      expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(2);
      expect(downloadedNames()).toEqual(['retry-ack-probe']);
      expect(dialog()).not.toBeInTheDocument();
    });

    it('writes the file once and leaves the picture and its history alone', () => {
      expectEncodedFile();
      expect(live().layers).toBe(before.layers);
      expect(live().documentId).toBe(before.documentId);
      expect(live().history).toBe(before.history);
      expect(live().historyIndex).toBe(before.historyIndex);
      expect(live().documentRevision).toBe(before.documentRevision);
    });

    it.fails('names the document after the written file and marks it saved', () => {
      expect(saved()).toEqual({ fileName: 'retry-ack-probe', unsaved: false });
    });
  });
});
