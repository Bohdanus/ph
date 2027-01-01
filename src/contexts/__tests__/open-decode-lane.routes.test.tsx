// PEWORK-1504, PEWORK-1642: File > Open and drag-and-drop share one decode custody, and the first command to take it wins:
// a later one is refused before it asks, opens a chooser, counts as a request or decodes. Real FileProvider, StoreProvider,
// UnsavedChangesProvider, useApp, DesktopHeader and Main; the decoder is a promise each test settles, and
// createImageBitmap, the theme, the autosave status and the fit scale are stood in.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});
import Main from '../../components/Main/Main.tsx';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { PanelLayoutProvider } from '../PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../RightPanelVisibility.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { documentRequestCount } from '../../hooks/document-requests.ts';
import { useLayers } from '../useLayer.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { OPEN_STUCK_AFTER_MS } from '../open-decode-lane.ts';
import { asDecodingOwner } from '../../__tests__/fixtures/foreground-owner.ts';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  files: ReturnType<typeof useFile>;
  layers: ReturnType<typeof useLayers>;
};
const probe = {} as Probe;
function Probe() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  const app = useApp();
  const files = useFile();
  const layers = useLayers();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, files, layers });
  });
  return null;
}

interface Decode {
  name: string;
  image: HTMLImageElement & { removeAttribute: ReturnType<typeof vi.fn> };
  finish: () => Promise<void>;
  fail: () => Promise<void>;
}
/** One entry per decode that STARTED, in order. */
let decodes: Decode[] = [];
let bitmaps: Array<{ tag?: string; close: ReturnType<typeof vi.fn> }> = [];
let bitmapGate: Promise<void> | null = null;
/** Every time a native file chooser was asked to open. */
let pickerClicks: MockInstance;

