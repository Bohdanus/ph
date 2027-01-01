/**
 * PEWORK-584: what a user loses or sees mixed when editing two photos. The providers, the Add Photo route, the
 * workspace binding and the tool areas are real; the decoder and the memory admission are supplied here.
 *
 * The cases of PEWORK-1458 to 1462 were expected failures and are fixed. Each remaining `it.fails` states the wanted
 * behaviour of a defect that exists on this source. When its fix lands the case starts to pass, vitest reports that, and
 * it becomes an ordinary `it`. Every one has an ordinary control beside it, so it cannot fail because the harness is broken. Playwright `test.fail` is not used: the e2e report gate rejects it.
 */
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admission = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: () => admission.reserve(),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { ColorSamplerToolArea } from '../../components/Main/ColorSamplerToolArea.tsx';
import { RulerToolArea } from '../../components/Main/RulerToolArea.tsx';
import { MobileLayersDrawer } from '../../components/Mobile/MobileLayersDrawer.tsx';
import SidebarRight from '../../components/SidebarRight/SidebarRight.tsx';
import { liveDragCursorCount } from '../../hooks/dragCursorLock.ts';
import { Zoom } from '../../components/ToolbarsRight/View/View.tsx';
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { addFilter, EMPTY_FILTER_STACK } from '../../filters/filter-stack.ts';
import { addColorSampler, resetColorSamplersForTest, useColorSamplers } from '../../tools/color-sampler-store.ts';
import {
  resetRulerMeasurementForTest,
  setRulerMeasurement,
  useRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { pageView } from '../open-physical-scope.ts';
import type { DocumentSlice } from '../document-slice.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { inspectWorkspaceRegistry } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { DEFAULT_VIEW_STATE, viewStateRef, viewTransformOf } from '../view-state.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

/** Both photos have this size and file name, so nothing can tell them apart by either. */
const SIZE = { width: 4, height: 3 };
const NAME = 'photo.png';
const PHOTO_A = 'pe584-a';

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

function makeBitmap(
  source: ImageBitmapSource,
  close: () => void = () => chargedAtClose.push(ledger.snapshot().liveBytes)
) {
  const size =
    source instanceof HTMLImageElement
      ? { width: source.naturalWidth || source.width, height: source.naturalHeight || source.height }
      : (source as { width: number; height: number });
  if (!size.width || !size.height) throw new Error('test decoder must receive a sized source');
  return { width: size.width, height: size.height, close } as unknown as ImageBitmap;
}

function photoA(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...SIZE };
  const bitmap = Object.assign(document.createElement('canvas'), SIZE);
  const layer = createMockLayer({ id: 'base', name: NAME, order: 0, isBedrock: true, pos: frame, bitmap });
  const layers = { [layer.id]: layer };
  return {
    documentId: PHOTO_A,
    history: [
      {
        id: 'open-a',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    updates: {
      fileName: NAME,
      totalSize: SIZE,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

type Tool = 'none' | 'color-sampler' | 'ruler' | 'gallery' | 'panels' | 'drawer' | 'zoom';

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    addPhoto: useSecondPhotoOpen(),
    samplers: useColorSamplers(),
    ruler: useRulerMeasurement(),
  };
}

const gallery = { current: null as unknown as ReturnType<typeof useFilterGallery> };
function Gallery() {
  const value = useFilterGallery();
  // eslint-disable-next-line react-hooks/immutability -- the probe hands the live hook to the test
  gallery.current = value;
  return null;
}

/** The tool area as `Main` mounts it: keyed by the document, and only while its tool is selected. */
function ToolArea({ tool }: { tool: Tool }) {
  const [{ documentId, documentRevision }] = useStore();
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const key = `${documentId}:${documentRevision}`;
  if (tool === 'color-sampler') return <ColorSamplerToolArea key={key} overlayCtxRef={overlayCtxRef} />;
  if (tool === 'ruler') return <RulerToolArea key={key} overlayCtxRef={overlayCtxRef} />;
  if (tool === 'panels') return <SidebarRight />;
  if (tool === 'drawer') return <MobileLayersDrawer isOpen onClose={() => undefined} />;
  if (tool === 'zoom') return <Zoom />;
  return tool === 'gallery' ? <Gallery /> : null;
}

function mount(tool: Tool = 'none') {
  const editor = { current: null as unknown as ReturnType<typeof useEditor> };
  const Probe = () => {
    const value = useEditor();
    // eslint-disable-next-line react-hooks/immutability -- the probe hands the live hooks to the test
    editor.current = value;
    return null;
  };
  const tree = (selected: Tool) => (
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <SecondPhotoProvider>
            <Probe />
            <ToolArea tool={selected} />
          </SecondPhotoProvider>
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  const view = render(tree(tool));
  act(() => editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() }));
  const live = () => editor.current.store.getCurrentState();
  const sessions = () => editor.current.owner.workspace.getSnapshot().sessions;

  /** Asks for photo B through File > Add Photo's own route. */
  const pickB = () => {
    act(() => editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
  };
  /** Adds photo B and returns its document id. */
  const addB = async () => {
    pickB();
    await waitFor(() => expect(sessions()).toHaveLength(2));
    expect(live().documentId).not.toBe(PHOTO_A);
    return live().documentId;
  };
  const switchTo = async (documentId: string) => {
    const { id } = sessions().find((session) => session.data.documentId === documentId)!;
    let outcome: unknown;
    await act(async () => {
      outcome = await editor.current.owner.workspace.switchTo(id);
    });
    return outcome;
  };
  /** Switches and requires it to have happened. */
  const show = async (documentId: string) => {
    expect(await switchTo(documentId)).toMatchObject({ ok: true });
    expect(live().documentId).toBe(documentId);
  };
  const close = async (documentId: string) => {
    const { id } = sessions().find((session) => session.data.documentId === documentId)!;
    let outcome: unknown;
    await act(async () => {
      outcome = await editor.current.owner.closePhoto(id, async () => 'discard');
    });
    return outcome;
  };
  const layersOf = (documentId: string) => {
    const parked = inspectWorkspaceRegistry(editor.current.owner).sessions.find(
      (session) => session.data.documentId === documentId
    )!.data as DocumentSlice;
    return Object.keys((live().documentId === documentId ? live() : parked).layers).length;
  };
  return {
    editor,
    live,
    sessions,
    pickB,
    addB,
    switchTo,
    show,
    close,
    layersOf,
    select: (next: Tool) => view.rerender(tree(next)),
  };
}

/** Holds every `createImageBitmap` until released. */
function holdBitmaps() {
  const make = globalThis.createImageBitmap;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = vi.fn();
  vi.stubGlobal('createImageBitmap', async (source: ImageBitmap) => {
    calls();
    await gate;
    return make(source);
  });
  return { calls, release };
}

let ledger: WorkspaceMemoryLedger;
/** The bytes the ledger still charged at each bitmap close, in order. */
let chargedAtClose: number[];

beforeEach(() => {
  viewStateRef.current = DEFAULT_VIEW_STATE;
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  ledger = new WorkspaceMemoryLedger(1024);
  chargedAtClose = [];
  admission.reserve.mockImplementation(async () => {
    const bytes = SIZE.width * SIZE.height * 4;
    const reservation = reserveForHolder(ledger, bytes);
    if (!reservation.ok) throw new Error('the test ledger is full');
    let committed = false;
    return {
      ok: true,
      ...SIZE,
      finalBytes: bytes,
      peakExtraBytes: 0,
      pending: reservation.pending,
      isCurrent: () => true,
      // This fixture counts the incoming raster only. The outgoing ledger
      // and display charge are exercised by the admission and provider suites.
      outgoing: {
        bytes: { photo: 0, workspace: 0 },
        commit: (secondDocumentId: string) => {
          committed ||= secondDocumentId !== PHOTO_A && reservation.pending.state === 'materialized';
          return committed;
        },
        drain: () => ({ ok: true as const }),
        rollback: () =>
          !committed && reservation.pending.state !== 'pending' && reservation.pending.state !== 'cancelled',
      },
    };
  });
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: NAME,
    image: Object.assign(document.createElement('img'), SIZE),
  }));
  vi.stubGlobal('createImageBitmap', async (source: ImageBitmapSource) => makeBitmap(source));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(PHOTO_A);
  viewStateRef.current = DEFAULT_VIEW_STATE;
});

