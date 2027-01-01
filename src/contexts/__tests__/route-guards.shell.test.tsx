import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});
vi.mock('../psd-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../psd-utils.ts')>();
  return { ...actual, loadPsd: vi.fn() };
});
vi.mock('../autosave-storage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../autosave-storage.ts')>();
  return {
    ...actual,
    isAutosaveAvailable: () => true,
    loadAutosave: vi.fn(),
    saveAutosave: vi.fn(async () => {}),
    clearAutosave: vi.fn(async () => {}),
  };
});
vi.mock('../../util/clipboard.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/clipboard.ts')>();
  return { ...actual, readImageFromClipboard: vi.fn() };
});
vi.mock('../../util/selection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/selection.ts')>();
  return { ...actual, cloneBitmapToCanvas: vi.fn(() => document.createElement('canvas')) };
});

import { useImageChooser } from '../../components/ImageChooser/useImageChooser.ts';
import Main from '../../components/Main/Main.tsx';
import { documentRequestCount } from '../../hooks/document-requests.ts';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { readImageFromClipboard } from '../../util/clipboard.ts';
import { cloneBitmapToCanvas } from '../../util/selection.ts';
import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { loadAutosave, type AutosaveRecord } from '../autosave-storage.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { pageView } from '../open-physical-scope.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { loadPsd } from '../psd-utils.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { ThemeProvider } from '../ThemeContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { KeyboardEventsProvider } from '../../hooks/useKeyboardEvents.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { asDecodingOwner } from '../../__tests__/fixtures/foreground-owner.ts';

/**
 * PEWORK-581: the routes that open, create or add pixels, in the workspace shell (photos parked, none active). The store
 * refuses their edits there, so each must also stop before it prompts, reads, decodes, resizes or reports success. The
 * providers are the app's, and the shell is entered the way `StoreContext.shell.test.tsx` enters it.
 */
const size = { width: 8, height: 6 };
const newDocument = { color: '#ffffff', opacity: 1, size: { width: 40, height: 30 }, isBedrock: true as const };

function openAction(documentId: string): Action {
  const layer = createMockLayer({
    id: 'base',
    name: 'base',
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
  });
  const source = { kind: 'blank' as const, color: '#ffffff', opacity: 1, size, isBedrock: true as const };
  const layers = { base: { ...layer, source } };
  const frame = documentFrameFromSize(size);
  return {
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        {
          id: `open-${documentId}`,
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'base',
          documentSource: { layers, size, frame },
        },
      ],
      updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'a.png' },
    },
  };
}

const onComplete = vi.fn();

function useRoutes() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return {
    store,
    dispatch,
    app: useApp(),
    layers: useLayers(),
    clipboard: useSelectionClipboard(),
    file: useFile(),
    unsaved: useUnsavedChanges(),
    chooser: useImageChooser({ onComplete }),
    autosave: useAutoSave(),
  };
}

type Routes = ReturnType<typeof useRoutes>;
let routes: Routes;

function Probe() {
  const latest = useRoutes();
  useLayoutEffect(() => {
    routes = latest;
  });
  return null;
}

function Editor({ children }: { children: ReactNode }) {
  return (
    <UnsavedChangesProvider>
      <KeyboardEventsProvider>
        <CurrentToolProvider>
          <AutoSaveProvider>{children}</AutoSaveProvider>
        </CurrentToolProvider>
      </KeyboardEventsProvider>
    </UnsavedChangesProvider>
  );
}

const children = (
  <Editor>
    <Probe />
    <Main />
  </Editor>
);

/** The app mounts the file provider above the store; `ancestor` is the other order, where it reads the store itself. */
const TREES = {
  app: () => (
    <FileProvider>
      <ThemeProvider>
        <StoreProvider>
          <SaveDialogLiveStoreBridge />
          {children}
        </StoreProvider>
      </ThemeProvider>
    </FileProvider>
  ),
  ancestor: () => (
    <ThemeProvider>
      <StoreProvider>
        <FileProvider>{children}</FileProvider>
      </StoreProvider>
    </ThemeProvider>
  ),
};

