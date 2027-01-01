import { documentRequestCount } from '../../../hooks/document-requests.ts';
import { asDecodingOwner } from '../../../__tests__/fixtures/foreground-owner.ts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../../../contexts/editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});
import Main from '../Main.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider, useFile } from '../../../contexts/useFile.tsx';
import { useApp } from '../../../hooks/useApp.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';

// Drop (PEWORK-600/601) scenarios through the real providers. Real FileProvider + StoreProvider + UnsavedChangesProvider
// + useApp + Main; mocked: decode (loadDocumentFile), theme, autosave, the tool areas, fit scale and createImageBitmap.
// The independent review of PEWORK-571/600/601 wrote most of these; the S2 group pins PEWORK-601 (a): a yes to the discard
// prompt covers only the content the user was asked about.

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../../../contexts/image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light' }) }));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
const nullArea = vi.hoisted(() => () => null);
vi.mock('../MoveToolArea.tsx', () => ({ MoveToolArea: nullArea }));
vi.mock('../CropToolArea.tsx', () => ({ CropToolArea: nullArea }));
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: nullArea }));
vi.mock('../ShapeToolArea.tsx', () => ({ ShapeToolArea: nullArea }));
vi.mock('../TextToolArea.tsx', () => ({ TextToolArea: nullArea }));
vi.mock('../PolygonClickToolArea.tsx', () => ({ PolygonClickToolArea: nullArea }));
vi.mock('../FeatherMagneticLassoToolArea.tsx', () => ({ FeatherMagneticLassoToolArea: nullArea }));
vi.mock('../MagicWandToolArea.tsx', () => ({ MagicWandToolArea: nullArea }));
vi.mock('../RectangularSelectionToolArea.tsx', () => ({ RectangularSelectionToolArea: nullArea }));
vi.mock('../EllipticalSelectionToolArea.tsx', () => ({ EllipticalSelectionToolArea: nullArea }));
vi.mock('../QuickSelectionToolArea.tsx', () => ({ QuickSelectionToolArea: nullArea }));
vi.mock('../SingleRowColumnMarqueeToolArea.tsx', () => ({ SingleRowColumnMarqueeToolArea: nullArea }));
vi.mock('../ColorReplacementToolArea.tsx', () => ({ ColorReplacementToolArea: nullArea }));
vi.mock('../EyedropperToolArea.tsx', () => ({ EyedropperToolArea: nullArea }));
vi.mock('../RulerToolArea.tsx', () => ({ RulerToolArea: nullArea }));
vi.mock('../ColorSamplerToolArea.tsx', () => ({ ColorSamplerToolArea: nullArea }));
vi.mock('../RedEyeToolArea.tsx', () => ({ RedEyeToolArea: nullArea }));
vi.mock('../EraserToolArea.tsx', () => ({ EraserToolArea: nullArea }));
vi.mock('../CloneStampToolArea.tsx', () => ({ CloneStampToolArea: nullArea }));
vi.mock('../SharpenToolArea.tsx', () => ({ SharpenToolArea: nullArea }));
vi.mock('../SmudgeToolArea.tsx', () => ({ SmudgeToolArea: nullArea }));
vi.mock('../DodgeToolArea.tsx', () => ({ DodgeToolArea: nullArea }));
vi.mock('../BurnToolArea.tsx', () => ({ BurnToolArea: nullArea }));
vi.mock('../SpongeToolArea.tsx', () => ({ SpongeToolArea: nullArea }));
vi.mock('../FillToolArea.tsx', () => ({ FillToolArea: nullArea }));
vi.mock('../GradientToolArea.tsx', () => ({ GradientToolArea: nullArea }));
vi.mock('../ViewToolArea.tsx', () => ({ ViewToolArea: nullArea }));
vi.mock('../SpotHealingToolArea.tsx', () => ({ SpotHealingToolArea: nullArea }));
vi.mock('../HealingBrushToolArea.tsx', () => ({ HealingBrushToolArea: nullArea }));
vi.mock('../PatchToolArea.tsx', () => ({ PatchToolArea: nullArea }));
vi.mock('../TextEditOverlay.tsx', () => ({ TextEditOverlay: nullArea }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  files: ReturnType<typeof useFile>;
  layers: ReturnType<typeof useLayers>;
  unsaved: ReturnType<typeof useUnsavedChanges>;
  history: ReturnType<typeof useHistory>;
};
const probe = {} as Probe;
function Probe() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  const app = useApp();
  const files = useFile();
  const layers = useLayers();
  const unsaved = useUnsavedChanges();
  const history = useHistory();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, files, layers, unsaved, history });
  });
  return null;
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