const ZOOMED = { zoom: 3, panX: 40, panY: -25 };

describe('the view of each photo', () => {
  it('control: a photo added beside a zoomed one opens at the default view', async () => {
    const h = mount();
    act(() => h.editor.current.store.setViewState(ZOOMED));
    expect(viewTransformOf(viewStateRef.current)).toMatchObject(ZOOMED);
    await h.addB();
    expect(viewTransformOf(viewStateRef.current)).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
  });

  it('A comes back at the zoom and pan it was left at', async () => {
    const h = mount();
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.addB();
    await h.show(PHOTO_A);
    expect(viewTransformOf(viewStateRef.current)).toMatchObject(ZOOMED);
  });

  it('zooming A does not zoom B', async () => {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.show(b);
    expect(viewTransformOf(viewStateRef.current)).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
  });

  it('the view preferences stay those of the workspace', async () => {
    const h = mount();
    act(() => h.editor.current.store.setViewState({ ...ZOOMED, showPixelGrid: true }));
    await h.addB();
    act(() => h.editor.current.store.setViewState({ showPixelGrid: false }));
    await h.show(PHOTO_A);
    expect(viewStateRef.current).toMatchObject({ ...ZOOMED, showPixelGrid: false });
  });

  it('closing the photo on screen brings back the view of the one shown next', async () => {
    const h = mount();
    act(() => h.editor.current.store.setViewState(ZOOMED));
    const b = await h.addB();
    expect(await h.close(b)).toMatchObject({ ok: true });
    expect(h.live().documentId).toBe(PHOTO_A);
    expect(viewTransformOf(viewStateRef.current)).toMatchObject(ZOOMED);
  });

  it('A keeps its magnification when the canvas area shrank while it was away', async () => {
    const h = mount();
    const area = document.createElement('div');
    const resize = (width: number, height: number) => {
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height));
      for (const [key, value] of Object.entries({ clientWidth: width, clientHeight: height }))
        Object.defineProperty(area, key, { configurable: true, value });
      Object.defineProperty(area, 'offsetWidth', { configurable: true, value: width });
      Object.defineProperty(area, 'offsetHeight', { configurable: true, value: height });
    };
    resize(400, 300);
    h.editor.current.store.containerRef.current = area;
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.addB();
    resize(200, 150);
    await h.show(PHOTO_A);
    expect(viewStateRef.current).toMatchObject({ ...ZOOMED, fitScaleCompensation: 2 });
  });
});

