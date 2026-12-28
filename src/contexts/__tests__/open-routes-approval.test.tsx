import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
vi.mock('../psd-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../psd-utils.ts')>()),
  loadPsd: vi.fn(),
}));
vi.mock('../autosave-storage.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../autosave-storage.ts')>()),
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(),
  saveAutosave: vi.fn(async () => {}),
  clearAutosave: vi.fn(async () => {}),
}));

import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { MobileMenuDrawer } from '../../components/Mobile/MobileMenuDrawer.tsx';
import { useApp } from '../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../hooks/useKeyboardEvents.tsx';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { AutoSaveProvider } from '../AutoSaveContext.tsx';
import { clearAutosave, loadAutosave, saveAutosave, type AutosaveRecord } from '../autosave-storage.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { loadPsd } from '../psd-utils.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { ThemeProvider } from '../ThemeContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider } from '../useFile.tsx';
import { useLayers } from '../useLayer.ts';
import { asDecodingOwner } from '../../__tests__/fixtures/foreground-owner.ts';

/**
 * PEWORK-601 (a) for the open routes besides drop (`Main.drop-real-provider.test.tsx`): the document stays editable while
 * the chosen file decodes, so the yes given before must be asked for again if the content changed. The app's providers;
 * only the decoders, the recovery storage and `createImageBitmap` are replaced.
 */
const size = { width: 8, height: 6 };
let probe: {
  store: ReturnType<typeof useStore>[0];
  app: ReturnType<typeof useApp>;
  layers: ReturnType<typeof useLayers>;
};

function Probe() {
  const [store] = useStore();
  const app = useApp();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe = { store, app, layers };
  });
  return null;
}

