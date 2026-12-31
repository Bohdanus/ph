/**
 * Cases the isolation fixes leave open: each one passes on this source and fails when the line named below is
 * changed. The providers, the Add Photo route, the workspace binding and the panels are real. This fixture supplies
 * the decoder and memory admission to exercise panel behavior across three photos, beyond the outgoing-photo census.
 *
 * - Measurements are put back or cleared by the workspace, not by whichever tool area happens to be mounted: with no
 *   tool area on screen a photo added beside a photo with samplers or a ruler line must still open without them, and
 *   closing the only photo must leave none behind.
 * - A photo that stayed away while the display density changed keeps the size its pixels were shown at.
 * - Photos that end up with the same document revision still get their own Layers panel and Zoom slider.
 * - A name being typed in a layer that has gone does not hold the photo; neither does a name typed in a drawer that
 *   has been closed.
 * - A layer dropped in a new place holds the photo for exactly the length of the animation (fake timers, no waiting),
 *   and a pinch held while another photo comes on screen moves nothing, through the real store.
 */
import { useLayoutEffect } from 'react';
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
import { MobileLayersDrawer } from '../../components/Mobile/MobileLayersDrawer.tsx';
import SidebarRight from '../../components/SidebarRight/SidebarRight.tsx';
import { Zoom } from '../../components/ToolbarsRight/View/View.tsx';
import { liveDragCursorCount } from '../../hooks/dragCursorLock.ts';
import { hasLayerWork } from '../../hooks/layer-work.ts';
import { pageView } from '../open-physical-scope.ts';
import { useCanvasTouchNavigation } from '../../hooks/useCanvasTouchNavigation.ts';
import { addColorSampler, resetColorSamplersForTest, useColorSamplers } from '../../tools/color-sampler-store.ts';
import {
  resetRulerMeasurementForTest,
  setRulerMeasurement,
  useRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { SecondPhotoGrant } from '../second-photo-open-admission.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';
import { DEFAULT_VIEW_STATE, viewStateRef, viewTransformOf } from '../view-state.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

const SIZE = { width: 4, height: 3 };
const NAME = 'photo.png';
const PHOTO_A = 'gaps-a';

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

type Surface = 'none' | 'panels' | 'drawer' | 'drawer-closed' | 'zoom' | 'touch';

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

/** What `Main` does with the canvas area: the navigation handlers of the real hook around a tool surface. */
function TouchHost() {
  const handlers = useCanvasTouchNavigation();
  return (
    <div {...handlers} data-testid="touch-surface" style={{ touchAction: 'none' }}>
      <div data-testid="tool-surface" />
    </div>
  );
}

function SurfaceArea({ surface }: { surface: Surface }) {
  if (surface === 'touch') return <TouchHost />;
  if (surface === 'panels') return <SidebarRight />;
  if (surface === 'drawer') return <MobileLayersDrawer isOpen onClose={() => undefined} />;
  if (surface === 'drawer-closed') return <MobileLayersDrawer isOpen={false} onClose={() => undefined} />;
  return surface === 'zoom' ? <Zoom /> : null;
}

function mount(surface: Surface = 'none') {
  const editor = { current: null as unknown as ReturnType<typeof useEditor> };
  const Probe = () => {
    const value = useEditor();
    useLayoutEffect(() => {
      editor.current = value;
    });
    return null;
  };
  const tree = (selected: Surface) => (
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <SecondPhotoProvider>
            <Probe />
            <SurfaceArea surface={selected} />
          </SecondPhotoProvider>
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  const view = render(tree(surface));
  act(() => editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() }));
  const live = () => editor.current.store.getCurrentState();
  const sessions = () => editor.current.owner.workspace.getSnapshot().sessions;

  /** Adds another photo through File > Add Photo's own route and returns its document id. */
  const addPhoto = async () => {
    const before = sessions().length;
    act(() => editor.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], NAME, { type: 'image/png' })] },
    });
    await waitFor(() => expect(sessions()).toHaveLength(before + 1));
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
  return {
    editor,
    live,
    sessions,
    addPhoto,
    switchTo,
    show,
    close,
    select: (next: Surface) => view.rerender(tree(next)),
  };
}

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

let ledger: WorkspaceMemoryLedger;