describe('copying from one photo into the other', () => {
  const clipboard = () => ({
    bitmap: Object.assign(document.createElement('canvas'), { width: 2, height: 2 }),
    copiedAt: 1,
    name: 'Selection copy',
    pos: { x: 0, y: 0, width: 2, height: 2 },
    sourceSelectionId: 'selection-a',
    sourceTool: 'rectangular-selection' as const,
  });

  it('control: pixels copied in A are still there after a switch to an open B', async () => {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    const copied = clipboard();
    act(() => h.editor.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: copied }));
    await h.show(b);
    expect(h.live().selectionClipboard).toEqual(copied);
  });

  it('pixels copied in A are still there after B is added', async () => {
    const h = mount();
    const copied = clipboard();
    act(() => h.editor.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: copied }));
    expect(h.live().selectionClipboard).toEqual(copied);
    await h.addB();
    expect(h.live().selectionClipboard).toEqual(copied);
  });

  it('the copied pixels outlive the photo they came from, are never closed, and paste into B only', async () => {
    const h = mount();
    const closeBitmap = vi.fn();
    const copied = {
      ...clipboard(),
      bitmap: Object.assign(document.createElement('canvas'), { width: 2, height: 2, close: closeBitmap }),
    };
    act(() => h.editor.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: copied }));
    const b = await h.addB();
    expect(await h.close(PHOTO_A)).toMatchObject({ ok: true });
    expect(h.live().selectionClipboard).toBe(copied);
    await act(async () => {
      expect(await h.editor.current.clipboard.pasteSelectionClipboard()).toBe(true);
    });
    expect(h.layersOf(b)).toBe(2);
    await settlePage();
    expect(await h.close(b)).toMatchObject({ ok: true });
    expect(h.live().selectionClipboard).toBe(copied);
    expect(closeBitmap).not.toHaveBeenCalled();
  });
});