const flush = () =>
  act(async () => {
    if (vi.isFakeTimers()) return void (await vi.advanceTimersByTimeAsync(0));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
/** Stands the clock still, so only `wait` moves the bound a waiting file is held to. */
const holdClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
const wait = async (ms: number) => {
  await act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  await flush();
};

beforeEach(() => {
  decodes = [];
  bitmaps = [];
  bitmapGate = null;
  loadDocumentFile.mockReset().mockImplementation((file: File) => {
    const image = {
      tag: file.name,
      complete: true,
      width: 30,
      height: 20,
      naturalWidth: 30,
      naturalHeight: 20,
      removeAttribute: vi.fn(),
    } as unknown as Decode['image'];
    return new Promise((resolve, reject) => {
      decodes.push({
        name: file.name,
        image,
        finish: async () => {
          await act(async () => resolve({ fileName: file.name, image }));
          await flush();
        },
        fail: async () => {
          await act(async () => reject(new Error('bad file')));
          await flush();
        },
      });
    });
  });
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: { tag?: string; width?: number; height?: number }) => {
      if (bitmapGate && source.tag) await bitmapGate;
      const bitmap = { tag: source.tag, close: vi.fn(), width: source.width ?? 10, height: source.height ?? 10 };
      bitmaps.push(bitmap);
      return bitmap as unknown as ImageBitmap;
    })
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  pickerClicks = vi.spyOn(HTMLInputElement.prototype, 'click');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tree = (
  <FileProvider>
    <StoreProvider>
      <SaveDialogLiveStoreBridge />
      <UnsavedChangesProvider>
        <CurrentToolProvider>
          <PanelLayoutProvider>
            <RightPanelVisibilityProvider>
              <Probe />
              <DesktopHeader />
              <Main />
            </RightPanelVisibilityProvider>
          </PanelLayoutProvider>
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  </FileProvider>
);

const live = () => probe.store.getCurrentState();
const newBlank = (clean = true) =>
  act(() => {
    probe.app.setBlankImage(
      { color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true },
      clean ? { hasUnsavedChanges: false } : {}
    );
  });
// While a decode holds the page the Store refuses an edit from anyone but the decoding command (PEWORK-1749), so an edit this
// suite makes during one is that command's own admitted write: the scenarios pin what the import does if a change lands anyway.
const editDocument = () =>
  act(() => {
    asDecodingOwner(() =>
      probe.layers.createBlankLayer(
        { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
        false
      )
    );
  });

async function mountWithDocument() {
  const view = render(tree);
  await flush();
  newBlank();
  await flush();
  return view;
}

const file = (name: string) => new File(['x'], name, { type: 'image/png' });
async function answer(choice: 'confirm' | 'cancel') {
  fireEvent.click(screen.getByTestId(`confirm-dialog-${choice}-button`));
  await flush();
}
async function drop(name: string) {
  const dataTransfer = { types: ['Files'], files: [file(name)] };
  fireEvent.drop(screen.getByRole('main'), { dataTransfer });
  await flush();
}
/** File > Open up to the native picker. */
async function openMenuOpen() {
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  fireEvent.click(screen.getByTestId('header-file-open-button'));
  await flush();
}
const pickerInput = () => screen.getByTestId('file-open-input');
async function choose(name: string) {
  fireEvent.change(pickerInput(), { target: { files: [file(name)] } });
  await flush();
}
async function pick(name: string) {
  await openMenuOpen();
  await choose(name);
}

const notice = () => screen.queryByTestId('file-open-notice')?.textContent ?? '';
/** What a refused command is told while a named file is being opened; `An image` while a command is still asking. */
const busyAbout = (holder: string) => `${holder === '' ? 'An image' : `"${holder}"`} is still being opened`;
const stillOpening = (name: string) =>
  `"${name}" is still opening, so saving and opening may be blocked. If you have to reload the page, unsaved changes may be lost.`;
const chooserCount = () => pickerClicks.mock.calls.length;
const started = () => decodes.map((decode) => decode.name);
const materialised = () => bitmaps.flatMap((bitmap) => (bitmap.tag ? [bitmap.tag] : []));

/** The surviving photo: its name, its one history entry, its own pixels, and nothing left open of the dropped ones. */
function expectOpened(name: string) {
  const state = live();
  expect(state.fileName).toBe(name);
  expect(state.history.map((entry) => entry.actionName)).toEqual(['new layer']); // an opened image's one entry
  const layers = Object.values(state.layers);
  expect(layers).toHaveLength(1);
  const own = bitmaps.find((bitmap) => bitmap.tag === name)!;
  expect(layers[0].bitmap).toBe(own);
  expect(own.close).not.toHaveBeenCalled();
}

describe('PEWORK-1748: startup preset and the shared Open lane', () => {
  const square = () => fireEvent.click(screen.getByTestId('main-preset-square-button'));
  const directNew = () =>
    act(() => {
      probe.app.setBlankImage({ color: '#ffffff', opacity: 1, size: { width: 5, height: 4 }, isBedrock: true });
    });

  async function expectHeldDropToWin(create: () => void) {
    render(tree);
    await flush();
    expect(live().hasImage).toBe(false);
    await drop('first.png');
    expect(started()).toEqual(['first.png']);
    const accepted = live();
    const capturedImportRevision = documentImportRevision();
    const createElement = vi.spyOn(document, 'createElement');
    const width = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
    const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
    const copiesBefore = vi.mocked(createImageBitmap).mock.calls.length;
    let observed: unknown;
    try {
      create();
      await flush();
      const during = live();
      observed = {
        accepted: during === accepted,
        importRevision: documentImportRevision(),
        canvasAllocations: createElement.mock.calls.filter(([tag]) => tag === 'canvas').length,
        canvasSizeWrites: width.mock.calls.length + height.mock.calls.length,
        bitmapStarts: vi.mocked(createImageBitmap).mock.calls.length - copiesBefore,
      };
    } finally {
      createElement.mockRestore();
      width.mockRestore();
      height.mockRestore();
    }

    expect(started()).toEqual(['first.png']);
    await decodes[0]!.finish();
    expect({
      during: observed,
      survivingFile: live().fileName,
      materialized: materialised(),
    }).toEqual({
      during: {
        accepted: true,
        importRevision: capturedImportRevision,
        canvasAllocations: 0,
        canvasSizeWrites: 0,
        bitmapStarts: 0,
      },
      survivingFile: 'first.png',
      materialized: ['first.png'],
    });
    expectOpened('first.png');
  }

  it('does not let the startup preset overtake a held drop on the empty editor', async () => {
    await expectHeldDropToWin(square);
  });

  // PEWORK-1650 / PEWORK-1672: a chooser guard cannot protect the direct command entry point.
  it('does not let direct blank creation overtake a held drop on the empty editor', async () => {
    await expectHeldDropToWin(directNew);
  });

  it('creates a fresh preset exactly once after a failed drop has settled', async () => {
    render(tree);
    await flush();
    const before = live();
    await drop('first.png');
    expect(started()).toEqual(['first.png']);
    await decodes[0]!.fail();
    expect(live()).toBe(before);
    const importRevision = documentImportRevision();

    square();
    await flush();
    expect(live()).toMatchObject({
      hasImage: true,
      documentRevision: before.documentRevision + 1,
      totalSize: { width: 1080, height: 1080 },
    });
    expect(documentImportRevision()).toBe(importRevision + 1);
    expect(live().history).toHaveLength(1);
    expect(Object.values(live().layers)).toHaveLength(1);
    expect(started()).toEqual(['first.png']);
    expect(materialised()).toEqual([]);
  });
});

describe('one decode at a time across File > Open and drop: the first command to take the custody wins', () => {
  it.each([
    ['picker', pick, 'picker', () => openMenuOpen()],
    ['picker', pick, 'drop', () => drop('b.png')],
    ['drop', drop, 'picker', () => openMenuOpen()],
    ['drop', drop, 'drop', () => drop('b.png')],
  ])(
    'a %s that holds the custody refuses a later %s before anything changes, and the next one opens afterwards',
    async (_, first, __, later) => {
      await mountWithDocument();
      const before = live().documentId;
      await first('a.png');
      const history = live().history;
      const chooser = chooserCount();
      const requests = documentRequestCount();

      await later();
      expect(started()).toEqual(['a.png']);
      expect(chooserCount()).toBe(chooser);
      expect(documentRequestCount()).toBe(requests);
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(live().documentId).toBe(before);
      expect(live().history).toBe(history);
      expect(notice()).toContain(busyAbout('a.png'));

      await decodes[0].finish();
      expect(started()).toEqual(['a.png']);
      expectOpened('a.png');
      expect(decodes[0].image.removeAttribute).not.toHaveBeenCalled();
      expect(screen.queryByTestId('file-open-notice')).toBeNull();

      await drop('b.png');
      expect(started()).toEqual(['a.png', 'b.png']);
      await decodes[1].finish();
      expectOpened('b.png');
    }
  );

  it.each([
    ['picker', pick],
    ['drop', drop],
  ])('a single %s decodes once, opens, and says nothing', async (_, open) => {
    await mountWithDocument();
    await open('a.png');
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('refuses every later choice while the first loads, opens the first untouched, and then clears the notice', async () => {
    await mountWithDocument();
    await drop('a.png');
    await openMenuOpen();
    await drop('c.png');
    await drop('d.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).toContain(busyAbout('a.png'));

    await decodes[0].finish();
    expect(started()).toEqual(['a.png']);
    expectOpened('a.png');
    expect(materialised()).toEqual(['a.png']);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('holds the custody while the decoded image is being materialised', async () => {
    await mountWithDocument();
    let release!: () => void;
    bitmapGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pick('a.png');
    await decodes[0].finish();
    await drop('b.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).toContain(busyAbout('a.png'));

    bitmapGate = null;
    await act(async () => release());
    await flush();
    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);

    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('holds the custody while the native picker is up: a drop is refused, and a cancelled picker gives it back', async () => {
    await mountWithDocument();
    await openMenuOpen();
    expect(chooserCount()).toBe(1);

    await drop('a.png');
    expect(started()).toEqual([]);
    expect(notice()).toContain(busyAbout(''));

    fireEvent(pickerInput(), new Event('cancel'));
    await flush();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('a.png');
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expectOpened('a.png');
  });

  it('a later Open while a file loads shows no chooser and changes nothing', async () => {
    await mountWithDocument();
    await pick('a.png');
    await openMenuOpen();
    expect(chooserCount()).toBe(1);
    await decodes[0].finish();
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  const approveByDrop = async () => {
    await drop('a.png');
    await answer('confirm');
  };
  // A picker asks before it shows, a drop once the file has landed.
  const approveByPicker = async () => {
    await openMenuOpen();
    await answer('confirm');
    await choose('a.png');
  };
  it.each([
    ['drop', 'drop', approveByDrop, () => drop('b.png')],
    ['drop', 'picker', approveByDrop, openMenuOpen],
    ['picker', 'drop', approveByPicker, () => drop('b.png')],
    ['picker', 'picker', approveByPicker, openMenuOpen],
  ])(
    'a %s approved and loading is not asked about again by a later %s, which is refused before its discard question',
    async (_, __, approve, chooseLater) => {
      render(tree);
      await flush();
      newBlank(false);
      await approve();
      expect(started()).toEqual(['a.png']);
      const requests = documentRequestCount();
      await chooseLater();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(documentRequestCount()).toBe(requests);

      await decodes[0].finish();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expectOpened('a.png');
      expect(started()).toEqual(['a.png']);
      expect(screen.queryByTestId('file-open-notice')).toBeNull();
    }
  );

  it('a command refused while the first is being asked its discard question counts as no request', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    const requests = documentRequestCount();

    await drop('b.png');
    await openMenuOpen();
    expect(documentRequestCount()).toBe(requests);
    expect(chooserCount()).toBe(0);
    expect(notice()).toContain(busyAbout(''));
    // The question the first command asked is still there, and its answer is still honoured.
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1);
    await answer('confirm');
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expectOpened('a.png');
  });

  it('a declined discard question gives the custody back to the next command', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('cancel');
    expect(started()).toEqual([]);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('b.png');
    await answer('confirm');
    expect(started()).toEqual(['b.png']);
    await decodes[0].finish();
    expectOpened('b.png');
  });

  it('frees the layer canvases of a layered document when the owner goes away while it decodes', async () => {
    const view = await mountWithDocument();
    const canvas = document.createElement('canvas');
    canvas.width = 30;
    canvas.height = 20;
    let finish!: (value: unknown) => void;
    loadDocumentFile.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await drop('a.psd');
    view.unmount();
    await flush();
    await act(async () =>
      finish({
        fileName: 'a.psd',
        document: { size: { width: 30, height: 20 }, warnings: [], layers: { l1: { id: 'l1', bitmap: canvas } } },
      })
    );
    await flush();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('a rejected decode gives the custody back, and later commands open', async () => {
    await mountWithDocument();
    await drop('a.png');
    await pick('b.png');
    expect(started()).toEqual(['a.png']);
    await decodes[0].fail();
    expect(started()).toEqual(['a.png']);

    await pick('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
    await decodes[1].finish();
    expectOpened('b.png');

    await pick('c.png');
    await decodes[2].fail();
    await drop('d.png');
    expect(started()).toEqual(['a.png', 'b.png', 'c.png', 'd.png']);
  });

  it('a lone failed open stays as quiet as before', async () => {
    await mountWithDocument();
    await drop('a.png');
    await decodes[0].fail();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('keeps edits made while a decode is held, and asks again before the file replaces them', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('confirm');
    await drop('b.png');
    expect(screen.queryByTestId('confirm-dialog')).toBeNull(); // the refused file asks nothing
    editDocument();
    const edited = live().history;
    expect(edited.length).toBeGreaterThan(1);
    expect(started()).toEqual(['a.png']);

    await decodes[0].finish();
    await answer('cancel');
    expect(live().history).toBe(edited);
    expect(materialised()).toEqual(['a.png']);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).toHaveBeenCalledTimes(1);

    await drop('c.png');
    await answer('confirm');
    expect(started()).toEqual(['a.png', 'c.png']); // the declined one released the lane
  });

  it('refuses a new document made while a file decodes, and the file still opens', async () => {
    await mountWithDocument();
    await drop('a.png');
    const before = live().documentId;
    // PEWORK-1749: the Store refuses a New from anyone but the decoding command, so it neither replaces the document nor overtakes the file.
    newBlank();
    expect(live().documentId).toBe(before);
    await decodes[0].finish();
    expect(started()).toEqual(['a.png']);
    expect(live().documentId).not.toBe(before);
    expect(live().fileName).toBe('a.png');

    await drop('c.png');
    expect(started()).toEqual(['a.png', 'c.png']);
  });

  it('refuses the picker request of a second Open when the owner unmounts, and starts no further decode', async () => {
    const view = render(tree);
    await flush();
    const settled: unknown[] = [];
    const request = async (name: string) => {
      act(() => {
        void probe.files.openLoadImageDialog({ isWanted: () => true }).then((data) => settled.push([name, data]));
      });
      await choose(name);
    };
    await request('a.png');
    await request('b.png');
    expect(started()).toEqual(['a.png']);
    expect(settled).toEqual([['b.png', null]]);

    view.unmount();
    await flush();
    await decodes[0].finish();
    expect(settled).toEqual([
      ['b.png', null],
      ['a.png', null],
    ]);
    expect(started()).toEqual(['a.png']);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledWith('src');
    expect(materialised()).toEqual([]);
  });

  it('the same file dropped twice opens once and says nothing once it has', async () => {
    await mountWithDocument();
    const twice = new File(['x'], 'a.png', { type: 'image/png', lastModified: 1 });
    const dataTransfer = { types: ['Files'], files: [twice] };
    fireEvent.drop(screen.getByRole('main'), { dataTransfer });
    await flush();
    fireEvent.drop(screen.getByRole('main'), { dataTransfer });
    await flush();
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});

describe('what a refused command may not do to the one that holds the custody', () => {
  function holdMaterialising() {
    let release!: () => void;
    bitmapGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      bitmapGate = null;
      await act(async () => release());
      await flush();
    };
  }

  it.each([
    ['picker', pick],
    ['drop', drop],
  ])('a %s file being materialised is published whole when a later drop is refused', async (_, open) => {
    await mountWithDocument();
    const release = holdMaterialising();
    await open('a.png');
    await decodes[0].finish();
    await drop('b.png');
    await release();
    expectOpened('a.png');
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).not.toHaveBeenCalled();
    expect(decodes[0].image.removeAttribute).not.toHaveBeenCalled();
    expect(started()).toEqual(['a.png']);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('a yes given before the user kept their edits does not replace them without asking', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await pick('a.png');
    await decodes[0].finish();
    editDocument();
    const edited = live().history;
    // A later Open is refused outright: it cannot pick a file or take a second yes in the meantime.
    await openMenuOpen();
    expect(chooserCount()).toBe(1);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    await release();
    // The first file is the one that asks again, because the document changed after its yes.
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await answer('cancel');
    expect(live().history).toBe(edited);
    expect(materialised()).toEqual(['a.png']);
    expect(bitmaps.filter((bitmap) => bitmap.tag).map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1]);
    expect(started()).toEqual(['a.png']);

    await drop('b.png');
    await answer('confirm');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it.each([
    ['picker', pick],
    ['drop', drop],
  ])('a %s file that is refused when it asks again is freed, and the same file opened is not', async (_, open) => {
    await mountWithDocument();
    const release = holdMaterialising();
    await open('a.png');
    await decodes[0].finish();
    editDocument();
    await release();
    await answer('cancel');
    // Nothing opened from it: no document holds the decoded file, so it is freed (and not before it was refused).
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');

    await drop('b.png');
    await answer('confirm');
    await decodes[1].finish();
    expectOpened('b.png');
    expect(decodes[1].image.removeAttribute).not.toHaveBeenCalled();
  });
});

describe('a load that never settles', () => {
  it('never starts a second decode, however long the first takes: it says to reload', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
    await drop('b.png');
    expect(notice()).toContain(busyAbout('a.png'));
    expect(notice()).not.toContain('reload');
    await wait(OPEN_STUCK_AFTER_MS - 1);
    await drop('b.png');
    expect(notice()).toContain(busyAbout('a.png'));
    expect(notice()).not.toContain('reload');
    await wait(1);
    await drop('b.png');
    expect(notice()).toContain(stillOpening('a.png'));
    expect(notice()).not.toContain('still being opened');
    await wait(OPEN_STUCK_AFTER_MS * 10);
    await drop('c.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).toContain(stillOpening('a.png'));

    await decodes[0].finish(); // it settles after all: the custody is free and the notice is out of date
    expect(started()).toEqual(['a.png']);
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    // The bound starts again for the next file.
    await drop('d.png');
    await drop('e.png');
    expect(notice()).toContain(busyAbout('d.png'));
    await decodes[1].finish();
    expectOpened('d.png');
    expect(started()).toEqual(['a.png', 'd.png']);
  });

  it('does not start a second decode beside a publication that hangs', async () => {
    await mountWithDocument();
    holdClock();
    let release!: () => void;
    bitmapGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pick('a.png');
    await decodes[0].finish();
    bitmapGate = null;
    await wait(OPEN_STUCK_AFTER_MS * 10);
    await drop('b.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).toContain(stillOpening('a.png'));

    await act(async () => release());
    await flush();
    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
    await decodes[1].finish();
    expectOpened('b.png');
  });
});

describe('the custody is handed back however a route ends', () => {
  it.each([
    ['dropped', drop],
    ['picked', pick],
  ])('after publishing a %s file throws', async (_, open) => {
    await mountWithDocument();
    const create = globalThis.createImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: { tag?: string }) => {
        if (source.tag === 'a.png') throw new Error('no bitmap');
        return create(source as ImageBitmap);
      })
    );
    await open('a.png');
    await decodes[0].finish();
    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('after StrictMode mounts the provider twice', async () => {
    render(<StrictMode>{tree}</StrictMode>);
    await flush();
    newBlank();
    await flush();
    await drop('a.png');
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expect(live().fileName).toBe('a.png');
  });

  it('after a decode that finishes once the photo has been parked, which publishes nothing', async () => {
    await mountWithDocument();
    await drop('a.png');
    act(() => asDecodingOwner(() => probe.dispatch({ type: 'PARK_LIVE_DOCUMENT' })));
    expect(probe.store.isWorkspaceShell()).toBe(true);
    await decodes[0].finish();
    expect(started()).toEqual(['a.png']);
    expect(materialised()).toEqual([]);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});