beforeEach(() => {
  viewStateRef.current = DEFAULT_VIEW_STATE;
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  ledger = new WorkspaceMemoryLedger(1024);
  admission.reserve.mockImplementation(async (): Promise<SecondPhotoGrant> => {
    const bytes = SIZE.width * SIZE.height * 4;
    const reservation = reserveForHolder(ledger, bytes);
    if (!reservation.ok) throw new Error('the test ledger is full');
    return {
      ok: true,
      ...SIZE,
      finalBytes: bytes,
      peakExtraBytes: 0,
      pending: reservation.pending,
      outgoing: {
        bytes: { photo: 0, workspace: 0 },
        commit: () => true,
        drain: () => ({ ok: true }),
        rollback: () => true,
      },
      isCurrent: () => true,
      qualifiesDecoded: (width, height) => width === SIZE.width && height === SIZE.height,
    };
  });
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: NAME,
    image: document.createElement('img'),
  }));
  vi.stubGlobal('createImageBitmap', async () => ({ ...SIZE, close: () => undefined }) as unknown as ImageBitmap);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(PHOTO_A);
  viewStateRef.current = DEFAULT_VIEW_STATE;
});

const LINE = { start: { x: 0, y: 0 }, end: { x: 3, y: 2 } };
const ZOOMED = { zoom: 3, panX: 40, panY: -25 };

describe('measurements while no tool area is on screen', () => {
  it('a photo added beside a photo with samplers opens without them, and A has them back', async () => {
    const h = mount();
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    expect(h.editor.current.samplers).toHaveLength(1);
    await h.addPhoto();
    expect(h.editor.current.samplers).toEqual([]);
    await h.show(PHOTO_A);
    expect(h.editor.current.samplers).toEqual([{ id: 1, point: { x: 1, y: 1 }, color: '#112233' }]);
  });

  it('a photo added beside a photo with a ruler line opens without it, and A has it back', async () => {
    const h = mount();
    act(() => setRulerMeasurement(LINE));
    expect(h.editor.current.ruler).toEqual(LINE);
    await h.addPhoto();
    expect(h.editor.current.ruler).toBeNull();
    await h.show(PHOTO_A);
    expect(h.editor.current.ruler).toEqual(LINE);
  });

  it('closing the only photo leaves no sampler and no ruler line behind', async () => {
    const h = mount();
    act(() => void addColorSampler({ x: 1, y: 1 }, '#112233'));
    act(() => setRulerMeasurement(LINE));
    act(() => h.editor.current.store.setViewState(ZOOMED));
    expect(await h.close(PHOTO_A)).toMatchObject({ ok: true });
    expect(h.sessions()).toHaveLength(0);
    expect(h.editor.current.samplers).toEqual([]);
    expect(h.editor.current.ruler).toBeNull();
    expect(viewTransformOf(viewStateRef.current)).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
  });
});

describe('the size A was shown at, when the display density changed while it was away', () => {
  it('is kept: the pixels per screen pixel of a zoomed photo do not change', async () => {
    const h = mount();
    const area = document.createElement('div');
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    for (const [key, value] of Object.entries({
      clientWidth: 400,
      clientHeight: 300,
      offsetWidth: 400,
      offsetHeight: 300,
    }))
      Object.defineProperty(area, key, { configurable: true, value });
    h.editor.current.store.containerRef.current = area;
    act(() => h.editor.current.store.setViewState(ZOOMED));
    await h.addPhoto();
    vi.stubGlobal('devicePixelRatio', 2);
    await h.show(PHOTO_A);
    expect(viewStateRef.current).toMatchObject({ ...ZOOMED, fitScaleCompensation: 0.5 });
  });
});