describe('measurements left on a photo', () => {
  const LINE = { start: { x: 0, y: 0 }, end: { x: 3, y: 2 } };

  it('control: neither the samplers nor the ruler line of A shows on B, which has the same size', async () => {
    const h = mount('color-sampler');
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    expect(h.editor.current.samplers).toHaveLength(1);
    await h.addB();
    expect(h.editor.current.samplers).toHaveLength(0);
  });

  it('the colour samplers of A are back when A is', async () => {
    const h = mount('color-sampler');
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    await h.addB();
    await h.show(PHOTO_A);
    expect(h.editor.current.samplers).toEqual([{ id: 1, point: { x: 1, y: 1 }, color: '#112233' }]);
  });

  it('the ruler line of A is back when A is', async () => {
    const h = mount('ruler');
    act(() => setRulerMeasurement(LINE));
    expect(h.editor.current.ruler).toEqual(LINE);
    await h.addB();
    await h.show(PHOTO_A);
    expect(h.editor.current.ruler).toEqual(LINE);
  });

  it('each photo has its own, also when another tool was selected for the switches', async () => {
    const h = mount('color-sampler');
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    const samplersOfA = h.editor.current.samplers;
    h.select('none');
    const b = await h.addB();
    h.select('color-sampler');
    act(() => void addColorSampler({ x: 2, y: 2 }, '#445566'));
    const samplersOfB = h.editor.current.samplers;
    h.select('none');
    await h.show(PHOTO_A);
    h.select('color-sampler');
    expect(h.editor.current.samplers).toBe(samplersOfA);
    await h.show(b);
    expect(h.editor.current.samplers).toBe(samplersOfB);
  });

  it.each(['A', 'B'])('a crop of %s drops the measurements of that photo only', async (cropped) => {
    const h = mount('color-sampler');
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    const b = await h.addB();
    act(() => void addColorSampler({ x: 2, y: 2 }, '#445566'));
    if (cropped === 'A') await h.show(PHOTO_A);
    act(() => void h.editor.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 2, y2: 2 }));
    expect(h.live().totalSize).toEqual({ width: 2, height: 2 });
    expect(h.editor.current.samplers).toHaveLength(0);
    await h.show(cropped === 'A' ? b : PHOTO_A);
    expect(h.editor.current.samplers).toHaveLength(1);
    await h.show(cropped === 'A' ? PHOTO_A : b);
    expect(h.editor.current.samplers).toHaveLength(0);
  });

  it('they go with their photo when it is closed, and nothing of them reaches the document', async () => {
    const h = mount('ruler');
    const before = h.live();
    act(() => setRulerMeasurement(LINE));
    expect(h.live()).toBe(before);
    const b = await h.addB();
    expect(await h.close(PHOTO_A)).toMatchObject({ ok: true });
    expect(h.editor.current.ruler).toBeNull();
    act(() => setRulerMeasurement(LINE));
    expect(await h.close(b)).toMatchObject({ ok: true });
    expect(h.editor.current.ruler).toBeNull();
  });
});

