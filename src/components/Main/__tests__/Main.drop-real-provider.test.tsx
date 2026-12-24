import { documentRequestCount } from '../../../hooks/document-requests.ts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../Main.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider, useFile } from '../../../contexts/useFile.tsx';
import { useApp } from '../../../hooks/useApp.ts';
import { useLayers } from '../../../contexts/useLayer.ts';

// Drop (PEWORK-600/601) scenarios through the real providers. Real FileProvider + StoreProvider + UnsavedChangesProvider
// + useApp + Main; mocked: decode (loadDocumentFile), theme, autosave, the tool areas, fit scale and createImageBitmap.
// The independent review of PEWORK-571/600/601 wrote these; the two scenarios marked it.fails document a defect that is
// still open (PEWORK-601 (a), see docs/DOCUMENT-OPEN-ROUTES.md): flip them to `it` when it is fixed.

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
};
const probe = {} as Probe;
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const files = useFile();
  const layers = useLayers();
  const unsaved = useUnsavedChanges();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, files, layers, unsaved });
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
    probe.app.setBlankImage(
      { color, opacity: 1, size: { width: w, height: h }, isBedrock: true },
      clean ? { hasUnsavedChanges: false } : {}
    );
  });
}
/** A real edit through production: a new blank layer appended to history, marks the document dirty. */
function editDocument() {
  act(() => {
    probe.layers.createBlankLayer(
      { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
      false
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

  it.fails(
    'S2 (601a, OPEN DEFECT) clean doc, drop A approved (no prompt), then the user EDITS, then A decode resolves',
    async () => {
      const decodeA = deferred<Decoded>();
      loadDocumentFile.mockReturnValueOnce(decodeA.promise);
      await withDocumentB();
      drop(png('a.png'));
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('confirm-dialog')).toBeNull(); // approval was (or was not) needed
      editDocument();
      const edited = snap();
      await act(async () => {
        decodeA.resolve(decoded('a.png'));
      });
      await flush();
      const after = snap();
      // The assertion that WOULD hold if 601(a) were met: the edited document survives, or a prompt is raised.
      const survived = after.documentId === edited.documentId;
      const prompted = screen.queryByTestId('confirm-dialog') !== null;
      expect(survived || prompted, 'the edit made after approval was replaced silently').toBe(true);
    }
  );

  it.fails(
    'S2b (601a, OPEN DEFECT) DIRTY doc, prompt approved, then MORE edits during the decode, then A resolves',
    async () => {
      const decodeA = deferred<Decoded>();
      loadDocumentFile.mockReturnValueOnce(decodeA.promise);
      await withDocumentB();
      editDocument(); // dirty: the drop needs a prompt
      expect(snap().dirty).toBe(true);
      drop(png('a.png'));
      fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      editDocument(); // work done AFTER the user approved discarding the earlier state
      editDocument();
      const edited = snap();
      await act(async () => {
        decodeA.resolve(decoded('a.png'));
      });
      await flush();
      const after = snap();
      expect(after.documentId === edited.documentId || screen.queryByTestId('confirm-dialog') !== null).toBe(true);
    }
  );

  it('S3 two overlapping drops A then B (both clean-approved): B decodes first then A; and A first then B', async () => {
    const decodeA = deferred<Decoded>();
    const decodeB = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise).mockReturnValueOnce(decodeB.promise);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    drop(png('b.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    await act(async () => decodeA.resolve(decoded('a.png', 30, 20)));
    await flush();
    expect(live().fileName).toBe('b.png');
    expect(imgBitmaps().length).toBe(1);
  });

  it('S3b two overlapping drops: A decodes first and is published before B has been approved/decoded', async () => {
    const decodeA = deferred<Decoded>();
    const decodeB = deferred<Decoded>();
    loadDocumentFile.mockReturnValueOnce(decodeA.promise).mockReturnValueOnce(decodeB.promise);
    await withDocumentB();
    drop(png('a.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    drop(png('b.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    // here both are approved (clean doc). A finishes first => A is stale (B is latest) and must not publish.
    await act(async () => decodeA.resolve(decoded('a.png', 30, 20)));
    await flush();
    const afterA = live().fileName;
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    expect(afterA).not.toBe('a.png');
    expect(live().fileName).toBe('b.png');
    expect(imgBitmaps().length).toBe(1);
  });

  it('S3c in-flight window: A is publishing (createImageBitmap pending) when B (later drop) finishes decoding', async () => {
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
    // B is dropped LATER (clean doc => approved at once) and decodes while A is still materialising
    drop(png('b.png'));
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(2));
    await act(async () => decodeB.resolve(decoded('b.png', 31, 21)));
    await flush();
    await act(async () => bitmapGate!.resolve());
    bitmapGate = null;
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
  it('S13 stale confirmation: prompt open, a New B commits meanwhile, user clicks Discard: no decode, B stays', async () => {
    await withDocumentB();
    editDocument();
    drop(png('a.png'));
    await screen.findByTestId('confirm-dialog');
    newBlank('#0000ff', 60, 45);
    const afterNew = snap();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await flush();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(snap()).toEqual(afterNew);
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
    expect(imgBitmaps().length).toBe(2);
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
