// PEWORK-1504, PEWORK-1642: routes of the open/drop decode lane that the first route tests leave alone. Same real providers as
// open-decode-lane.routes.test.tsx (FileProvider, StoreProvider, UnsavedChangesProvider, useApp, DesktopHeader, Main), plus the
// mobile menu drawer; the decoder is a promise each test settles, and createImageBitmap, the theme, the autosave status and the
// fit scale are stood in. Clock tests use fake timers, so no real minute passes.
//
// Fails if: a later command is admitted beside the one that holds the custody, gets a second yes over an edit, or revokes the
// holder's; the mobile menu or the empty-editor chooser decodes a file the document has outgrown, or keeps the custody after
// publishing; a refused or overtaken request is left pending (which leaves the chooser's busy flag set for good); a file with
// an empty name lets a second decode start beside it; a refused command is told a holder has outlasted the bound too early
// or too late, or a finished holder's bound is told for the next holder; a notice from earlier business survives a new open;
// a request made after the owner went away decodes.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../../components/Main/Main.tsx';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { MobileMenuDrawer } from '../../components/Mobile/MobileMenuDrawer.tsx';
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
  app: ReturnType<typeof useApp>;
  files: ReturnType<typeof useFile>;
  layers: ReturnType<typeof useLayers>;
};
const probe = {} as Probe;
function Probe() {
  const [store] = useStore();
  const app = useApp();
  const files = useFile();
  const layers = useLayers();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app, files, layers });
  });
  return null;
}

interface Decode {
  name: string;
  image: HTMLImageElement & { removeAttribute: ReturnType<typeof vi.fn> };
  finish: () => Promise<void>;
  fail: () => Promise<void>;
}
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
              <MobileMenuDrawer isOpen onClose={() => undefined} />
              <Main />
            </RightPanelVisibilityProvider>
          </PanelLayoutProvider>
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  </FileProvider>
);

const live = () => probe.store.getCurrentState();
// While a decode holds the page the Store refuses a write from anyone but the decoding command (PEWORK-1749), so a write this
// suite makes during one is that command's own admitted write: the scenarios pin what the import does if a change lands anyway.
const newBlank = (clean = true) =>
  act(() => {
    asDecodingOwner(() =>
      probe.app.setBlankImage(
        { color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true },
        clean ? { hasUnsavedChanges: false } : {}
      )
    );
  });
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
  fireEvent.drop(screen.getByRole('main'), { dataTransfer: { types: ['Files'], files: [file(name)] } });
  await flush();
}
const pickerInput = () => screen.getByTestId('file-open-input');
async function choose(name: string) {
  fireEvent.change(pickerInput(), { target: { files: [file(name)] } });
  await flush();
}
async function desktopOpen() {
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  fireEvent.click(screen.getByTestId('header-file-open-button'));
  await flush();
}
const mobileOpen = async () => {
  fireEvent.click(screen.getByTestId('mobile-menu-open-button'));
  await flush();
};
const chooserOpen = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
  await flush();
};
const notice = () => screen.queryByTestId('file-open-notice')?.textContent ?? '';
/** What a refused command is told while a named file is being opened; `An image` while a command is still asking. */
const busyAbout = (holder: string) => `${holder === '' ? 'An image' : `"${holder}"`} is still being opened`;
const stillOpening = (name: string) =>
  `"${name}" is still opening, so saving and opening may be blocked. If you have to reload the page, unsaved changes may be lost.`;
const overtaken = (name: string) => `"${name}" was not opened because the open document changed first`;
const started = () => decodes.map((decode) => decode.name);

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
function expectOpened(name: string) {
  const state = live();
  expect(state.fileName).toBe(name);
  const layers = Object.values(state.layers);
  expect(layers).toHaveLength(1);
  const own = bitmaps.find((bitmap) => bitmap.tag === name)!;
  expect(layers[0].bitmap).toBe(own);
  expect(own.close).not.toHaveBeenCalled();
}