describe('switching while something is open or running', () => {
  it('control: with the Filter Gallery closed again the switch goes through', async () => {
    const h = mount('gallery');
    h.select('none');
    await h.addB();
    expect(await h.switchTo(PHOTO_A)).toMatchObject({ ok: true });
  });

  it('an open Filter Gallery with no filter in it does not block switching', async () => {
    const h = mount();
    await h.addB();
    h.select('gallery');
    expect(await h.switchTo(PHOTO_A)).toMatchObject({ ok: true });
  });

  it('a Filter Gallery with a filter in it blocks switching until it is cancelled', async () => {
    const h = mount();
    const b = await h.addB();
    h.select('gallery');
    const stack = addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'f1');
    // Whether this layer can be previewed does not matter: the stack is a draft either way.
    act(() => void gallery.current.previewStack(stack));
    const { history } = h.live();
    expect(await h.switchTo(PHOTO_A)).toMatchObject({ ok: false });
    expect(h.live().documentId).toBe(b);
    act(() => gallery.current.cancelPreview());
    await h.show(PHOTO_A);
    await h.show(b);
    expect(h.live().history).toBe(history);
  });

  /** Pastes into A and, when asked, tries to switch to B while the pasted raster is still being made. */
  async function pasteIntoA(switchAway: boolean) {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    const { calls, release } = holdBitmaps();
    let pasted!: Promise<unknown>;
    act(() => {
      pasted = h.editor.current.layers.createLayerFromBitmap({
        bitmap: Object.assign(document.createElement('canvas'), { width: 2, height: 2 }),
        name: 'pasted into A',
        pos: { x: 0, y: 0, width: 2, height: 2 },
      });
    });
    expect(calls).toHaveBeenCalledOnce();
    if (switchAway) expect(await h.switchTo(b)).toMatchObject({ ok: false });
    await act(async () => {
      release();
      await pasted;
    });
    await settlePage();
    const pastedInto = { a: h.layersOf(PHOTO_A), b: h.layersOf(b) };
    // Once the paste has ended the switch goes through.
    await h.show(b);
    return pastedInto;
  }

  it('control: a paste into A adds one layer to A only', async () => {
    expect(await pasteIntoA(false)).toEqual({ a: 2, b: 1 });
  });

  it('a paste still running in A never lands on B', async () => {
    expect((await pasteIntoA(true)).b).toBe(1);
  });

  it('a paste still running in A is not lost by switching to B', async () => {
    expect((await pasteIntoA(true)).a).toBe(2);
  });

  it('Add Photo and closing A are refused while a paste of copied pixels runs in A', async () => {
    const h = mount();
    act(() =>
      h.editor.current.dispatch({
        type: 'SET_SELECTION_CLIPBOARD',
        payload: {
          bitmap: Object.assign(document.createElement('canvas'), { width: 2, height: 2 }),
          copiedAt: 1,
          name: 'Selection copy',
          pos: { x: 0, y: 0, width: 2, height: 2 },
          sourceSelectionId: 'selection-a',
          sourceTool: 'rectangular-selection',
        },
      })
    );
    const { calls, release } = holdBitmaps();
    let pasted!: Promise<unknown>;
    act(() => {
      pasted = h.editor.current.clipboard.pasteSelectionClipboard();
    });
    expect(calls).toHaveBeenCalledOnce();
    expect(await h.close(PHOTO_A)).toEqual({ ok: false, reason: 'busy' });
    vi.stubGlobal('createImageBitmap', async (source: ImageBitmapSource) => makeBitmap(source, () => undefined));
    h.pickB();
    expect(await screen.findByText('Finish the current edit before adding another photo.')).toBeTruthy();
    expect(h.sessions()).toHaveLength(1);
    await act(async () => {
      release();
      expect(await pasted).toBe(true);
    });
    expect(h.layersOf(PHOTO_A)).toBe(2);
    expect(h.live().history).toHaveLength(2);
    await settlePage();
    await h.addB();
  });

  it.each(['an image', 'nothing', 'an error'])(
    'a paste waiting for the system clipboard holds A until it answers with %s',
    async (answer) => {
      const h = mount();
      const b = await h.addB();
      await h.show(PHOTO_A);
      let reply!: () => void;
      vi.mocked(loadDocumentFile).mockImplementation(async () => ({
        fileName: NAME,
        image: Object.assign(document.createElement('img'), SIZE),
      }));
      const read = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          reply = resolve;
        });
        if (answer === 'an error') throw new Error('not allowed');
        const image = { types: ['image/png'], getType: async () => new Blob(['png'], { type: 'image/png' }) };
        return answer === 'an image' ? [image] : [];
      });
      vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { read } }));
      let pasted!: Promise<unknown>;
      act(() => {
        pasted = h.editor.current.clipboard.pasteSystemClipboardImage();
      });
      expect(read).toHaveBeenCalledOnce();
      expect(await h.switchTo(b)).toMatchObject({ ok: false });
      await act(async () => {
        reply();
        expect(await pasted).toBe(answer === 'an image');
      });
      await settlePage();
      expect([h.layersOf(PHOTO_A), h.layersOf(b)]).toEqual([answer === 'an image' ? 2 : 1, 1]);
      await h.show(b);
    }
  );

  it('an injected destructive replacement cannot clear a stale paste’s physical ownership early', async () => {
    const h = mount();
    const b = await h.addB();
    const { calls, release } = holdBitmaps();
    let pasted!: Promise<unknown>;
    act(() => {
      pasted = h.editor.current.layers.createLayerFromBitmap({
        bitmap: Object.assign(document.createElement('canvas'), { width: 2, height: 2 }),
        name: 'pasted into B',
        pos: { x: 0, y: 0, width: 2, height: 2 },
      });
    });
    try {
      expect(calls).toHaveBeenCalledOnce();
      // Deliberate raw Store supersession fault, NOT the File > Open admission route.
      act(() =>
        h.editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: { ...photoA(), documentId: 'opened' } })
      );
      expect(h.live().documentId).toBe('opened');
      expect(h.sessions().some((session) => session.data.documentId === b)).toBe(false);
      expect(await h.switchTo(PHOTO_A)).toEqual({ ok: false, reason: 'busy' });
      expect(h.live().documentId).toBe('opened');
    } finally {
      await act(async () => {
        release();
        expect(await pasted).toBe(false);
      });
    }
    await settlePage();
    await h.show(PHOTO_A);
    expect([h.layersOf(PHOTO_A), h.layersOf('opened')]).toEqual([1, 1]);
    await h.show('opened');
    expect(h.live().history).toHaveLength(1);
  });

  it.each(['mergeAllLayers', 'convertBedrockLayer'] as const)('%s holds A until it has finished', async (command) => {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    h.editor.current.store.canvasRef.current = document.createElement('canvas');
    const { calls, release } = holdBitmaps();
    let made!: Promise<unknown>;
    act(() => {
      made = h.editor.current.layers[command]();
    });
    expect(calls).toHaveBeenCalledOnce();
    expect(await h.switchTo(b)).toMatchObject({ ok: false });
    await act(async () => {
      release();
      expect(await made).not.toBeNull();
    });
    expect(h.live().documentId).toBe(PHOTO_A);
    expect(h.live().history).toHaveLength(2);
    await settlePage();
    await h.show(b);
  });
});

