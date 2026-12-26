// PEWORK-1504: routes of the open/drop decode lane that the first route tests leave alone. Same real providers as
// open-decode-lane.routes.test.tsx (FileProvider, StoreProvider, UnsavedChangesProvider, useApp, DesktopHeader, Main), plus the
// mobile menu drawer; the decoder is a promise each test settles, and createImageBitmap, the theme, the autosave status and the
// fit scale are stood in. Clock tests use fake timers, so no real minute passes.
//
// Fails if: a discard question answered yes publishes a file that a later choice replaced while the question was up; the
// mobile menu or the empty-editor chooser publishes a superseded file, decodes a file the document has outgrown, or keeps the
// custody after publishing; a replaced or overtaken request is left pending (which leaves the chooser's busy flag set for
// good); a file with an empty name lets a second decode start beside it; the wait bound restarts when a later file replaces
// the waiting one, or a finished holder's bound fires for the next holder; a notice from earlier business survives a new
// open; a failed file that a later choice replaced is not named; a request made after the owner went away decodes.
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
const replaced = (name: string) => `"${name}" was not opened because you chose another file`;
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

describe('a yes given to a repeated discard question', () => {
  it('does not publish a file that a later choice replaced while the question was up', async () => {
    await mountWithDocument();
    const release = holdMaterialising();
    await desktopOpen();
    await choose('a.png');
    await decodes[0].finish();
    editDocument();
    const edited = live().history;
    // The later Open is approved over the edit, and its picker is still up when the first file asks again.
    await desktopOpen();
    await answer('confirm');
    await release();
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    await choose('b.png');
    await answer('confirm'); // yes to the first file's question, given after the second file was chosen
    expect(live().history).toBe(edited);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).toHaveBeenCalledTimes(1);
    expect(notice()).toContain(replaced('a.png'));

    await decodes[1].finish();
    expectOpened('b.png');
  });
});