describe('photos with the same document revision', () => {
  /** B and C are both added from A, so both leave the store at the revision after A's. */
  async function threePhotos(surface: Surface) {
    const h = mount(surface);
    const b = await h.addPhoto();
    await h.show(PHOTO_A);
    const c = await h.addPhoto();
    const revisionOf = (id: string) => (h.live().documentId === id ? h.live().documentRevision : null);
    await h.show(b);
    const revisionB = revisionOf(b);
    await h.show(c);
    // The premise of this case: with different revisions the key would differ for another reason.
    expect(revisionOf(c)).toBe(revisionB);
    return { h, b, c };
  }

  it('a layer drag held on one of them ends when the other comes on screen', async () => {
    const { h, b, c } = await threePhotos('panels');
    await h.show(b);
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    await settlePage();
    const handle = screen.getAllByTestId('layer-row')[0].querySelector('[data-testid="layer-row-content"]')!;
    fireEvent.dragStart(handle, {
      dataTransfer: { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: '', dropEffect: '' },
    });
    expect(liveDragCursorCount()).toBe(1);
    await h.show(c);
    expect(liveDragCursorCount()).toBe(0);
  });

  it('a Zoom slider held on one of them does not keep its own lowest zoom on the other', async () => {
    const { h, b, c } = await threePhotos('zoom');
    const unheld = (screen.getByRole('slider') as HTMLInputElement).value;
    await h.show(b);
    act(() => h.editor.current.store.setViewState({ zoom: 0.001, minimumZoomOverride: 0.001 }));
    fireEvent.pointerDown(screen.getByRole('slider'), { pointerId: 1 });
    await h.show(c);
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe(unheld);
  });
});

