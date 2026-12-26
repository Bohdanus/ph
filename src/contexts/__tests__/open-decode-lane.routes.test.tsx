// PEWORK-1504: File > Open and drag-and-drop share one decode custody. Real FileProvider, StoreProvider,
// UnsavedChangesProvider, useApp, DesktopHeader and Main; the decoder is a promise each test settles, and
// createImageBitmap, the theme, the autosave status and the fit scale are stood in.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../../components/Main/Main.tsx';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { PanelLayoutProvider } from '../PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../RightPanelVisibility.tsx';
import { useApp } from '../../hooks/useApp.ts';
import { useLayers } from '../useLayer.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { OPEN_STUCK_AFTER_MS } from '../open-decode-lane.ts';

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
  const [store, dispatch] = useStore();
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
const editDocument = () =>
  act(() => {
    probe.layers.createBlankLayer(
      { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
      false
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
const replaced = (name: string) => `"${name}" was not opened because you chose another file`;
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

describe('one decode at a time across File > Open and drop', () => {
  it.each([
    ['picker then picker', pick, pick],
    ['picker then drop', pick, drop],
    ['drop then picker', drop, pick],
    ['drop then drop', drop, drop],
  ])('%s: the second file waits, the first is discarded unpublished', async (_, first, second) => {
    await mountWithDocument();
    const before = live().documentId;
    await first('a.png');
    await second('b.png');
    expect(started()).toEqual(['a.png']);
    expect(live().documentId).toBe(before);

    await decodes[0].finish();
    expect(started()).toEqual(['a.png', 'b.png']);
    expect(live().documentId).toBe(before);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledWith('src');
    expect(notice()).toContain(replaced('a.png'));

    await decodes[1].finish();
    expect(materialised()).toEqual(['b.png']);
    expectOpened('b.png');
  });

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

  it('three rapid choices keep only the latest waiting and name both that were dropped', async () => {
    await mountWithDocument();
    await drop('a.png');
    await pick('b.png');
    await drop('c.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).toContain(replaced('b.png'));

    await decodes[0].finish();
    expect(started()).toEqual(['a.png', 'c.png']);
    await decodes[1].finish();
    expectOpened('c.png');
    expect(notice()).toContain(replaced('a.png'));
    expect(materialised()).toEqual(['c.png']);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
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

    bitmapGate = null;
    await act(async () => release());
    await waitFor(() => expect(started()).toEqual(['a.png', 'b.png']));
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('a cancelled later picker does not overtake the file already approved', async () => {
    await mountWithDocument();
    await pick('a.png');
    await openMenuOpen();
    fireEvent(pickerInput(), new Event('cancel'));
    await flush();
    await decodes[0].finish();
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('a declined later drop does not overtake the file already approved', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('confirm');
    await drop('b.png');
    await answer('cancel');
    expect(started()).toEqual(['a.png']);
    await decodes[0].finish();
    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);
  });

  it('neither a cancelled nor a declined third choice overtakes the file waiting its turn', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('confirm');
    await drop('b.png');
    await answer('confirm');
    await drop('declined.png');
    await answer('cancel');
    await openMenuOpen();
    await answer('confirm');
    fireEvent(pickerInput(), new Event('cancel'));
    await flush();
    expect(started()).toEqual(['a.png']);
    expect(notice()).not.toContain('was not opened');

    await decodes[0].finish();
    await decodes[1].finish();
    expectOpened('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('frees the layer canvases of a layered document that a later file replaced', async () => {
    await mountWithDocument();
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
    await drop('b.png');
    expect(started()).toEqual([]);
    await act(async () =>
      finish({
        fileName: 'a.psd',
        document: { size: { width: 30, height: 20 }, warnings: [], layers: { l1: { id: 'l1', bitmap: canvas } } },
      })
    );
    await flush();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(started()).toEqual(['b.png']);
  });

  it('a rejected decode hands the lane to the waiting file, and to later ones', async () => {
    await mountWithDocument();
    await drop('a.png');
    await pick('b.png');
    expect(started()).toEqual(['a.png']);
    await decodes[0].fail();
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

  it('says so when the file that replaced another cannot be loaded either', async () => {
    await mountWithDocument();
    const before = live().documentId;
    await drop('a.png');
    await drop('b.png');
    await decodes[0].finish();
    await decodes[1].fail();
    expect(live().documentId).toBe(before);
    expect(notice()).toContain('"b.png" was not opened: it could not be loaded.');
  });

  it('keeps edits made while a decode is held, and asks again before the waiting file replaces them', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('confirm');
    await drop('b.png');
    await answer('confirm');
    editDocument();
    const edited = live().history;
    expect(edited.length).toBeGreaterThan(1);
    expect(started()).toEqual(['a.png']);

    await decodes[0].finish();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull(); // the discarded file asks nothing
    await decodes[1].finish();
    await answer('cancel');
    expect(live().history).toBe(edited);
    expect(materialised()).toEqual(['b.png']);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'b.png')!.close).toHaveBeenCalledTimes(1);

    await drop('c.png');
    await answer('confirm');
    expect(started()).toEqual(['a.png', 'b.png', 'c.png']); // the declined one released the lane
  });

  it('spends no decode on a waiting file when a new document is made first', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    newBlank();
    const made = live().documentId;
    await decodes[0].finish();
    expect(started()).toEqual(['a.png']);
    expect(live().documentId).toBe(made);
    expect(notice()).toContain('"b.png" was not opened because the open document changed first');

    await drop('c.png');
    expect(started()).toEqual(['a.png', 'c.png']);
  });

  it('says so when an earlier file opened while the picker for a later one was still up', async () => {
    await mountWithDocument();
    await drop('a.png');
    await openMenuOpen();
    await decodes[0].finish();
    await choose('b.png');
    expect(started()).toEqual(['a.png']);
    expectOpened('a.png');
    expect(notice()).toContain('"b.png" was not opened because the open document changed first');
  });

  it('settles both picker requests when the owner unmounts, and starts no further decode', async () => {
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
    expect(settled).toEqual([]);

    view.unmount();
    await flush();
    expect(settled).toEqual([['b.png', null]]);
    await decodes[0].finish();
    expect(settled).toEqual([
      ['b.png', null],
      ['a.png', null],
    ]);
    expect(started()).toEqual(['a.png']);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledWith('src');
    expect(materialised()).toEqual([]);
  });

  it('the same file chosen twice is not reported as dropped', async () => {
    await mountWithDocument();
    const twice = new File(['x'], 'a.png', { type: 'image/png', lastModified: 1 });
    const dataTransfer = { types: ['Files'], files: [twice] };
    fireEvent.drop(screen.getByRole('main'), { dataTransfer });
    await flush();
    fireEvent.drop(screen.getByRole('main'), { dataTransfer });
    await flush();
    await decodes[0].finish();
    await decodes[1].finish();
    expectOpened('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});

describe('what a superseded file may not do', () => {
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
  ])('a %s file superseded while materialising publishes nothing, though nothing was edited', async (_, open) => {
    await mountWithDocument();
    const before = live().documentId;
    const release = holdMaterialising();
    await open('a.png');
    await decodes[0].finish();
    await drop('b.png');
    await release();
    expect(live().documentId).toBe(before);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).toHaveBeenCalledTimes(1);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledWith('src');
    expect(notice()).toContain(replaced('a.png'));
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('a picker file superseded after an edit asks nothing', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await pick('a.png');
    await decodes[0].finish();
    editDocument();
    await drop('b.png');
    await answer('confirm');
    await release();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('a yes given before the user kept their edits does not replace them without asking', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await pick('a.png');
    await decodes[0].finish();
    editDocument();
    const edited = live().history;
    // The later Open is approved while the edit is unsaved, and its picker is still up when the first file asks.
    await openMenuOpen();
    await answer('confirm');
    await release();
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await choose('b.png');
    await answer('cancel');
    await decodes[1].finish();
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await answer('cancel');
    expect(live().history).toBe(edited);
    expect(materialised()).toEqual(['a.png', 'b.png']);
    expect(bitmaps.filter((bitmap) => bitmap.tag).map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1, 1]);
  });
});

describe('a load that never settles', () => {
  const waitingFor = (name: string) => `Waiting for "${name}" to finish opening.`;

  it('says what a chosen file waits for, then stops waiting after the bound', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
    await drop('b.png');
    expect(notice()).toContain(waitingFor('a.png'));
    await wait(OPEN_STUCK_AFTER_MS - 1);
    expect(started()).toEqual(['a.png']);
    await wait(1);
    expect(started()).toEqual(['a.png', 'b.png']);
    expect(notice()).toContain('"a.png" was not opened: it took too long to load.');
    expect(notice()).not.toContain('Waiting for');

    await decodes[1].finish();
    expectOpened('b.png');
    const opened = live().documentId;
    await decodes[0].finish(); // it arrives after all
    expect(live().documentId).toBe(opened);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledWith('src');
    expect(materialised()).toEqual(['b.png']);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('settles the request it gave up on', async () => {
    await mountWithDocument();
    holdClock();
    const settled: unknown[] = [];
    act(() => {
      void probe.files.openLoadImageDialog().then((data) => settled.push(data));
    });
    await choose('a.png');
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS);
    expect(settled).toEqual([null]);
  });

  it('gives up on one load only: a second stuck one asks for a reload, and no third decode starts', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS);
    await drop('c.png');
    expect(notice()).toContain(waitingFor('b.png'));
    await wait(OPEN_STUCK_AFTER_MS);
    expect(started()).toEqual(['a.png', 'b.png']);
    expect(notice()).toContain('Opening is stuck on "b.png". Save your work and reload the page');
    await drop('d.png');
    await wait(OPEN_STUCK_AFTER_MS);
    expect(started()).toEqual(['a.png', 'b.png']);

    await decodes[1].finish();
    expect(started()).toEqual(['a.png', 'b.png', 'd.png']);
    await decodes[2].finish();
    expectOpened('d.png');
  });

  it('proceeds as soon as the load it gave up on arrives, if the next one is overdue too', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS);
    await drop('c.png');
    await wait(OPEN_STUCK_AFTER_MS);
    expect(notice()).toContain('Opening is stuck on "b.png"');
    await decodes[0].finish();
    expect(started()).toEqual(['a.png', 'b.png', 'c.png']);
    expect(notice()).not.toContain('Opening is stuck');
    await decodes[2].finish();
    expectOpened('c.png');
  });

  it('does not give up on a file whose discard question is still unanswered', async () => {
    await mountWithDocument();
    holdClock();
    let release!: () => void;
    bitmapGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pick('a.png');
    await decodes[0].finish();
    bitmapGate = null;
    editDocument();
    const edited = live().history;
    await openMenuOpen();
    await answer('confirm');
    await act(async () => release());
    await flush();
    await choose('b.png'); // the first file's question is on screen
    await wait(OPEN_STUCK_AFTER_MS * 3);
    expect(started()).toEqual(['a.png']);
    expect(live().history).toBe(edited);
    await answer('cancel');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('gives up on a publication that hangs, which then publishes nothing', async () => {
    await mountWithDocument();
    holdClock();
    let release!: () => void;
    bitmapGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pick('a.png');
    await decodes[0].finish();
    bitmapGate = null;
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS);
    await decodes[1].finish();
    expectOpened('b.png');
    const opened = live().documentId;
    await act(async () => release());
    await flush();
    expect(live().documentId).toBe(opened);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).toHaveBeenCalledTimes(1);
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

  it('spends no decode on a waiting file once the photo has been parked', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    act(() => probe.dispatch({ type: 'PARK_LIVE_DOCUMENT' }));
    expect(probe.store.isWorkspaceShell()).toBe(true);
    await decodes[0].finish();
    expect(started()).toEqual(['a.png']);
  });
});