let serial = 0;
const send = (action: Action) => act(() => routes.dispatch(action));
const openPhoto = () => send(openAction(`p581-routes-${++serial}`));
const park = () => {
  // White-box shell construction for route checks; this fixture is not the public Workspace command.
  act(() => asDecodingOwner(() => routes.dispatch({ type: 'PARK_LIVE_DOCUMENT' })));
  expect(routes.store.isWorkspaceShell()).toBe(true);
};

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

/** White-box protected Store park request, not the public Workspace command. */
function expectParkRefusedDuringHeldWork() {
  const before = routes.store.getCurrentState();
  act(() => routes.dispatch({ type: 'PARK_LIVE_DOCUMENT' }));
  expect(routes.store.isWorkspaceShell()).toBe(false);
  act(() => asDecodingOwner(() => routes.dispatch({ type: 'PARK_LIVE_DOCUMENT' })));
  expect(routes.store.isWorkspaceShell()).toBe(false);
  expect(routes.store.getCurrentState().documentId).toBe(before.documentId);
  expect(routes.store.getCurrentState().history).toBe(before.history);
  expect(routes.store.getCurrentState().layers).toBe(before.layers);
}

function renderEditor(tree: keyof typeof TREES = 'app') {
  const Tree = TREES[tree];
  return render(<Tree />);
}

function enterShell(tree: keyof typeof TREES = 'app') {
  const view = renderEditor(tree);
  openPhoto();
  park();
  return view;
}

const bitmap = () =>
  ({ width: size.width, height: size.height, close: vi.fn() }) as unknown as ImageBitmap & {
    close: ReturnType<typeof vi.fn>;
  };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const image = () => {
  const element = document.createElement('img');
  Object.defineProperties(element, { width: { value: size.width }, height: { value: size.height } });
  return element;
};

const psd = (warnings: string[] = []) => {
  const canvas = document.createElement('canvas');
  const layer = createMockLayer({
    id: 'art',
    name: 'art',
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
    source: { kind: 'image', bitmap: canvas, name: 'art', isBedrock: true, size },
  });
  return { fileName: 'a.psd', document: { size, layers: { art: layer }, warnings } };
};

const record: AutosaveRecord = {
  buffer: new ArrayBuffer(4),
  metadata: { fileName: 'kept.png', width: 8, height: 6, savedAt: 1, documentRevision: 1 },
} as unknown as AutosaveRecord;