type Decoded = { fileName: string; image: HTMLImageElement };
const image = (width: number, height: number, tag: string) =>
  ({
    complete: true,
    width,
    height,
    naturalWidth: width,
    naturalHeight: height,
    src: '',
    tag,
  }) as unknown as HTMLImageElement;
const decoded = (name: string, w = 30, h = 20): Decoded => ({ fileName: name, image: image(w, h, name) });

/** One recorded createImageBitmap result. */
type Bmp = { source: unknown; close: ReturnType<typeof vi.fn>; width: number; height: number };
let bitmaps: Bmp[] = [];
let bitmapGate: ReturnType<typeof deferred<void>> | null = null;

function mountApp() {
  const view = render(
    <FileProvider>
      <StoreProvider>
        <UnsavedChangesProvider>
          <Probe />
          <Main />
        </UnsavedChangesProvider>
      </StoreProvider>
    </FileProvider>
  );
  return view;
}

const imgBitmaps = () => bitmaps.filter((b) => (b.source as { tag?: string } | null)?.tag);
const live = () => probe.store.getCurrentState();
const snap = () => {
  const s = live();
  return {
    documentId: s.documentId,
    fileName: s.fileName,
    hasImage: s.hasImage,
    dirty: s.hasUnsavedChanges,
    layerIds: Object.keys(s.layers).sort(),
    historyIds: s.history.map((h) => h.id),
    size: { ...s.totalSize },
  };
};

function newBlank(color: string, w = 50, h = 40, clean = true) {
  act(() => {
    // As the decoding command's own write when one is decoding (PEWORK-1749); with none it is an ordinary New.
    asDecodingOwner(() =>
      probe.app.setBlankImage(
        { color, opacity: 1, size: { width: w, height: h }, isBedrock: true },
        clean ? { hasUnsavedChanges: false } : {}
      )
    );
  });
}
/**
 * A real edit through production: a new blank layer appended to history, marks the document dirty. While a decode holds the page
 * the Store refuses an edit from anyone but the decoding command (PEWORK-1749), so an edit the test makes during one is made as
 * that command's own admitted write: these scenarios pin what the import does if a change lands anyway.
 */
function editDocument() {
  act(() => {
    asDecodingOwner(() =>
      probe.layers.createBlankLayer(
        { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
        false
      )
    );
  });
}
const png = (name: string) => new File(['x'], name, { type: 'image/png' });
const drop = (file: File) => {
  const main = screen.getByRole('main');
  fireEvent.dragOver(main, { dataTransfer: { types: ['Files'], files: [file] } });
  fireEvent.drop(main, { dataTransfer: { types: ['Files'], files: [file] } });
};
const flush = async () => {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};

beforeEach(() => {
  loadDocumentFile.mockReset();
  bitmaps = [];
  bitmapGate = null;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      if (bitmapGate) await bitmapGate.promise;
      const s = source as { width?: number; height?: number };
      const bmp: Bmp = { source, close: vi.fn(), width: s.width ?? 10, height: s.height ?? 10 };
      bitmaps.push(bmp);
      return bmp as unknown as ImageBitmap;
    })
  );
});
afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// A tiny helper to ensure a clean slate: open document B (New) so a document exists.
async function withDocumentB() {
  mountApp();
  await flush();
  newBlank('#ff0000', 50, 40);
  await flush();
  expect(live().hasImage).toBe(true);
}

