/**
 * PEWORK-584: what a user loses or sees mixed when editing two photos. The providers, the Add Photo route, the
 * workspace binding and the tool areas are real; the decoder and the memory admission are supplied here.
 *
 * Each `it.fails` states the wanted behaviour of a defect that exists on this source. When its fix lands the case
 * starts to pass, vitest reports that, and it becomes an ordinary `it`. Every one has an ordinary control beside it, so
 * it cannot fail because the harness is broken. Playwright `test.fail` is not used: the e2e report gate rejects it.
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
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { addColorSampler, resetColorSamplersForTest, useColorSamplers } from '../../tools/color-sampler-store.ts';
import {
  resetRulerMeasurementForTest,
  setRulerMeasurement,
  useRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import type { DocumentSlice } from '../document-slice.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';
import { DEFAULT_VIEW_STATE, viewStateRef, viewTransformOf } from '../view-state.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

/** Both photos have this size and file name, so nothing can tell them apart by either. */
const SIZE = { width: 4, height: 3 };
const NAME = 'photo.png';
const PHOTO_A = 'pe584-a';

function photoA(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...SIZE };
  const layer = createMockLayer({ id: 'base', name: NAME, order: 0, isBedrock: true, pos: frame });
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

type Tool = 'none' | 'color-sampler' | 'ruler' | 'gallery';

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    owner: useEditorWorkspace(),
    addPhoto: useSecondPhotoOpen(),
    samplers: useColorSamplers(),
    ruler: useRulerMeasurement(),
  };
}

function Gallery() {
  useFilterGallery();
  return null;
}

/** The tool area as `Main` mounts it: keyed by the document, and only while its tool is selected. */
function ToolArea({ tool }: { tool: Tool }) {
  const [{ documentId, documentRevision }] = useStore();
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const key = `${documentId}:${documentRevision}`;
  if (tool === 'color-sampler') return <ColorSamplerToolArea key={key} overlayCtxRef={overlayCtxRef} />;
  if (tool === 'ruler') return <RulerToolArea key={key} overlayCtxRef={overlayCtxRef} />;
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

  /** Adds photo B through File > Add Photo's own route, and returns its document id. */
  const addB = async () => {
    act(() => editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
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
  return { editor, live, sessions, addB, switchTo, show, select: (next: Tool) => view.rerender(tree(next)) };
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
    return {
      ok: true,
      ...SIZE,
      finalBytes: bytes,
      peakExtraBytes: 0,
      pending: reservation.pending,
      isCurrent: () => true,
    };
  });
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: NAME,
    image: document.createElement('img'),
  }));
  vi.stubGlobal(
    'createImageBitmap',
    async () => ({ ...SIZE, close: () => chargedAtClose.push(ledger.snapshot().liveBytes) }) as unknown as ImageBitmap
  );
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

  it.fails('DEFECT: A comes back at the zoom and pan it was left at', async () => {
    const h = mount();
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.addB();
    await h.show(PHOTO_A);
    expect(viewTransformOf(viewStateRef.current)).toMatchObject(ZOOMED);
  });

  it.fails('DEFECT: zooming A does not zoom B', async () => {
    const h = mount();
    const b = await h.addB();
    await h.show(PHOTO_A);
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.show(b);
    expect(viewTransformOf(viewStateRef.current)).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
  });
});

describe('copying from one photo into the other', () => {
  const clipboard = () => ({
    bitmap: document.createElement('canvas'),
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

  it.fails('DEFECT: pixels copied in A are still there after B is added', async () => {
    const h = mount();
    const copied = clipboard();
    act(() => h.editor.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: copied }));
    expect(h.live().selectionClipboard).toEqual(copied);
    await h.addB();
    expect(h.live().selectionClipboard).toEqual(copied);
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

  it.fails('DEFECT: the colour samplers of A are back when A is', async () => {
    const h = mount('color-sampler');
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    await h.addB();
    await h.show(PHOTO_A);
    expect(h.editor.current.samplers).toEqual([{ id: 1, point: { x: 1, y: 1 }, color: '#112233' }]);
  });

  it.fails('DEFECT: the ruler line of A is back when A is', async () => {
    const h = mount('ruler');
    act(() => setRulerMeasurement(LINE));
    expect(h.editor.current.ruler).toEqual(LINE);
    await h.addB();
    await h.show(PHOTO_A);
    expect(h.editor.current.ruler).toEqual(LINE);
  });
});

describe('switching while something is open or running', () => {
  it('control: with the Filter Gallery closed again the switch goes through', async () => {
    const h = mount('gallery');
    h.select('none');
    await h.addB();
    expect(await h.switchTo(PHOTO_A)).toMatchObject({ ok: true });
  });

  it.fails('DEFECT: an open Filter Gallery with no filter in it does not block switching', async () => {
    const h = mount();
    await h.addB();
    h.select('gallery');
    expect(await h.switchTo(PHOTO_A)).toMatchObject({ ok: true });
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
        bitmap: document.createElement('canvas'),
        name: 'pasted into A',
        pos: { x: 0, y: 0, width: 2, height: 2 },
      });
    });
    expect(calls).toHaveBeenCalledOnce();
    if (switchAway) await h.switchTo(b);
    await act(async () => {
      release();
      await pasted;
    });
    const layersOf = (documentId: string) => {
      const parked = h.sessions().find((session) => session.data.documentId === documentId)!.data as DocumentSlice;
      return Object.keys((h.live().documentId === documentId ? h.live() : parked).layers).length;
    };
    return { a: layersOf(PHOTO_A), b: layersOf(b) };
  }

  it('control: a paste into A adds one layer to A only', async () => {
    expect(await pasteIntoA(false)).toEqual({ a: 2, b: 1 });
  });

  it('a paste still running in A never lands on B', async () => {
    expect((await pasteIntoA(true)).b).toBe(1);
  });

  it.fails('DEFECT: a paste still running in A is not lost by switching to B', async () => {
    expect((await pasteIntoA(true)).a).toBe(2);
  });
});

describe('the name of a photo in the row of open photos', () => {
  it.fails('DEFECT: follows the name it was saved under', async () => {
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

  it.fails('DEFECT: closing the last photo closes its bitmap before the charge is returned', async () => {
    const { h, b } = await onlyB();
    await close(h, b);
    expect(chargedAtClose).toEqual([CHARGE]);
  });

  it.fails('DEFECT: replacing the only photo closes its bitmap before the charge is returned', async () => {
    const { h } = await onlyB();
    act(() => h.editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() }));
    expect(chargedAtClose).toEqual([CHARGE]);
  });
});