describe('a later Open cannot be approved over an edit made while an earlier file is being published', () => {
  it('is refused before it asks, so the first file alone asks again', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await desktopOpen();
    await choose('a.png');
    await decodes[0].finish();
    editDocument();
    // A later Open is refused outright: no second yes can be given over the edit, and its picker never shows.
    await desktopOpen();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(notice()).toContain(busyAbout('a.png'));
    await release();
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy(); // the first file asks again, because of the edit
    await answer('confirm');

    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});

describe('the mobile menu Open goes through the same custody', () => {
  it('publishes its file whole when a later drop is refused, though nothing was edited', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await mobileOpen();
    await choose('a.png');
    await decodes[0].finish();
    await drop('b.png');
    expect(started()).toEqual(['a.png']);
    await release();
    expectOpened('a.png');
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).not.toHaveBeenCalled();
  });

  it('refuses a New made while the file is asked (the reservation owns the document), then decodes the file on the same document', async () => {
    await mountWithDocument();
    await mobileOpen();
    const before = live().documentId;
    newBlank();
    expect(live().documentId).toBe(before);
    await choose('a.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).not.toContain(overtaken('a.png'));
    await decodes[0].finish();
    expectOpened('a.png');

    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('refuses a second Open while the first is asked, and hands the custody on once its file is published', async () => {
    await mountWithDocument();
    await mobileOpen();
    await mobileOpen();
    expect(notice()).toContain(busyAbout(''));
    await choose('a.png');
    await decodes[0].finish();
    expectOpened('a.png');
    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });
});

describe('the empty editor chooser goes through the same custody', () => {
  it('publishes its file whole when a later drop is refused, and hands the custody on afterwards', async () => {
    render(tree);
    await flush();
    const release = holdMaterialising();
    await chooserOpen();
    await choose('a.png');
    await decodes[0].finish();
    await drop('b.png');
    expect(started()).toEqual(['a.png']);
    await release();
    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('refuses a document opened while the file is asked (the reservation owns the page), and decodes the file once chosen', async () => {
    render(tree);
    await flush();
    await chooserOpen();
    const before = live().documentId;
    newBlank();
    expect(live().documentId).toBe(before);
    await choose('a.png');
    expect(started()).toEqual(['a.png']);
    expect(notice()).not.toContain(overtaken('a.png'));
  });

  it('hands the custody on once its file is published', async () => {
    render(tree);
    await flush();
    await chooserOpen();
    await choose('a.png');
    await decodes[0].finish();
    expectOpened('a.png');
    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('is not left busy when it is refused for a file that is loading', async () => {
    render(tree);
    await flush();
    await drop('a.png');
    await chooserOpen(); // refused: a file is loading
    expect(started()).toEqual(['a.png']);
    await decodes[0].fail();
    expect(live().hasImage).toBe(false);

    // The chooser's request ended with nothing, so the chooser takes another action.
    await chooserOpen();
    await choose('d.png');
    expect(started()).toEqual(['a.png', 'd.png']);
  });
});

describe('a decoded file that the document change refuses is freed, whichever route picked it', () => {
  it.each([
    ['desktop menu', async () => (await mountWithDocument(), await desktopOpen())],
    ['mobile menu', async () => (await mountWithDocument(), await mobileOpen())],
    [
      'empty-editor chooser',
      async () => {
        render(tree);
        await flush();
        await chooserOpen();
      },
    ],
  ])('%s', async (_name, open) => {
    await open();
    await choose('a.png');
    expect(started()).toEqual(['a.png']);
    // The document changes while the file decodes: what it asked under is out of date, so nothing opens from it.
    newBlank();
    const made = live().documentId;

    await decodes[0].finish();

    expect(live().documentId).toBe(made);
    expect(decodes[0].image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    // The custody is free again, and a file opened afterwards is not freed.
    await drop('b.png');
    await decodes[1].finish();
    expect(decodes[1].image.removeAttribute).not.toHaveBeenCalled();
  });
});

describe('every entry point gives its hold back when its command ends without a file', () => {
  it('the mobile menu, when its discard question is declined', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await mobileOpen();
    await answer('cancel');
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    // Not refused: the next command is admitted, and asks its own question.
    await drop('a.png');
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await answer('confirm');
    expect(started()).toEqual(['a.png']);
  });

  it('the empty-editor chooser, when its native picker is cancelled', async () => {
    render(tree);
    await flush();
    await chooserOpen();
    fireEvent(pickerInput(), new Event('cancel'));
    await flush();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('a.png');
    expect(started()).toEqual(['a.png']);
  });

  it('the desktop menu, when its native picker is cancelled', async () => {
    await mountWithDocument();
    await desktopOpen();
    fireEvent(pickerInput(), new Event('cancel'));
    await flush();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('a.png');
    expect(started()).toEqual(['a.png']);
  });
});

describe('a hold that nobody ends', () => {
  it('is told to reload, after the bound, to a command that finds the native picker up', async () => {
    await mountWithDocument();
    holdClock();
    await desktopOpen(); // the picker is up and nothing was chosen
    await drop('a.png');
    expect(notice()).toContain(busyAbout(''));
    expect(notice()).not.toContain('reload');
    await wait(OPEN_STUCK_AFTER_MS);
    await drop('a.png');
    expect(notice()).toContain(
      'Another open is still waiting for a file or an answer. If nothing is showing and you have to reload the page, unsaved changes may be lost.'
    );
    expect(started()).toEqual([]);
  });
});

describe('a request that no document can take', () => {
  it('settles with null at once when a file is loading, and starts nothing', async () => {
    await mountWithDocument();
    const settled: Array<[string, unknown]> = [];
    const request = async (name: string) => {
      act(() => {
        void probe.files.openLoadImageDialog({ isWanted: () => true }).then((data) => settled.push([name, data]));
      });
      await choose(name);
    };
    await request('a.png');
    await request('b.png');
    await drop('c.png');
    expect(settled).toEqual([['b.png', null]]);
    expect(started()).toEqual(['a.png']);
  });

  it('settles with null when the document changed before its file was chosen', async () => {
    await mountWithDocument();
    const settled: Array<[string, unknown]> = [];
    let wanted = true;
    act(() => {
      void probe.files.openLoadImageDialog({ isWanted: () => wanted }).then((data) => settled.push(['b.png', data]));
    });
    wanted = false;
    await choose('b.png');
    expect(settled).toEqual([['b.png', null]]);
    expect(started()).toEqual([]);
    expect(notice()).toContain(overtaken('b.png'));
  });

  it('a request made without a request object ends its custody with the decode', async () => {
    await mountWithDocument();
    const settled: unknown[] = [];
    act(() => {
      void probe.files.openLoadImageDialog().then((data) => settled.push(data));
    });
    await choose('a.png');
    await decodes[0].finish();
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ fileName: 'a.png' });
    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });

  it('a request made after the owner went away decodes nothing', async () => {
    const view = await mountWithDocument();
    const { decodeForOpen } = probe.files;
    view.unmount();
    await flush();
    await expect(decodeForOpen(file('late.png'), () => true)).resolves.toBeNull();
    expect(started()).toEqual([]);
  });
});

describe('what a file named nothing, a failure and a stale notice do', () => {
  it('a file with an empty name still holds the custody', async () => {
    await mountWithDocument();
    await drop('');
    await drop('b.png');
    expect(started()).toEqual(['']);
    await decodes[0].finish();
    expect(started()).toEqual(['']);

    await drop('b.png');
    expect(started()).toEqual(['', 'b.png']);
  });

  it('a failed file stays quiet even when a command was refused while it loaded', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    expect(notice()).toContain(busyAbout('a.png'));
    await decodes[0].fail();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    await drop('b.png');
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('dismisses the busy notice', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    expect(notice()).toContain(busyAbout('a.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('forgets the notices of earlier business when a new open starts on an idle lane', async () => {
    await mountWithDocument();
    await mobileOpen();
    // A second Open while the first is asked is refused and said; the notice goes when a new open starts on the idle lane.
    await mobileOpen();
    expect(notice()).toContain(busyAbout(''));
    await choose('a.png');
    await decodes[0].finish();
    await drop('c.png');
    expect(notice()).toBe('');
  });
});

describe('what the user decided to keep', () => {
  it('a file approved after the user kept their edits opens on that approval alone', async () => {
    render(tree);
    await flush();
    newBlank(false);
    await drop('a.png');
    await answer('confirm');
    editDocument();
    await decodes[0].finish();
    await answer('cancel'); // asked again about the edit, and kept it
    await drop('b.png');
    await answer('confirm');
    await decodes[1].finish();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expectOpened('b.png');
  });

  it("a command refused while a file is published does not void that file's yes, and the next Open starts clean", async () => {
    render(tree);
    await flush();
    newBlank(false);
    const release = holdMaterialising();
    await drop('a.png');
    await answer('confirm');
    await decodes[0].finish(); // the first file is being published: its raster is held
    editDocument(); // its yes no longer covers the document
    const edited = live().history;
    await desktopOpen(); // refused, so it asks nothing
    await drop('c.png'); // refused too
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    await release(); // the first file asks again, as the edit is not covered
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await answer('cancel');
    expect(live().history).toBe(edited);
    expect(live().fileName).not.toBe('a.png');

    await desktopOpen();
    await answer('confirm');
    await choose('p.png');
    await decodes[1].finish();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expectOpened('p.png');
  });
});

describe('the bound a refused command is told about', () => {
  it('runs from the start of the holder, is the same for every refusal, and ends with the holder', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await wait(OPEN_STUCK_AFTER_MS / 2);
    await drop('c.png');
    expect(notice()).toContain(busyAbout('a.png'));
    await wait(OPEN_STUCK_AFTER_MS / 2 - 1);
    await drop('c.png');
    expect(notice()).toContain(busyAbout('a.png'));
    expect(notice()).not.toContain('reload');
    await wait(1);
    await drop('c.png');
    expect(notice()).toContain(stillOpening('a.png'));

    // The holder ends: the bound goes with it, and the next holder gets a bound of its own.
    await decodes[0].finish();
    expectOpened('a.png');
    expect(started()).toEqual(['a.png']);
    await drop('d.png');
    await wait(OPEN_STUCK_AFTER_MS - 1);
    await drop('e.png');
    expect(notice()).toContain(busyAbout('d.png'));
    expect(notice()).not.toContain('reload');
    await wait(1);
    await drop('e.png');
    expect(notice()).toContain(stillOpening('d.png'));
  });

  it('is not fired by the clock of a holder that has already ended', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await wait(OPEN_STUCK_AFTER_MS - 10_000);
    await decodes[0].finish();
    await drop('b.png'); // a new holder, a minute from its own bound
    await wait(10_000);
    await drop('c.png');
    expect(notice()).toContain(busyAbout('b.png'));
    expect(notice()).not.toContain('reload');
    await wait(OPEN_STUCK_AFTER_MS - 10_000);
    await drop('c.png');
    expect(notice()).toContain(stillOpening('b.png'));
  });
});