describe('600/601 drop scenarios through the real provider', () => {
  it('S1 drop A, then File>New B while the decode is pending: B stays, A is refused, nothing created for A', async () => {
    const decodeA = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    await withDocumentB();
    const before = snap();
    const requests = documentRequestCount();
    drop(png('a.png'));
    expect(documentRequestCount()).toBe(requests + 1); // a drop is a request (PEWORK-628)
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    newBlank('#0000ff', 60, 45); // New B
    const afterNew = snap();
    expect(afterNew.documentId).not.toBe(before.documentId);
    const bitmapsBefore = bitmaps.length;
    await act(async () => {
      decodeA.resolve(decoded('a.png'));
    });
    await flush();
    expect(snap()).toEqual(afterNew);
    expect(bitmaps.length).toBe(bitmapsBefore); // no raster allocated for the refused A
  });

  const dialog = () => screen.queryByTestId('confirm-dialog');
  const answerPrompt = async (answer: 'confirm' | 'cancel') => {
    fireEvent.click(screen.getByTestId(`confirm-dialog-${answer}-button`));
    await flush();
  };
  /**
   * What a replacement would destroy, by identity: the history entries and what each layer's pixels are made from. The
   * layer records themselves are not compared: promoting a presentation cache republishes them.
   */
  const contentRefs = () => {
    const s = live();
    const layers = Object.values(s.layers);
    return [s.historyIndex, ...s.history, ...layers.flatMap((l) => [l.id, l.source, l.operations, l.pos, l.order])];
  };
  const expectSameContent = (before: unknown[]) => {
    const after = contentRefs();
    expect(after).toHaveLength(before.length);
    after.forEach((value, index) => expect(value).toBe(before[index]));
    for (const layer of Object.values(live().layers)) {
      expect(layer.bitmap ?? layer.tmpCanvas).toBeTruthy();
      expect((layer.bitmap as unknown as Bmp | null)?.close ?? vi.fn()).not.toHaveBeenCalled();
    }
  };
  const expectReleasedOnce = (count: number) => {
    expect(imgBitmaps()).toHaveLength(count);
    for (const b of imgBitmaps()) expect(b.close).toHaveBeenCalledTimes(1);
  };
  /** Document B, then drop A with its decode held. A dirty B answers the prompt with yes first. */
  async function dropWithPendingDecode({ dirty }: { dirty: boolean }) {
    const decodeA = deferred<unknown>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    await withDocumentB();
    if (dirty) editDocument();
    drop(png('a.png'));
    if (dirty) fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    expect(dialog()).toBeNull();
    return async (value: unknown = decoded('a.png')) => {
      await act(async () => decodeA.resolve(value));
      await flush();
    };
  }

  it('S2 clean doc, drop A (no prompt), then the user EDITS: asked, and declining keeps the edited document', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    editDocument();
    const edited = snap();
    const refs = contentRefs();
    await finishDecode();
    expect(dialog()).not.toBeNull();
    expect(snap()).toEqual(edited);
    await answerPrompt('cancel');
    expect(dialog()).toBeNull();
    expect(snap()).toEqual(edited);
    expectSameContent(refs);
    expectReleasedOnce(1);
  });

  it('S2b DIRTY doc, prompt approved, then MORE edits during the decode: asked again, declining keeps them', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: true });
    editDocument(); // work done AFTER the user approved discarding the earlier state
    editDocument();
    const edited = snap();
    const refs = contentRefs();
    await finishDecode();
    expect(dialog()).not.toBeNull();
    await answerPrompt('cancel');
    expect(snap()).toEqual(edited);
    expectSameContent(refs);
    expectReleasedOnce(1);
  });

  it('S2c edit while the bitmap materialises: asked at the commit point, declining keeps the edit', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    bitmapGate = deferred<void>();
    await finishDecode();
    expect(dialog()).toBeNull();
    editDocument();
    const edited = snap();
    const refs = contentRefs();
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
    await flush();
    expect(dialog()).not.toBeNull();
    await answerPrompt('cancel');
    expect(snap()).toEqual(edited);
    expectSameContent(refs);
    expectReleasedOnce(1);
  });

  it('S2d accepting the second prompt opens the dropped file, once, with no third prompt', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: true });
    editDocument();
    await finishDecode();
    await answerPrompt('confirm');
    expect(dialog()).toBeNull();
    expect(live().fileName).toBe('a.png');
    expect(imgBitmaps()).toHaveLength(1);
    expect(imgBitmaps()[0].close).not.toHaveBeenCalled();
  });

  it('S2e an unchanged dirty document is not asked twice', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: true });
    bitmapGate = deferred<void>();
    await finishDecode();
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
    await flush();
    expect(dialog()).toBeNull();
    expect(live().fileName).toBe('a.png');
  });

  it('S2f an edit made while the second prompt is up is asked about again', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    editDocument();
    await finishDecode();
    editDocument();
    const edited = snap();
    await answerPrompt('confirm');
    expect(dialog()).not.toBeNull();
    await answerPrompt('cancel');
    expect(snap()).toEqual(edited);
    expectReleasedOnce(1);
  });

  it('S2g undo during the decode is refused by the Store: the document is unchanged and the first yes stands', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: true });
    const index = live().historyIndex;
    const before = snap();
    await act(async () => {
      await probe.history.undo();
    });
    await flush();
    // PEWORK-1749: a history replay is an edit of the document, and only the decoding command's own publication may make one.
    expect(live().historyIndex).toBe(index);
    expect(snap()).toEqual(before);
    await finishDecode();
    // Nothing changed after the yes, so it is not asked again, and the dropped file opens on it.
    expect(dialog()).toBeNull();
    expect(live().fileName).toBe('a.png');
  });

  it('S2h text typed but not yet placed during the decode is a change: asked', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    probe.store.currentArgs.current = {
      toolName: 'text',
      text: 'typed',
      rect: { x: 0, y: 0, width: 5, height: 5 },
    } as never;
    const before = snap();
    await finishDecode();
    expect(dialog()).not.toBeNull();
    await answerPrompt('cancel');
    expect(snap()).toEqual(before);
    expectReleasedOnce(1);
  });

  it('S2i PSD: edit while its rasters materialise: asked, declining closes each raster exactly once', async () => {
    const layer = (id: string, order: number) => ({
      id,
      order,
      pos: { x: 0, y: 0, width: 20, height: 10 },
      source: { kind: 'image', bitmap: { width: 20, height: 10, tag: id } },
    });
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    bitmapGate = deferred<void>();
    await finishDecode({
      fileName: 'a.psd',
      document: { size: { width: 20, height: 10 }, warnings: [], layers: { l1: layer('l1', 1), l2: layer('l2', 2) } },
    });
    editDocument();
    const edited = snap();
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
    await flush();
    expect(dialog()).not.toBeNull();
    await answerPrompt('cancel');
    expect(snap()).toEqual(edited);
    expectReleasedOnce(2);
  });

  it('S2j a later drop while the first is publishing is refused before it asks; the first asks again about the edit', async () => {
    const decodeB = deferred<Decoded>();
    const finishA = await dropWithPendingDecode({ dirty: false });
    loadDocumentFile.mockReturnValueOnce(decodeB.promise);
    bitmapGate = deferred<void>();
    await finishA();
    editDocument();
    drop(png('b.png'));
    await flush();
    expect(dialog()).toBeNull(); // PEWORK-1642: refused at once, so it asks nothing
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
    await screen.findByTestId('confirm-dialog'); // the first file asks again: the edit is not covered by its yes
    await answerPrompt('cancel');
    expect(dialog()).toBeNull();
    expect(live().fileName).not.toBe('a.png');
    expectReleasedOnce(1);

    // The custody is free again: a drop made now is accepted, after its own question about the edit.
    drop(png('b.png'));
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    expect(live().fileName).toBe('b.png');
  });

  it('S2k a drop while the first decodes is refused and asks nothing; the first asks again about the edit alone', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    editDocument();
    drop(png('b.png'));
    await flush();
    expect(dialog()).toBeNull(); // refused: no question of its own
    const edited = snap();
    const refs = contentRefs();
    await finishDecode();
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1); // the first file's question about the edit
    expect(snap()).toEqual(edited);
    await answerPrompt('cancel');
    expect(dialog()).toBeNull();
    expect(snap()).toEqual(edited);
    expectSameContent(refs);
    expectReleasedOnce(1);
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
  });

  /**
   * What `DrawToolArea` does around a stroke: the press claims the document, the points live only in the tool area, and
   * the release frees the claim and appends in the same turn.
   */
  const pressBrush = () => expect(claimDocumentGesture('brush-stroke', 1)).toBe(true);
  const releaseBrush = async ({ commit }: { commit: boolean }) => {
    act(() => {
      releaseDocumentGesture('brush-stroke', 1);
      if (commit) editDocument();
    });
    await flush();
  };

  /**
   * PEWORK-1749: the command admitted first owns the document. A file dropped while a stroke is open is refused with a notice and
   * decodes nothing, so the stroke settles in the ordinary way instead of ending in a commit the Store refuses; and a stroke
   * attempted while a decode holds the page is refused at its entry (see the S2 scenarios above and StoreContext.foreground-gate).
   */
  it('S2l a stroke in progress when a file is dropped: the file is refused with a notice, nothing is decoded, the stroke settles', async () => {
    await withDocumentB();
    pressBrush();
    const before = snap();
    drop(png('a.png'));
    await flush();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-open-notice').textContent).toContain('A stroke or an edit is still in progress');
    expect(dialog()).toBeNull();
    expect(snap()).toEqual(before);
    await releaseBrush({ commit: true });
    expect(dialog()).toBeNull();
    // The stroke committed exactly once, as it would have with no file dropped.
    expect(snap().historyIds).toHaveLength(before.historyIds.length + 1);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    // And a fresh drop after it settled is asked about the stroke, and opens.
    loadDocumentFile.mockResolvedValueOnce(decoded('a.png'));
    drop(png('a.png'));
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    await waitFor(() => expect(live().fileName).toBe('a.png'));
  });

  it('S2l2 a stroke in progress over unsaved work: the drop is refused before it asks anything', async () => {
    await withDocumentB();
    editDocument();
    pressBrush();
    const before = snap();
    drop(png('a.png'));
    await flush();
    // Refused at the door: no question is put over the stroke, so there is no answer to keep, lose or replay later.
    expect(dialog()).toBeNull();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(snap()).toEqual(before);
    await releaseBrush({ commit: false });
    expect(snap()).toEqual(before);
  });

  it('S2m a stroke that ends without committing: the file chosen after it opens, with no question', async () => {
    await withDocumentB();
    pressBrush();
    drop(png('a.png'));
    await flush();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    await releaseBrush({ commit: false });
    loadDocumentFile.mockResolvedValueOnce(decoded('a.png'));
    drop(png('a.png'));
    await waitFor(() => expect(live().fileName).toBe('a.png'));
    expect(dialog()).toBeNull();
    expect(imgBitmaps()).toHaveLength(1);
    expect(imgBitmaps()[0].close).not.toHaveBeenCalled();
  });

  it('S2n a stroke attempted while a decode holds the page is refused at its entry and said, and a fresh one works after', async () => {
    const finishDecode = await dropWithPendingDecode({ dirty: false });
    // The press that would start a stroke: refused, so nothing previews and no commit is left for the Store to refuse.
    let claimed = true;
    act(() => {
      claimed = claimDocumentGesture('brush-stroke', 1);
    });
    expect(claimed).toBe(false);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(screen.getByTestId('file-open-notice').textContent).toContain('"a.png" is still being opened');
    await finishDecode();
    expect(live().fileName).toBe('a.png');
    pressBrush();
    await releaseBrush({ commit: true });
    expect(dialog()).toBeNull();
  });

  it('S3 two overlapping drops A then B (both clean-approved): B is refused, only A is published, and B opens afterwards', async () => {
    const decodeA = deferred<Decoded>();
    const decodeB = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise).mockReturnValueOnce(decodeB.promise);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    drop(png('b.png'));
    await flush();
    expect(loadDocumentFile).toHaveBeenCalledTimes(1); // PEWORK-1642: B takes no decode beside A
    await act(async () => decodeA.resolve(decoded('a.png', 30, 20)));
    await flush();
    expect(live().fileName).toBe('a.png');
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    expect(imgBitmaps().length).toBe(1);

    drop(png('b.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    expect(live().fileName).toBe('b.png');
  });

  it('S3c in-flight window: B is dropped while A is publishing (createImageBitmap pending) and is refused', async () => {
    const decodeA = deferred<Decoded>();
    const decodeB = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise).mockReturnValueOnce(decodeB.promise);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    // A decodes; its bitmap materialisation is held
    bitmapGate = deferred<void>();
    await act(async () => decodeA.resolve(decoded('a.png', 30, 20)));
    await flush();
    // B is dropped LATER (clean doc => nothing to ask) and takes no decode while A is still materialising
    drop(png('b.png'));
    await flush();
    expect(loadDocumentFile).toHaveBeenCalledTimes(1); // PEWORK-1642
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
    await flush();
    expect(live().fileName).toBe('a.png');
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);

    drop(png('b.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    expect(live().fileName).toBe('b.png');
  });

  it('S5 decode rejects after a newer document exists: one log, B untouched, no unhandled rejection', async () => {
    const decodeA = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    newBlank('#0000ff', 60, 45);
    const afterNew = snap();
    await act(async () => decodeA.reject(new Error('boom')));
    await flush();
    expect(snap()).toEqual(afterNew);
    expect(logged.mock.calls.filter((c) => c[0] === 'Failed to open file:')).toHaveLength(1);
  });

  it('S6a stale raster overtaken DURING bitmap materialisation: bitmap closed exactly once, not adopted, B stays', async () => {
    const decodeA = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    bitmapGate = deferred<void>();
    await act(async () => decodeA.resolve(decoded('a.png')));
    await flush();
    // A is now inside createLayerFromBitmap awaiting createImageBitmap. A New B begins.
    bitmapGate!.resolve();
    // do New B in the same tick before A's continuation: setBlankImage is synchronous
    newBlank('#0000ff', 60, 45);
    const afterNew = snap();
    await flush();
    expect(snap().documentId).toBe(afterNew.documentId);
    expect(imgBitmaps().length).toBe(1);
    for (const b of imgBitmaps()) expect(b.close).toHaveBeenCalledTimes(1);
  });

  it('S8 ordinary drop imports once (control)', async () => {
    loadDocumentFile.mockResolvedValueOnce(decoded('a.png', 30, 20));
    await withDocumentB();
    const before = snap();
    drop(png('a.png'));
    await waitFor(() => expect(live().fileName).toBe('a.png'));
    await flush();
    expect(live().documentId).not.toBe(before.documentId);
    expect(imgBitmaps().length).toBe(1);
    expect(imgBitmaps()[0].close).not.toHaveBeenCalled();
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
  });
});