describe('the mobile menu Open goes through the same custody', () => {
  it('publishes nothing for a file that a later choice replaced, though nothing was edited', async () => {
    await mountWithDocument();
    const before = live().documentId;
    const release = holdMaterialising();
    await mobileOpen();
    await choose('a.png');
    await decodes[0].finish();
    await drop('b.png');
    await release();
    expect(live().documentId).toBe(before);
    expect(bitmaps.find((bitmap) => bitmap.tag === 'a.png')!.close).toHaveBeenCalledTimes(1);
    expect(notice()).toContain(replaced('a.png'));
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('spends no decode on a file chosen after the document changed, and says so', async () => {
    await mountWithDocument();
    await mobileOpen();
    newBlank();
    const made = live().documentId;
    await choose('a.png');
    expect(started()).toEqual([]);
    expect(live().documentId).toBe(made);
    expect(notice()).toContain(overtaken('a.png'));
  });

  it('hands the custody on once its file is published', async () => {
    await mountWithDocument();
    await mobileOpen();
    await choose('a.png');
    await decodes[0].finish();
    expectOpened('a.png');
    await drop('b.png');
    expect(started()).toEqual(['a.png', 'b.png']);
  });
});

describe('the empty editor chooser goes through the same custody', () => {
  it('publishes nothing for a file that a later drop replaced, and hands the custody on afterwards', async () => {
    render(tree);
    await flush();
    const release = holdMaterialising();
    await chooserOpen();
    await choose('a.png');
    await decodes[0].finish();
    await drop('b.png');
    expect(started()).toEqual(['a.png']);
    await release();
    expect(live().hasImage).toBe(false);
    expect(notice()).toContain(replaced('a.png'));
    expect(started()).toEqual(['a.png', 'b.png']);
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('spends no decode on a file chosen after another document opened, and says so', async () => {
    render(tree);
    await flush();
    await chooserOpen();
    newBlank();
    const made = live().documentId;
    await choose('a.png');
    expect(started()).toEqual([]);
    expect(live().documentId).toBe(made);
    expect(notice()).toContain(overtaken('a.png'));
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

  it('is not left busy when its file is replaced while waiting', async () => {
    render(tree);
    await flush();
    await drop('a.png');
    await chooserOpen();
    await choose('b.png');
    await drop('c.png'); // replaces the chooser's file while it waits
    await decodes[0].fail();
    await decodes[1].fail();
    expect(started()).toEqual(['a.png', 'c.png']);
    expect(live().hasImage).toBe(false);

    // The chooser's request ended with nothing, so the chooser takes another action.
    await chooserOpen();
    await choose('d.png');
    expect(started()).toEqual(['a.png', 'c.png', 'd.png']);
  });
});

describe('a request that no document can take', () => {
  it('settles with null when a later choice replaces it while it waits', async () => {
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
  });

  it('settles with null when the document changes before its turn', async () => {
    await mountWithDocument();
    const settled: Array<[string, unknown]> = [];
    let wanted = true;
    await drop('a.png');
    act(() => {
      void probe.files.openLoadImageDialog({ isWanted: () => wanted }).then((data) => settled.push(['b.png', data]));
    });
    await choose('b.png');
    wanted = false;
    await decodes[0].finish();
    expect(settled).toEqual([['b.png', null]]);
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
    expect(started()).toEqual(['', 'b.png']);
  });

  it('names a file that failed to load after a later choice replaced it', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    await decodes[0].fail();
    expect(notice()).toContain(replaced('a.png'));
    await decodes[1].finish();
    expectOpened('b.png');
  });

  it('dismisses the waiting notice as well as the named files', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    expect(notice()).toContain('Waiting for "a.png"');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('forgets the notices of earlier business when a new open starts on an idle lane', async () => {
    await mountWithDocument();
    await drop('a.png');
    await drop('b.png');
    await decodes[0].finish();
    await decodes[1].finish();
    expect(notice()).toContain(replaced('a.png'));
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

  it('a refusal the user was not asked about does not void the yes given to another file', async () => {
    render(tree);
    await flush();
    newBlank(false);
    const release = holdMaterialising();
    await drop('a.png');
    await answer('confirm');
    await decodes[0].finish(); // the first file is being published: its raster is held
    editDocument(); // its yes no longer covers the document
    await desktopOpen();
    await answer('confirm'); // approved over the edit; the picker stays up
    await drop('c.png');
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy(); // another question is on screen
    await release(); // the first file would ask again, cannot, and opens nothing
    expect(live().fileName).not.toBe('a.png');
    await answer('cancel');
    await choose('p.png');
    await decodes[1].finish();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expectOpened('p.png');
  });
});

describe('the wait bound', () => {
  it('keeps running when a later file replaces the one waiting, and ends with the holder', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS / 2);
    await drop('c.png');
    await wait(OPEN_STUCK_AFTER_MS / 2 - 1);
    expect(notice()).toContain('Waiting for "a.png"');
    await wait(1);
    expect(notice()).toContain('"a.png" is still opening');

    // The holder ends: the bound goes with it, and the next holder gets a bound of its own.
    await decodes[0].finish();
    expect(started()).toEqual(['a.png', 'c.png']);
    await drop('d.png');
    await wait(OPEN_STUCK_AFTER_MS - 1);
    expect(notice()).toContain('Waiting for "c.png"');
    await wait(1);
    expect(notice()).toContain('"c.png" is still opening');
  });

  it('is not fired by the clock of a holder that has already ended', async () => {
    await mountWithDocument();
    holdClock();
    await drop('a.png');
    await drop('b.png');
    await wait(OPEN_STUCK_AFTER_MS - 10_000);
    await decodes[0].finish();
    await drop('c.png'); // waits behind b, a minute from now
    await wait(10_000);
    expect(notice()).toContain('Waiting for "b.png"');
    expect(notice()).not.toContain('still opening');
    await wait(OPEN_STUCK_AFTER_MS - 10_000);
    expect(notice()).toContain('"b.png" is still opening');
  });
});