describe('the Layers panel', () => {
  const row = (index: number) => screen.getAllByTestId('layer-row')[index];
  const handle = (index: number) => row(index).querySelector('[data-testid="layer-row-content"]')!;
  const order = () => screen.getAllByTestId('layer-row').map((item) => item.getAttribute('data-layer-id'));
  const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: '', dropEffect: '' };

  async function withTwoLayersOnA() {
    const h = mount('panels');
    const b = await h.addB();
    await h.show(PHOTO_A);
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(3));
    await settlePage();
    return { h, b };
  }

  it('a layer dropped in a new place is moved before the photo can leave the screen', async () => {
    const { h, b } = await withTwoLayersOnA();
    const [top, middle, base] = order();
    fireEvent.dragStart(handle(0), { dataTransfer });
    const bottom = screen.getByTestId('layers-bottom-drop-target');
    fireEvent.dragOver(bottom, { dataTransfer });
    fireEvent.drop(bottom, { dataTransfer });
    expect(await h.switchTo(b)).toMatchObject({ ok: false });
    await waitFor(() => expect(order()).toEqual([middle, base, top]));
    await h.show(b);
    await h.show(PHOTO_A);
    expect(order()).toEqual([middle, base, top]);
  });

  it('a layer drag held while the other photo comes on screen ends there', async () => {
    const { h, b } = await withTwoLayersOnA();
    fireEvent.dragStart(handle(0), { dataTransfer });
    expect(liveDragCursorCount()).toBe(1);
    await h.show(b);
    expect(liveDragCursorCount()).toBe(0);
    await h.show(PHOTO_A);
    expect(liveDragCursorCount()).toBe(0);
  });
});

describe('a layer being renamed while the second photo is still decoding', () => {
  /** The layer an added photo opens with. */
  const NAME_IN_B = `${NAME} 1`;
  const HELD = 'Finish the current edit before adding another photo.';
  const surfaces = {
    panels: {
      begin: () => {
        fireEvent.doubleClick(screen.getByTestId('layer-name'));
        return screen.getByTestId('layer-name');
      },
      type: (field: HTMLElement, text: string) => {
        field.textContent = text;
      },
      read: () => screen.getByTestId('layer-name').textContent,
    },
    drawer: {
      begin: () => {
        fireEvent.click(screen.getByRole('button', { name: /^Rename/ }));
        return screen.getByRole('textbox');
      },
      type: (field: HTMLElement, text: string) => fireEvent.change(field, { target: { value: text } }),
      read: () => (screen.getByRole('textbox') as HTMLInputElement).value,
    },
  };

  async function renaming(surface: keyof typeof surfaces) {
    const h = mount(surface);
    const held = holdBitmaps();
    h.pickB();
    await waitFor(() => expect(held.calls).toHaveBeenCalled());
    const field = surfaces[surface].begin();
    surfaces[surface].type(field, 'Sky');
    return { h, field, release: held.release };
  }
  const nameOf = (h: ReturnType<typeof mount>) => Object.values(h.live().layers).map((layer) => layer.name);

  describe.each(['panels', 'drawer'] as const)('in the %s', (surface) => {
    it('keeps the draft, says why the photo was not added, and commits once', async () => {
      const { h, field, release } = await renaming(surface);
      const entries = h.live().history.length;
      await act(async () => release());
      expect(await screen.findByText(HELD)).toBeInTheDocument();
      expect(h.live().documentId).toBe(PHOTO_A);
      expect(surfaces[surface].read()).toBe('Sky');

      fireEvent.keyDown(field, { key: 'Enter' });
      fireEvent.blur(field);
      expect(nameOf(h)).toEqual(['Sky']);
      expect(h.live().history).toHaveLength(entries + 1);
      await settlePage();
      await h.addB();
      expect(nameOf(h)).toEqual([NAME_IN_B]);
      await h.show(PHOTO_A);
      expect(nameOf(h)).toEqual(['Sky']);
      expect(h.live().history).toHaveLength(entries + 1);
    });

    it.each(['Escape', 'an empty name'])('%s puts the old name back, records nothing and lets it in', async (how) => {
      const { h, field, release } = await renaming(surface);
      const entries = h.live().history.length;
      if (how === 'Escape') fireEvent.keyDown(field, { key: 'Escape' });
      else {
        surfaces[surface].type(field, ' ');
        fireEvent.blur(field);
      }
      expect(nameOf(h)).toEqual([NAME]);
      expect(h.live().history).toHaveLength(entries);
      await act(async () => release());
      await waitFor(() => expect(h.sessions()).toHaveLength(2));
      expect(h.live().documentId).not.toBe(PHOTO_A);
      expect(nameOf(h)).toEqual([NAME_IN_B]);
    });
  });
});