const createBitmap = vi.fn();
const mainCanvas = () => routes.store.canvasRef.current as HTMLCanvasElement;
const fileInput = () => screen.getByTestId('file-open-input') as HTMLInputElement;
const chooseFile = () =>
  act(async () => {
    fireEvent.change(fileInput(), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
  });
const drop = () =>
  fireEvent.drop(mainCanvas(), {
    dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.png', { type: 'image/png' })] },
  });

beforeEach(() => {
  onComplete.mockReset();
  vi.mocked(loadDocumentFile).mockReset();
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({ fileName: 'a.png', image: image() }));
  vi.mocked(loadPsd).mockReset();
  vi.mocked(loadAutosave).mockReset();
  vi.mocked(loadAutosave).mockResolvedValue(null);
  vi.mocked(readImageFromClipboard).mockReset();
  vi.mocked(readImageFromClipboard).mockResolvedValue(null);
  vi.mocked(cloneBitmapToCanvas).mockClear();
  createBitmap.mockReset();
  createBitmap.mockImplementation(async () => bitmap());
  vi.stubGlobal('createImageBitmap', createBitmap);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('File > New', () => {
  it('setBlankImage does not resize the released canvas or overtake an import', () => {
    enterShell();
    mainCanvas().width = 0;
    const revision = documentImportRevision();

    act(() => routes.app.setBlankImage(newDocument));

    expect(mainCanvas().width).toBe(0);
    expect(documentImportRevision()).toBe(revision);
    expect(routes.store.isWorkspaceShell()).toBe(true);
  });

  it('createBlankLayer touches no preview of the shared store', () => {
    enterShell();
    const previews = { kept: {} as never };
    routes.store.previewLayers.current = previews;

    act(() => routes.layers.createBlankLayer(newDocument, true));

    expect(routes.store.previewLayers.current).toBe(previews);
  });

  it('a start-page preset does not report a document', () => {
    enterShell();

    act(() => routes.chooser.createPreset({ width: 1920, height: 1080 }));

    expect(onComplete).not.toHaveBeenCalled();
  });

  it('the New dialog is not shown and the request settles with nothing', async () => {
    enterShell();
    let answer: unknown = 'pending';

    await act(async () => {
      void routes.file.openNewImageDialog().then((value) => (answer = value));
    });

    expect(answer).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the discard question', () => {
  it('confirmDiscard answers no in the shell, where nothing is dirty', async () => {
    enterShell();

    await expect(routes.unsaved.confirmDiscard('new-document')).resolves.toBe(false);
    await expect(routes.unsaved.confirmDiscard('open-document')).resolves.toBe(false);
  });

  it('a Discard clicked after the photo was parked answers no', async () => {
    renderEditor();
    openPhoto();
    send({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
    let answer: Promise<boolean> | undefined;
    act(() => {
      answer = routes.unsaved.confirmDiscard('open-document');
    });
    park();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    await expect(answer).resolves.toBe(false);
  });
});

describe.each(['app', 'ancestor'] as const)('the native picker (%s provider order)', (tree) => {
  it('is not opened in the shell', async () => {
    enterShell(tree);
    const click = vi.spyOn(HTMLInputElement.prototype, 'click');
    let answer: unknown = 'pending';

    await act(async () => {
      void routes.file.openLoadImageDialog().then((value) => (answer = value));
    });

    expect(click).not.toHaveBeenCalled();
    expect(answer).toBeNull();
  });

  it('refuses a park while the file is asked, because the reservation owns the document (PEMSG-7995)', async () => {
    renderEditor(tree);
    openPhoto();
    let answer: unknown = 'pending';
    act(() => {
      void routes.file.openLoadImageDialog().then((value) => (answer = value));
    });
    act(() => routes.dispatch({ type: 'PARK_LIVE_DOCUMENT' }));
    expect(routes.store.isWorkspaceShell()).toBe(false);

    await chooseFile();

    // The photo was never parked, so nothing was overtaken: the chosen file is decoded on it.
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    expect(answer).not.toBe('pending');
  });
});

describe('opening a decoded file', () => {
  it('a single image is refused before anything is overtaken, materialized or resized', async () => {
    enterShell();
    mainCanvas().width = 0;
    const revision = documentImportRevision();

    let opened: boolean | undefined;
    await act(async () => {
      opened = await routes.app.setImageFromUpload({ fileName: 'a.png', image: image() });
    });

    expect(opened).toBe(false);
    expect(documentImportRevision()).toBe(revision);
    expect(createBitmap).not.toHaveBeenCalled();
    expect(mainCanvas().width).toBe(0);
  });

  it('a PSD is refused before its warning prompt and its rasters', async () => {
    enterShell();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);

    let opened: boolean | undefined;
    await act(async () => {
      opened = await routes.app.setImageFromUpload(psd(['flattened effects']));
    });

    expect(opened).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(createBitmap).not.toHaveBeenCalled();
  });

  it('held PSD conversion refuses a protected park, cancellation drains the exact raster, then a fresh park works', async () => {
    renderEditor();
    openPhoto();
    const raster = bitmap();
    const pending = deferred<ImageBitmap>();
    createBitmap.mockReturnValueOnce(pending.promise);
    const data = psd();
    const before = routes.store.getCurrentState();
    const canvasWidth = mainCanvas().width;
    let wanted = true;
    let opened!: Promise<boolean>;
    act(() => {
      opened = routes.app.setImageFromUpload(data, { callerIsLive: () => wanted });
    });
    try {
      expect(createBitmap).toHaveBeenCalledOnce();
      const source = data.document.layers.art!.source;
      expect(source?.kind).toBe('image');
      if (source?.kind !== 'image') throw new Error('test PSD must have raster source');
      expect(createBitmap.mock.calls[0]?.[0]).toBe(source.bitmap);
      expect(pageView().heavyHeld()).toBe(true);
      expectParkRefusedDuringHeldWork();
      expect(raster.close).not.toHaveBeenCalled();
    } finally {
      wanted = false;
      await act(async () => {
        pending.resolve(raster);
        await expect(opened).resolves.toBe(false);
      });
    }
    expect(raster.close).toHaveBeenCalledTimes(1);
    expect(routes.store.getCurrentState().documentId).toBe(before.documentId);
    expect(routes.store.getCurrentState().history).toBe(before.history);
    expect(mainCanvas().width).toBe(canvasWidth);
    await settlePage();
    park();
    mainCanvas().width = 0;
    const nativeCalls = createBitmap.mock.calls.length;
    await act(async () => {
      await expect(routes.app.setImageFromUpload(psd())).resolves.toBe(false);
    });
    expect(createBitmap).toHaveBeenCalledTimes(nativeCalls);
    expect(mainCanvas().width).toBe(0);
  });
});

describe('adding pixels as a layer', () => {
  it.each([false, true])('createLayerFromBitmap materializes nothing (replaceDocument: %s)', async (replace) => {
    enterShell();
    const source = document.createElement('canvas');

    let added: boolean | undefined;
    await act(async () => {
      added = await routes.layers.createLayerFromBitmap(
        { bitmap: source, name: 'late', isBedrock: true, size },
        replace
      );
    });

    expect(added).toBe(false);
    expect(createBitmap).not.toHaveBeenCalled();
  });

  it('createLayerFromBitmap parked while its raster is made reports nothing added and closes it', async () => {
    renderEditor();
    openPhoto();
    const raster = bitmap();
    const pending = deferred<ImageBitmap>();
    createBitmap.mockReturnValue(pending.promise);
    let added: Promise<boolean> | undefined;
    act(() => {
      added = routes.layers.createLayerFromBitmap(
        { bitmap: document.createElement('canvas'), name: 'late', isBedrock: true, size },
        true
      );
    });
    park();

    await act(async () => {
      pending.resolve(raster);
      await expect(added).resolves.toBe(false);
    });

    expect(raster.close).toHaveBeenCalledTimes(1);
  });

  it('a system paste does not read the clipboard', async () => {
    enterShell();

    await expect(routes.clipboard.pasteSystemClipboardImage()).resolves.toBe(false);

    expect(readImageFromClipboard).not.toHaveBeenCalled();
  });

  it.each([
    ['when a protected park is requested', true],
    ['when the photo stays active', false],
  ] as const)('a system paste waiting on permission retains its photo %s', async (_name, parks) => {
    renderEditor();
    openPhoto();
    const before = routes.store.getCurrentState();
    const read = deferred<ClipboardItem[]>();
    const copied = new Blob(['pixels'], { type: 'image/png' });
    Object.defineProperty(copied, 'slice', { value: () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) });
    const permission = vi.fn(() => read.promise);
    const getType = vi.fn(async () => copied);
    const actual = await vi.importActual<typeof import('../../util/clipboard.ts')>('../../util/clipboard.ts');
    vi.mocked(readImageFromClipboard).mockImplementationOnce((params) =>
      actual.readImageFromClipboard({ ...params, clipboard: { read: permission } })
    );
    const raster = bitmap();
    createBitmap.mockResolvedValueOnce(raster);
    let pasted!: Promise<boolean>;
    act(() => {
      pasted = routes.clipboard.pasteSystemClipboardImage();
    });
    try {
      expect(permission).toHaveBeenCalledOnce();
      expect(pageView().heavyHeld()).toBe(true);
      expect(getType).not.toHaveBeenCalled();
      expect(loadDocumentFile).not.toHaveBeenCalled();
      if (parks) expectParkRefusedDuringHeldWork();
    } finally {
      await act(async () => {
        read.resolve([{ types: ['image/png'], getType } as unknown as ClipboardItem]);
        await expect(pasted).resolves.toBe(true);
      });
    }
    expect(getType).toHaveBeenCalledExactlyOnceWith('image/png');
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    expect(routes.store.getCurrentState().documentId).toBe(before.documentId);
    expect(routes.store.getCurrentState().historyIndex).toBe(before.historyIndex + 1);
    expect(Object.values(routes.store.getCurrentState().layers).some((layer) => layer.bitmap === raster)).toBe(true);
    expect(raster.close).not.toHaveBeenCalled();
    await settlePage();
    if (parks) {
      park();
      const reads = vi.mocked(readImageFromClipboard).mock.calls.length;
      await expect(routes.clipboard.pasteSystemClipboardImage()).resolves.toBe(false);
      expect(readImageFromClipboard).toHaveBeenCalledTimes(reads);
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    }
  });

  it('a selection paste builds no canvas from the clipboard the photos share', async () => {
    enterShell();
    send({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: { bitmap: document.createElement('canvas'), pos: { x: 0, y: 0, ...size } } as never,
    });

    await expect(routes.clipboard.pasteSelectionClipboard()).resolves.toBe(false);

    expect(cloneBitmapToCanvas).not.toHaveBeenCalled();
  });
});

describe('a file drop', () => {
  it('is swallowed without being asked about or decoded', async () => {
    enterShell();
    const requests = documentRequestCount();
    let allowed = true;

    await act(async () => {
      allowed = drop();
    });

    // The default stays prevented, or the browser would navigate to the file.
    expect(allowed).toBe(false);
    expect(documentRequestCount()).toBe(requests);
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });
});

describe('autosave recovery', () => {
  // Opening a clean photo withdraws the offer, so the offer that can reach the shell is one held beside unsaved work.
  async function offeredBesideUnsavedWork() {
    const startup = deferred<AutosaveRecord>();
    vi.mocked(loadAutosave).mockReturnValueOnce(startup.promise);
    renderEditor();
    openPhoto();
    send({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
    await act(async () => startup.resolve(record));
    expect(routes.autosave.autosaveMetadata).toBe(record.metadata);
  }

  it('asks and reads nothing in the shell, and keeps the offer', async () => {
    await offeredBesideUnsavedWork();
    park();
    expect(routes.autosave.autosaveMetadata).toBe(record.metadata);
    vi.mocked(loadAutosave).mockClear();
    const requests = documentRequestCount();

    await act(() => routes.autosave.recoverFromAutosave());

    expect(documentRequestCount()).toBe(requests);
    expect(loadAutosave).not.toHaveBeenCalled();
    expect(loadPsd).not.toHaveBeenCalled();
    expect(routes.autosave.autosaveMetadata).toBe(record.metadata);
  });

  it('decodes nothing when the photo was parked while the copy was read', async () => {
    await offeredBesideUnsavedWork();
    const pending = deferred<AutosaveRecord>();
    vi.mocked(loadAutosave).mockClear();
    vi.mocked(loadAutosave).mockReturnValue(pending.promise);
    let recovery: Promise<void> | undefined;
    act(() => {
      recovery = routes.autosave.recoverFromAutosave();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    });
    expect(loadAutosave).toHaveBeenCalledTimes(1);
    park();

    await act(async () => {
      pending.resolve(record);
      await recovery;
    });

    expect(loadPsd).not.toHaveBeenCalled();
    expect(routes.autosave.autosaveMetadata).toBe(record.metadata);
  });
});