describe('a name being typed', () => {
  async function renamingNewLayer() {
    const h = mount('panels');
    const b = await h.addPhoto();
    await h.show(PHOTO_A);
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    await settlePage();
    const rows = screen.getAllByTestId('layer-row');
    const typed = rows[0].querySelector('[data-testid="layer-name"]') as HTMLElement;
    fireEvent.doubleClick(typed);
    typed.textContent = 'Sky';
    return { h, b, layerId: rows[0].getAttribute('data-layer-id')! };
  }

  it('holds the photo while its layer is there, and stops holding it when the layer is gone', async () => {
    const { h, b, layerId } = await renamingNewLayer();
    expect(hasLayerWork(PHOTO_A)).toBe(true);
    expect(await h.switchTo(b)).toMatchObject({ ok: false });
    expect(h.live().documentId).toBe(PHOTO_A);
    const cursor = h.live().historyIndex;

    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(1));
    expect(h.live().layers[layerId]).toBeUndefined();
    expect(h.live().historyIndex).toBe(cursor + 1);
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    await settlePage();
    await h.show(b);
    await h.show(PHOTO_A);
    expect(h.live().layers[layerId]).toBeUndefined();
    expect(h.live().historyIndex).toBe(cursor + 1);
  });

  it('in the drawer holds the photo only while the drawer is open', async () => {
    const h = mount('drawer');
    const b = await h.addPhoto();
    await h.show(PHOTO_A);
    fireEvent.click(screen.getByRole('button', { name: /^Rename/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Sky' } });
    expect(hasLayerWork(PHOTO_A)).toBe(true);
    expect(await h.switchTo(b)).toMatchObject({ ok: false });

    h.select('drawer-closed');
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    expect(await h.switchTo(b)).toMatchObject({ ok: true });
  });

  it('in the drawer stops holding the photo when its layer is gone', async () => {
    const h = mount('panels');
    const b = await h.addPhoto();
    await h.show(PHOTO_A);
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(2));
    await settlePage();
    const layerId = h.live().activeLayerId!;
    const layerName = h.live().layers[layerId].name;
    h.select('drawer');
    fireEvent.click(screen.getByRole('button', { name: `Rename ${layerName}` }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Sky' } });
    expect(hasLayerWork(PHOTO_A)).toBe(true);
    expect(await h.switchTo(b)).toMatchObject({ ok: false });
    expect(h.live().documentId).toBe(PHOTO_A);
    const cursor = h.live().historyIndex;

    act(() => h.editor.current.layers.removeLayer(layerId));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(h.live().layers[layerId]).toBeUndefined();
    expect(h.live().historyIndex).toBe(cursor + 1);
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    await settlePage();
    await h.show(b);
    await h.show(PHOTO_A);
    expect(h.live().layers[layerId]).toBeUndefined();
    expect(h.live().historyIndex).toBe(cursor + 1);
  });
});

describe('a layer dropped in a new place', () => {
  it('the animation hold ends exactly at 200 ms; fresh Switch succeeds after physical presentation settlement', async () => {
    const h = mount('panels');
    const b = await h.addPhoto();
    await h.show(PHOTO_A);
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    fireEvent.click(screen.getByTestId('layers-new-layer-button'));
    await waitFor(() => expect(screen.getAllByTestId('layer-row')).toHaveLength(3));
    await settlePage();
    const order = () => screen.getAllByTestId('layer-row').map((row) => row.getAttribute('data-layer-id'));
    const [top, middle, base] = order();
    const cursor = h.live().historyIndex;
    expect(hasLayerWork(PHOTO_A)).toBe(false);
    const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: '', dropEffect: '' };
    const handle = screen.getAllByTestId('layer-row')[0].querySelector('[data-testid="layer-row-content"]')!;
    const bottom = screen.getByTestId('layers-bottom-drop-target');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.dragStart(handle, { dataTransfer });
      fireEvent.dragOver(bottom, { dataTransfer });
      fireEvent.drop(bottom, { dataTransfer });
      expect(hasLayerWork(PHOTO_A)).toBe(true);
      expect(await h.switchTo(b)).toMatchObject({ ok: false });

      act(() => void vi.advanceTimersByTime(199));
      expect(order()).toEqual([top, middle, base]);
      expect(hasLayerWork(PHOTO_A)).toBe(true);
      expect(h.live().historyIndex).toBe(cursor);
      expect(await h.switchTo(b)).toMatchObject({ ok: false });

      act(() => void vi.advanceTimersByTime(1));
      expect(order()).toEqual([middle, base, top]);
      expect(hasLayerWork(PHOTO_A)).toBe(false);
      expect(h.live().historyIndex).toBe(cursor + 1);
    } finally {
      vi.useRealTimers();
    }
    await settlePage();
    await h.show(b);
    await h.show(PHOTO_A);
    expect(order()).toEqual([middle, base, top]);
    expect(h.live().historyIndex).toBe(cursor + 1);
  });
});

describe('a pinch held while another photo comes on screen, through the real store', () => {
  const captures = new Map<number, Element>();
  const names = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();

  beforeEach(() => {
    for (const name of names) saved.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    captures.clear();
    Object.defineProperties(HTMLElement.prototype, {
      setPointerCapture: {
        configurable: true,
        value(this: HTMLElement, id: number) {
          captures.set(id, this);
        },
      },
      releasePointerCapture: {
        configurable: true,
        value(this: HTMLElement, id: number) {
          if (captures.get(id) === this) captures.delete(id);
        },
      },
      hasPointerCapture: {
        configurable: true,
        value(this: HTMLElement, id: number) {
          return captures.get(id) === this;
        },
      },
    });
  });

  afterEach(() => {
    for (const name of names) {
      const descriptor = saved.get(name);
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    }
  });

  const touch = (
    type: 'pointerDown' | 'pointerMove' | 'pointerUp',
    target: Element,
    pointerId: number,
    x: number,
    y: number
  ) => fireEvent[type](target, { button: 0, pointerId, pointerType: 'touch', clientX: x, clientY: y });

  it('moves neither photo afterwards, and the photo it left comes back as the pinch left it', async () => {
    const h = mount('touch');
    const surface = screen.getByTestId('touch-surface');
    const tool = screen.getByTestId('tool-surface');
    surface.getBoundingClientRect = () => new DOMRect(10, 20, 800, 600);
    h.editor.current.store.containerRef.current = surface as HTMLDivElement;
    const b = await h.addPhoto();
    await h.show(PHOTO_A);

    touch('pointerDown', tool, 1, 100, 100);
    touch('pointerDown', tool, 2, 200, 100);
    touch('pointerMove', surface, 2, 260, 100);
    const pinched = viewTransformOf(viewStateRef.current);
    expect(pinched.zoom).not.toBe(viewTransformOf(DEFAULT_VIEW_STATE).zoom);

    await h.show(b);
    const opened = viewTransformOf(viewStateRef.current);
    expect(opened).toEqual(viewTransformOf(DEFAULT_VIEW_STATE));
    touch('pointerMove', surface, 1, 60, 140);
    touch('pointerMove', surface, 2, 320, 160);
    touch('pointerUp', surface, 2, 320, 160);
    touch('pointerUp', surface, 1, 60, 140);
    expect(viewTransformOf(viewStateRef.current)).toEqual(opened);

    await h.show(PHOTO_A);
    expect(viewTransformOf(viewStateRef.current)).toEqual(pinched);
  });
});