describe('the Zoom slider', () => {
  it('held while the other photo comes on screen neither moves it nor keeps its own lowest zoom', async () => {
    const h = mount('zoom');
    const b = await h.addB();
    const unheld = (screen.getByRole('slider') as HTMLInputElement).value;
    await h.show(PHOTO_A);
    act(() => h.editor.current.store.setViewState({ zoom: 0.001, minimumZoomOverride: 0.001 }));
    const slider = screen.getByRole('slider') as HTMLInputElement;
    fireEvent.pointerDown(slider, { pointerId: 1 });
    await h.show(b);
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe(unheld);
    const view = viewTransformOf(viewStateRef.current);
    fireEvent.change(slider, { target: { value: '900' } });
    expect(viewTransformOf(viewStateRef.current)).toEqual(view);
  });
});

describe('the name of a photo in the row of open photos', () => {
  it('follows the name it was saved under', async () => {
    const h = mount();
    await h.addB();
    // What `useApp` dispatches when a Save completes.
    act(() =>
      h.editor.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { fileName: 'renamed.png', hasUnsavedChanges: false },
      })
    );
    expect(h.live().fileName).toBe('renamed.png');
    expect(h.sessions().map((session) => session.label)).toEqual([NAME, 'renamed.png']);
  });
});

/** PEWORK-1457. B is charged by Add Photo to the real ledger. Its bitmap must be closed while it is still charged. */
describe('the memory charge of a photo that goes away', () => {
  const CHARGE = SIZE.width * SIZE.height * 4;
  const idOf = (h: ReturnType<typeof mount>, documentId: string) =>
    h.sessions().find((session) => session.data.documentId === documentId)!.id;
  const close = async (h: ReturnType<typeof mount>, documentId: string) => {
    await act(async () => {
      expect(await h.editor.current.owner.closePhoto(idOf(h, documentId), async () => 'discard')).toMatchObject({
        ok: true,
      });
    });
  };
  /** B open alone, charged, with nothing closed yet. */
  const onlyB = async () => {
    const h = mount();
    const b = await h.addB();
    await close(h, PHOTO_A);
    chargedAtClose.length = 0;
    expect(ledger.snapshot().liveBytes).toBe(CHARGE);
    return { h, b };
  };

  it('control: closing a hidden photo closes its bitmap first and returns the charge after', async () => {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    chargedAtClose.length = 0;
    await close(h, b);
    expect(chargedAtClose).toEqual([CHARGE]);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('closing the last photo closes its bitmap before the charge is returned', async () => {
    const { h, b } = await onlyB();
    await close(h, b);
    expect(chargedAtClose).toEqual([CHARGE]);
  });

  it('replacing the only photo closes its bitmap before the charge is returned', async () => {
    const { h } = await onlyB();
    act(() => h.editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() }));
    expect(chargedAtClose).toEqual([CHARGE]);
  });
});