describe('more 600/601 scenarios', () => {
  it('S13 prompt open, a New meanwhile is refused (the drop owns the page from its reservation), Discard then opens the file', async () => {
    loadDocumentFile.mockResolvedValueOnce(decoded('a.png', 30, 20));
    await withDocumentB();
    editDocument();
    drop(png('a.png'));
    await screen.findByTestId('confirm-dialog');
    const beforeNew = snap();
    newBlank('#0000ff', 60, 45);
    expect(snap()).toEqual(beforeNew);
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await waitFor(() => expect(live().fileName).toBe('a.png'));
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
  });

  it('S16 declined prompt leaves the document and never decodes', async () => {
    await withDocumentB();
    editDocument();
    const before = snap();
    drop(png('a.png'));
    fireEvent.click(await screen.findByTestId('confirm-dialog-cancel-button'));
    await flush();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(snap()).toEqual(before);
  });

  it('S14 PSD overtaken while its rasters materialise: every created bitmap closed exactly once, B stays', async () => {
    await withDocumentB();
    const psd = {
      fileName: 'a.psd',
      document: {
        size: { width: 20, height: 10 },
        warnings: [] as string[],
        layers: {
          l1: { id: 'l1', order: 1, source: { kind: 'image', bitmap: { width: 20, height: 10, tag: 'psd1' } } },
          l2: { id: 'l2', order: 2, source: { kind: 'image', bitmap: { width: 20, height: 10, tag: 'psd2' } } },
        },
      },
    };
    loadDocumentFile.mockResolvedValueOnce(psd);
    bitmapGate = deferred<void>();
    drop(png('a.psd'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    await flush();
    newBlank('#0000ff', 60, 45); // New B while A's rasters are being made
    const afterNew = snap();
    bitmapGate.resolve();
    await flush();
    expect(snap()).toEqual(afterNew);
    // Layers convert one at a time: the one in flight when B arrived was awaited and closed, and the second never started.
    expect(imgBitmaps().length).toBe(1);
    for (const b of imgBitmaps()) expect(b.close).toHaveBeenCalledTimes(1);
  });

  it('S15 whole tree unmounts while the drop decodes: no replacement, no unhandled error, no leaked bitmap', async () => {
    const decodeA = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    cleanup(); // unmounts the whole tree
    await act(async () => decodeA.resolve(decoded('a.png')));
    await flush();
    expect(logged).not.toHaveBeenCalled();
    for (const b of imgBitmaps()) expect(b.close).toHaveBeenCalledTimes(1);
  });

  it('S17 drop A with a clean doc, then File>New B COMPLETES before the decode ends; A decode rejects: exactly one log', async () => {
    const decodeA = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    newBlank('#0000ff');
    const afterNew = snap();
    await act(async () => decodeA.reject(new Error('x')));
    await flush();
    expect(snap()).toEqual(afterNew);
    expect(logged).toHaveBeenCalledExactlyOnceWith('Failed to open file:', new Error('x'));
  });
});

describe('even more 600/601 scenarios', () => {
  it('S15b PSD drop, whole tree unmounts while decoding, then decode resolves', async () => {
    const decodeA = deferred<unknown>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await withDocumentB();
    const n0 = bitmaps.length;
    drop(png('a.psd'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    cleanup();
    const canvas = document.createElement('canvas');
    canvas.width = 20;
    canvas.height = 10;
    const layer = {
      id: 'l1',
      name: 'L1',
      order: 1,
      isBedrock: true,
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      pos: { x: 0, y: 0, width: 20, height: 10 },
      operations: [],
      presentationBounds: null,
      bitmap: canvas,
      source: { kind: 'image', bitmap: canvas, name: 'L1', isBedrock: true, size: { width: 20, height: 10 } },
    };
    await act(async () =>
      decodeA.resolve({
        fileName: 'a.psd',
        document: { size: { width: 20, height: 10 }, warnings: [], layers: { l1: layer } },
      })
    );
    await flush();
    expect(logged).not.toHaveBeenCalled();
    for (const b of bitmaps.slice(n0)) expect(b.close).toHaveBeenCalledTimes(1);
  });
});

describe('closing the last document (PEWORK-581)', () => {
  it('gives the display backing back without building another document-sized canvas, and draws again after', async () => {
    mountApp();
    await flush();
    newBlank('#ff0000', 200, 100);
    await flush();
    const canvas = probe.store.canvasRef.current!;
    expect([canvas.width, canvas.height]).toEqual([200, 100]);

    const errors = vi.spyOn(console, 'error');
    const widths = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
    const heights = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
    // The renderer builds its copy of the old pixels as an OffscreenCanvas, which the setters above never see.
    const offscreen: number[] = [];
    const Offscreen = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Offscreen {
        constructor(width: number, height: number) {
          offscreen.push(width, height);
          super(width, height);
        }
      }
    );
    act(() => {
      probe.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    await flush();

    expect(live().hasImage).toBe(false);
    expect([canvas.width, canvas.height]).toEqual([1, 1]);
    const sized = [...offscreen, ...[...widths.mock.calls, ...heights.mock.calls].map(([value]) => value)];
    expect(Math.max(...sized)).toBeLessThanOrEqual(1);
    expect(errors).not.toHaveBeenCalled();

    newBlank('#0000ff', 60, 45);
    await flush();
    expect([canvas.width, canvas.height]).toEqual([60, 45]);
  });
});