function Editor({ children }: { children?: ReactNode }) {
  return (
    <FileProvider>
      <ThemeProvider>
        <StoreProvider>
          <UnsavedChangesProvider>
            <KeyboardEventsProvider>
              <CurrentToolProvider>
                <AutoSaveProvider>
                  <Probe />
                  {children}
                </AutoSaveProvider>
              </CurrentToolProvider>
            </KeyboardEventsProvider>
          </UnsavedChangesProvider>
        </StoreProvider>
      </ThemeProvider>
    </FileProvider>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const flush = () =>
  act(async () => {
    await new Promise<void>((done) => {
      setTimeout(done, 0);
    });
  });
const click = async (element: HTMLElement) => {
  fireEvent.click(element);
  await flush();
};

/** Every raster made, with what it was made from: the store makes its own presentation caches too. */
let rasters: { source: unknown; close: ReturnType<typeof vi.fn> }[] = [];

/** A clean one-layer document, as a saved file would be. */
async function openCleanDocument() {
  act(() =>
    probe.app.setBlankImage({ color: '#ffffff', opacity: 1, size, isBedrock: true }, { hasUnsavedChanges: false })
  );
  await flush();
}

// While a decode holds the page the Store refuses an edit from anyone but the decoding command (PEWORK-1749), so an edit made
// during one is that command's own admitted write: these scenarios pin what the route does if a change lands anyway.
const edit = () =>
  act(() => {
    asDecodingOwner(() =>
      probe.layers.createBlankLayer(
        { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, ...size }, isBedrock: false },
        false
      )
    );
  });

const content = () => {
  const state = probe.store.getCurrentState();
  return { documentId: state.documentId, historyIndex: state.historyIndex, history: state.history.map((h) => h.id) };
};

/** The route asked again about the edit, and a no leaves it in place with the import's raster closed. */
async function expectAskedAgainAndKept(edited: ReturnType<typeof content>, imported: unknown) {
  expect(screen.queryByTestId('confirm-dialog')).not.toBeNull();
  await click(screen.getByTestId('confirm-dialog-cancel-button'));
  expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  expect(content()).toEqual(edited);
  const made = rasters.filter((raster) => raster.source === imported);
  expect(made).toHaveLength(1);
  expect(made[0].close).toHaveBeenCalledTimes(1);
}

/** File > Open through the real picker input: choose a file, edit while it decodes, then let the decode finish. */
async function editDuringOpen(openButton: () => Promise<void>) {
  const decode = deferred<Awaited<ReturnType<typeof loadDocumentFile>>>();
  vi.mocked(loadDocumentFile).mockReturnValueOnce(decode.promise);
  await openCleanDocument();
  await openButton();
  expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  await act(async () => {
    fireEvent.change(screen.getByTestId('file-open-input'), {
      target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    });
  });
  expect(loadDocumentFile).toHaveBeenCalledTimes(1);
  edit();
  const edited = content();
  const image = document.createElement('img');
  Object.defineProperties(image, { width: { value: size.width }, height: { value: size.height } });
  await act(async () => decode.resolve({ fileName: 'a.png', image }));
  await flush();
  return { edited, image };
}

beforeEach(() => {
  vi.mocked(loadDocumentFile).mockReset();
  vi.mocked(loadPsd).mockReset();
  vi.mocked(loadAutosave).mockReset();
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(clearAutosave).mockClear();
  vi.mocked(saveAutosave).mockClear();
  rasters = [];
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const close = vi.fn();
      rasters.push({ source, close });
      return { ...size, close };
    })
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an edit made while an approved open decodes is not lost', () => {
  it('desktop File > Open asks again', async () => {
    render(
      <Editor>
        <DesktopHeader />
      </Editor>
    );
    const { edited, image } = await editDuringOpen(async () => {
      await click(screen.getByTestId('header-file-menu-button'));
      await click(screen.getByTestId('header-file-open-button'));
    });

    await expectAskedAgainAndKept(edited, image);
  });

  it('mobile menu Open asks again', async () => {
    render(
      <Editor>
        <MobileMenuDrawer isOpen onClose={() => {}} />
      </Editor>
    );
    const { edited, image } = await editDuringOpen(() => click(screen.getByTestId('mobile-menu-open-button')));

    await expectAskedAgainAndKept(edited, image);
  });

  /** A copy on offer over a clean document, Recover pressed, and the user's edit while the copy decodes. */
  async function editDuringRecovery() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(loadAutosave).mockResolvedValue({
      buffer: new ArrayBuffer(4),
      metadata: { fileName: 'kept.psd', ...size, savedAt: 1, documentRevision: 1 },
    } as unknown as AutosaveRecord);
    const decode = deferred<Awaited<ReturnType<typeof loadPsd>>>();
    vi.mocked(loadPsd).mockReturnValueOnce(decode.promise);
    render(<Editor />);
    await flush();
    await openCleanDocument();
    await click(screen.getByRole('button', { name: /recover/i }));
    expect(loadPsd).toHaveBeenCalledTimes(1);
    edit();
    await flush();
    const canvas = document.createElement('canvas');
    const layer = createMockLayer({
      id: 'art',
      order: 0,
      pos: { x: 0, y: 0, ...size },
      source: { kind: 'image', bitmap: canvas, name: 'art', isBedrock: true, size },
    });
    const psd = (warnings: string[] = []) => ({ size, layers: { art: layer }, warnings });
    return { decode, canvas, psd, edited: content() };
  }

  /** The offer is back, and long past every autosave delay the kept edit has not been written over the copy. */
  async function expectCopyKept() {
    expect(screen.getByTestId('autosave-recovery-banner')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByTestId('autosave-recovery-banner')).toBeInTheDocument();
    expect(clearAutosave).not.toHaveBeenCalled();
    expect(saveAutosave).not.toHaveBeenCalled();
  }

  it('autosave recovery asks again, and keeps the offered copy when declined', async () => {
    const { decode, canvas, psd, edited } = await editDuringRecovery();
    await act(async () => decode.resolve(psd()));
    await flush();

    await expectAskedAgainAndKept(edited, canvas);
    await expectCopyKept();
  });

  it('autosave recovery keeps the offered copy when the copy then fails to decode', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { decode, edited } = await editDuringRecovery();
    await act(async () => decode.reject(new Error('corrupt')));
    await flush();

    expect(logged).toHaveBeenCalledWith('AutoSave: Failed to recover document', new Error('corrupt'));
    expect(content()).toEqual(edited);
    await expectCopyKept();
  });

  it('autosave recovery keeps the offered copy when its import warning is then cancelled', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { decode, psd, edited } = await editDuringRecovery();
    await act(async () => decode.resolve(psd(['flattened effects'])));
    await flush();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(content()).toEqual(edited);
    await expectCopyKept();
  });
});
