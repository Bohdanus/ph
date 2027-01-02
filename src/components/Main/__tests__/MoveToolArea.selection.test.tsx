import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos, Selection } from '../../../contexts/general-types.ts';
import { pageView } from '../../../contexts/open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { legacyHistoryToDurable } from '../../../contexts/history-adapter.ts';
import { AssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { getHistoryItemTitle, useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { clearSelectionDragPreview, readSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { useMoveSelectionNudge } from '../../../hooks/useMoveSelectionGesture.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import { MoveToolArea } from '../MoveToolArea.tsx';

// Real store, layer writer, history, selection writer and processor over canvases that keep their pixels.
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ setToolArgs: vi.fn() }) }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const memory = vi.hoisted((): { ledger: unknown } => ({ ledger: null }));
vi.mock('../../../contexts/open-admission-gate.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWorkspaceLedger: () => memory.ledger,
}));

const DOC = { width: 40, height: 30 };
const RED = [255, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
    status: useCommandStatus(),
    nudge: useMoveSelectionNudge(),
  };
}
const probe: { current: ReturnType<typeof useHarness> | null } = { current: null };
const live = () => probe.current!;

function Harness() {
  const value = useHarness();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return <MoveToolArea className="area" />;
}

function container() {
  const element = document.createElement('div');
  element.getBoundingClientRect = () => new DOMRect(0, 0, DOC.width, DOC.height);
  for (const [key, value] of Object.entries({
    clientLeft: 0,
    clientTop: 0,
    clientWidth: DOC.width,
    clientHeight: DOC.height,
    offsetWidth: DOC.width,
    offsetHeight: DOC.height,
  }))
    Object.defineProperty(element, key, { configurable: true, value });
  return element;
}

/** A white Background, a red 20x10 layer at (10, 10) and a selection. */
async function mount(selected: Pos = { x: 12, y: 12, width: 4, height: 3 }, featherRadius = 0) {
  const view = render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => {
    live().store.containerRef.current = container();
    live().store.toolOverlayRef.current = document.createElement('canvas');
    live().store.rectOverlayRef.current = document.createElement('canvas');
  });
  act(() => {
    live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  act(() => {
    live().layers.createBlankLayer({
      color: '#ff0000',
      opacity: 1,
      pos: { x: 10, y: 10, width: 20, height: 10 },
    });
  });
  const committed = createCommittedRectangleSelection({
    id: 'sel',
    rect: { x1: selected.x, y1: selected.y, x2: selected.x + selected.width, y2: selected.y + selected.height },
    imageSize: DOC,
  })!;
  act(() => live().selection.commitSelection({ ...committed, metadata: { featherRadius } } as Selection, 'create'));
  // jsdom has no pointer capture, and the whole-layer drag refuses a press it cannot capture.
  Object.assign(area(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  // The store swaps each new canvas for an ImageBitmap in the background; start after that, once it has given the page back.
  await act(async () => {});
  await waitFor(() => expect(pageView().heavyHeld()).toBe(false));
  return view;
}

const layer = (): Layer => Object.values(live().store.layers).find(({ isBedrock }) => !isBedrock)!;
const previewed = () => live().store.previewLayers.current[layer().id]?.layer;
/** The pixel at a DOCUMENT point, or transparent outside the layer. */
const at = (x: number, y: number, target: Layer = layer()) => {
  const { pixels, width, height } = (target.tmpCanvas ?? target.bitmap) as unknown as PathPixelCanvas;
  const column = x - target.pos.x;
  const row = y - target.pos.y;
  if (column < 0 || row < 0 || column >= width || row >= height) return CLEAR;
  return [...pixels.subarray((row * width + column) * 4, (row * width + column) * 4 + 4)];
};
const outline = () => live().store.selections[0].pos;
const area = () => document.querySelector('.area') as HTMLElement;
const pointer = (
  type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel',
  x: number,
  y: number,
  extra = {}
) =>
  act(async () => {
    fireEvent[type](area(), { button: 0, buttons: 1, pointerId: 1, clientX: x, clientY: y, ...extra });
  });
async function dragBy(dx: number, dy: number, from = { x: 13, y: 13 }) {
  await pointer('pointerDown', from.x, from.y);
  await pointer('pointerMove', from.x + dx, from.y + dy);
  await pointer('pointerUp', from.x + dx, from.y + dy);
}

beforeEach(() => {
  stubPathPixelCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async ({ width, height, pixels }: PathPixelCanvas) => ({
      width,
      height,
      pixels: new Uint8ClampedArray(pixels),
      close: vi.fn(),
    }))
  );
  resetDocumentGestures();
  clearSelectionDragPreview();
  clearCommandStatus();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Move tool inside an active selection', () => {
  it('previews from the committed pixels, then commits pixels and outline as one entry that undoes and redoes', async () => {
    await mount();
    const entries = live().store.history.length;
    const original = layer();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    await pointer('pointerMove', 19, 15);

    // Two moves, one displacement: the first preview left nothing behind at +2.
    expect(at(18, 14, previewed())).toEqual(RED);
    expect(at(12, 12, previewed())).toEqual(CLEAR);
    expect(at(17, 16, previewed())).toEqual(RED);
    expect(readSelectionDragPreview()).toMatchObject({ kind: 'follow', selection: { pos: { x: 18, y: 14 } } });
    expect(live().store.history).toHaveLength(entries);
    expect(layer()).toBe(original);
    expect(isDocumentGestureOpen()).toBe(true);

    await pointer('pointerUp', 19, 15);
    expect(live().store.history).toHaveLength(entries + 1);
    expect(getHistoryItemTitle(live().store.history.at(-1)!)).toBe('move selection');
    expect(layer().pos).toEqual({ x: 10, y: 10, width: 20, height: 10 });
    expect([at(12, 12), at(15, 14), at(16, 14), at(18, 14)]).toEqual([CLEAR, CLEAR, RED, RED]);
    expect(outline()).toMatchObject({ x: 18, y: 14, width: 4, height: 3 });
    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);

    await act(async () => live().history.undo());
    expect([at(12, 12), at(18, 14)]).toEqual([RED, RED]);
    expect(outline()).toMatchObject({ x: 12, y: 12 });
    await act(async () => live().history.redo());
    expect([at(12, 12), at(18, 14)]).toEqual([CLEAR, RED]);
    expect(outline()).toMatchObject({ x: 18, y: 14 });
  });

  it.each([
    ['a move', true],
    ['the release', false],
  ])('drops a drag whose claim was taken from it at %s, and records nothing', async (_name, moves) => {
    await mount();
    const { history } = live().store;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    resetDocumentGestures();
    if (moves) await pointer('pointerMove', 19, 15);
    else await pointer('pointerUp', 19, 15);

    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toBeNull();
    await pointer('pointerUp', 19, 15);
    expect(live().store.history).toBe(history);
    expect(outline()).toMatchObject({ x: 12, y: 12 });
  });

  it('keeps pixels moved off the layer and off the document, and brings them back', async () => {
    await mount();
    await dragBy(-20, 0);
    expect(layer().pos).toEqual({ x: -8, y: 10, width: 38, height: 10 });
    expect([at(-8, 12), at(12, 12)]).toEqual([RED, CLEAR]);
    expect(outline()).toMatchObject({ x: -8, y: 12 });

    await act(async () => live().history.undo());
    expect(layer().pos).toEqual({ x: 10, y: 10, width: 20, height: 10 });
    await act(async () => live().history.redo());
    expect(layer().pos).toEqual({ x: -8, y: 10, width: 38, height: 10 });
    expect(at(-8, 12)).toEqual(RED);
  });

  it.each<[string, () => Promise<void>, { x: number; y: number }]>([
    ['selection move that grew the layer', () => dragBy(-20, 0), { x: -7, y: 13 }],
    [
      'resize',
      () =>
        act(async () => {
          await live().layers.updateLayerByTool({
            id: layer().id,
            toolArgs: { toolName: 'reposition', resize: { x: 10, y: 10, width: 30, height: 10 } },
          });
        }),
      { x: 13, y: 13 },
    ],
  ])('does not stretch the layer when an earlier %s is disabled', async (_name, first, press) => {
    await mount();
    await first();
    const { id } = live().store.history.at(-1)!;
    await dragBy(0, 8, press);
    expect(layer().pos.height).toBe(13);
    await act(async () => live().history.toggleDisabled(id));

    const raster = (layer().tmpCanvas ?? layer().bitmap)!;
    expect(raster.width).toBe(20);
    expect(layer().pos).toMatchObject({ width: raster.width, height: raster.height });
  });

  it('is left out of a document-wide flush mid-drag, such as Save, and still commits whole on release', async () => {
    await mount();
    const { history } = live().store;
    const { id } = layer();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 19, 15);
    let flushed: ReturnType<ReturnType<typeof useLayers>['commitDirtyTool']> = null;
    await act(async () => {
      flushed = live().layers.commitDirtyTool();
    });
    expect([at(12, 12, flushed![id]), at(12, 12)]).toEqual([RED, RED]);
    expect(live().store.history).toBe(history);
    expect(at(12, 12, previewed())).toEqual(CLEAR);

    await pointer('pointerUp', 19, 15);
    expect(live().store.history).toHaveLength(history.length + 1);
    for (const step of ['undo', 'redo'] as const) await act(async () => live().history[step]());
    expect(at(12, 12)).toEqual(CLEAR);
    expect(outline()).toMatchObject({ x: 18, y: 14 });
  });

  it('gives the durable timeline the same outline, appended live or converted from the legacy one', async () => {
    await mount();
    await dragBy(5, 1);
    const { durableDocument, durableStatus, history } = live().store;
    expect(durableStatus).toBe('current');
    const replayed = replayDurableDocument(durableDocument!);
    expect(replayed.selections.selections[0].pos).toEqual(outline());
    expect(
      replayDurableDocument(durableDocument!, durableDocument!.cursor - 1).selections.selections[0].pos
    ).toMatchObject({ x: 12, y: 12 });

    // The next selection entry without its own `before` takes the outline the move left.
    const next = { selections: [], activeSelectionId: null };
    const converted = legacyHistoryToDurable(
      [...history, { ...history.at(-2)!, id: 'later', args: { nextSelectionState: next } } as (typeof history)[number]],
      { registry: new AssetRegistry() }
    );
    expect(converted.document.history.at(-1)!.operation).toMatchObject({
      kind: 'set-selection',
      before: { selections: [{ pos: { x: 17, y: 13 } }] },
    });
  });

  it('moves the pixels a transformed layer shows, not its raw raster', async () => {
    await mount({ x: 30, y: 12, width: 4, height: 3 });
    await act(async () => {
      await live().layers.updateLayerByTool({
        id: layer().id,
        toolArgs: {
          toolName: 'transform',
          rotate: 0,
          mirrorH: false,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          trapezoid: 0,
          resizeX: 200,
          resizeY: 100,
        },
      });
    });
    await dragBy(0, -6, { x: 31, y: 13 });
    const moved = layer();
    expect(moved.operations).toHaveLength(0);
    expect([at(31, 13), at(31, 7), at(29, 13)]).toEqual([CLEAR, RED, RED]);
    expect(at(31, 5)).toEqual(CLEAR);
  });

  it('moves a feathered selection without adding or losing opacity', async () => {
    await mount({ x: 15, y: 13, width: 6, height: 4 }, 2);
    await dragBy(0, 12, { x: 17, y: 14 });
    let partial = 0;
    for (let x = 10; x < 30; x += 1) {
      for (let y = 10; y < 13; y += 1) {
        // The halo stays inside the layer here, and the moved copy starts below row 20.
        const total = at(x, y)[3] + at(x, y + 12)[3];
        expect(total, `${x},${y}`).toBe(255);
        if (at(x, y)[3] !== 255) partial += 1;
      }
    }
    expect(partial).toBeGreaterThan(0);
  });

  it.each([
    ['pointercancel', () => pointer('pointerCancel', 19, 15)],
    ['a lost capture', () => act(async () => void fireEvent.lostPointerCapture(area(), { pointerId: 1 }))],
  ])('%s restores the layer and records nothing', async (_name, abort) => {
    await mount();
    const entries = live().store.history.length;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 19, 15);
    expect(previewed()).toBeDefined();
    await abort();
    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
    await pointer('pointerUp', 19, 15);
    expect(live().store.history).toHaveLength(entries);
    expect(at(12, 12)).toEqual(RED);
  });

  it('unmounting mid-drag gives the document back', async () => {
    const view = await mount();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 19, 15);
    view.unmount();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('a press released where it started, or dragged back there, records nothing', async () => {
    await mount();
    const entries = live().store.history.length;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 19, 15);
    await pointer('pointerMove', 13, 13);
    expect(previewed()).toBeUndefined();
    await pointer('pointerUp', 13, 13);
    expect(live().store.history).toHaveLength(entries);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('ignores another pointer and another button while dragging', async () => {
    await mount();
    const entries = live().store.history.length;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    await pointer('pointerDown', 25, 18, { pointerId: 2 });
    await pointer('pointerUp', 25, 18, { pointerId: 2 });
    await pointer('pointerUp', 15, 13, { button: 2 });
    expect(live().store.history).toHaveLength(entries);
    await pointer('pointerUp', 16, 13);
    expect(live().store.history).toHaveLength(entries + 1);
    expect(outline()).toMatchObject({ x: 15, y: 12 });
    // The second finger's press did not arm a whole-layer drag that wakes up once this one is over.
    await pointer('pointerMove', 28, 19, { pointerId: 2 });
    await act(async () => void (await new Promise(requestAnimationFrame)));
    expect(previewed()).toBeUndefined();
  });

  it('drops the drag when the document changed under it', async () => {
    await mount();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    patchLayer({ opacity: 0.5 });
    const entries = live().store.history.length;
    await pointer('pointerUp', 19, 15);
    expect(live().store.history).toHaveLength(entries);
    expect(outline()).toMatchObject({ x: 12, y: 12 });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  const patchLayer = (patch: Partial<Layer>) =>
    act(() =>
      live().dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...live().store.layers, [layer().id]: { ...layer(), ...patch } } },
      })
    );
  it.each<[string, string, () => void]>([
    ['locked', 'locked', () => patchLayer({ locked: true })],
    ['hidden', 'hidden-layer', () => patchLayer({ visible: false })],
    [
      'text',
      'not-raster',
      () => patchLayer({ source: { kind: 'tool', args: { toolName: 'text' }, pos: layer().pos } as Layer['source'] }),
    ],
    [
      'Background',
      'background-layer',
      () =>
        act(() =>
          live().layers.setActiveLayer(Object.values(live().store.layers).find(({ isBedrock }) => isBedrock)!.id)
        ),
    ],
    ['missing', 'no-layer', () => act(() => live().layers.setActiveLayer(null))],
  ])('refuses a %s layer with a reason and moves nothing', async (_name, code, arrange) => {
    await mount();
    arrange();
    const { layers: before, history } = live().store;
    await dragBy(6, 2);
    expect(live().status?.refusal.code).toBe(code);
    expect(live().store.layers).toBe(before);
    expect(live().store.history).toBe(history);
    expect(outline()).toMatchObject({ x: 12, y: 12 });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('refuses to commit a move whose selection is gone, rather than recording pixels without their outline', async () => {
    await mount();
    await dragBy(2, 0);
    const recorded = live().store.history.at(-1)!.args as Parameters<
      ReturnType<typeof useLayers>['updateLayerByTool']
    >[0]['toolArgs'];
    act(() => live().selection.clearSelections());
    const { history, layers: before } = live().store;
    let committed: boolean | undefined;
    await act(async () => {
      committed = await live().layers.updateLayerByTool({ id: layer().id, toolArgs: recorded });
    });
    expect(committed).toBe(false);
    expect(live().store.history).toBe(history);
    expect(live().store.layers).toBe(before);
  });

  it('refuses a selection that holds no pixels of the layer', async () => {
    await mount({ x: 1, y: 1, width: 5, height: 5 });
    const entries = live().store.history.length;
    await dragBy(4, 4, { x: 3, y: 3 });
    expect(live().status?.refusal.code).toBe('empty-selection');
    expect(live().store.history).toHaveLength(entries);
  });

  const nudge = (x: number, y: number) => act(async () => live().nudge({ x, y }));

  it('nudges the selected pixels and outline by key, one entry per press', async () => {
    await mount();
    const entries = live().store.history.length;
    await nudge(1, 0);
    await nudge(0, 10);
    expect(live().store.history).toHaveLength(entries + 2);
    expect(getHistoryItemTitle(live().store.history.at(-1)!)).toBe('move selection');
    expect(outline()).toMatchObject({ x: 13, y: 22 });
    expect([at(12, 12), at(13, 12), at(13, 22), at(17, 12)]).toEqual([CLEAR, CLEAR, RED, RED]);
    expect(previewed()).toBeUndefined();

    await act(async () => live().history.undo());
    expect(outline()).toMatchObject({ x: 13, y: 12 });
    expect([at(12, 12), at(13, 12)]).toEqual([CLEAR, RED]);
  });

  it('ignores a repeat that arrives before the previous nudge has rendered, without a false refusal', async () => {
    await mount();
    const entries = live().store.history.length;
    const { nudge: stale } = live();
    await act(async () => {
      stale({ x: 1, y: 0 });
      stale({ x: 1, y: 0 });
    });
    expect(live().store.history).toHaveLength(entries + 1);
    expect(outline()).toMatchObject({ x: 13, y: 12 });
    expect(live().status).toBeNull();
  });

  it.each<[string, string, Pos | undefined, () => void]>([
    ['locked layer', 'locked', undefined, () => patchLayer({ locked: true })],
    ['missing layer', 'no-layer', undefined, () => act(() => live().layers.setActiveLayer(null))],
    ['selection without pixels', 'empty-selection', { x: 1, y: 1, width: 5, height: 5 }, () => {}],
    [
      'pending edit',
      'pending-preview',
      undefined,
      () =>
        act(() => {
          live().store.previewLayers.current[layer().id] = {
            layer: layer(),
            baseLayer: layer(),
            toolArgs: { toolName: 'levels' } as never,
          };
        }),
    ],
  ])('refuses a key nudge for a %s with the message a drag gives', async (_name, code, selected, arrange) => {
    await mount(selected);
    arrange();
    const { history, layers: before } = live().store;
    await nudge(1, 0);
    expect(live().status?.refusal.code).toBe(code);
    expect(live().store.history).toBe(history);
    expect(live().store.layers).toBe(before);
  });

  it('still moves the whole layer when the press is outside the selection', async () => {
    await mount();
    // Large enough that the press is clear of the resize edges.
    patchLayer({ pos: { x: 0, y: 0, ...DOC } });
    await pointer('pointerDown', 22, 16);
    await pointer('pointerMove', 25, 18);
    // The whole-layer drag repaints once per frame and commits what that frame drew.
    await act(async () => void (await new Promise(requestAnimationFrame)));
    await pointer('pointerUp', 25, 18);
    expect(live().store.history.at(-1)!.args).toMatchObject({ toolName: 'reposition', move: { x: 3, y: 2 } });
    expect(outline()).toMatchObject({ x: 12, y: 12 });
  });
});

describe('admission of the selected-pixel move', () => {
  /** Every surface made from here on. */
  function watchSurfaces() {
    const made: { width: number; height: number }[] = [];
    const Canvas = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Canvas {
        constructor(width: number, height: number) {
          super(width, height);
          made.push(this);
        }
      }
    );
    return made;
  }
  const nudge = (x: number, y: number) => act(async () => live().nudge({ x, y }));
  const waiting = () => expect(live().status?.refusal.message).toContain('Wait for the current operation');
  const untouched = (history: unknown) => {
    expect(live().store.history).toBe(history);
    expect(outline()).toMatchObject({ x: 12, y: 12 });
    expect(previewed()).toBeUndefined();
    expect([at(12, 12), at(18, 14)]).toEqual([RED, RED]);
  };
  afterEach(() => {
    memory.ledger = null;
  });

  it.each<[string, (act: () => Promise<void>) => Promise<void>]>([
    [
      'other heavy work has the page',
      async (command) => {
        const release = pageView().holdHeavy('other work')!;
        await command();
        release();
      },
    ],
    [
      'memory is not confirmed freed',
      async (command) => {
        let confirmed = false;
        pageView().retire({}, () => confirmed);
        await command();
        confirmed = true;
      },
    ],
  ])('reads nothing for a drag or a nudge while %s, and both work afterwards', async (_name, during) => {
    await mount();
    const { history } = live().store;
    for (const command of [() => dragBy(6, 2), () => nudge(1, 0)]) {
      const made = watchSurfaces();
      await during(command);
      expect(made).toEqual([]);
      waiting();
      untouched(history);
      expect(isDocumentGestureOpen()).toBe(false);
      act(() => clearCommandStatus());
    }
    await nudge(1, 0);
    expect(outline()).toMatchObject({ x: 13, y: 12 });
  });

  it('reads nothing while a release callback is running', async () => {
    await mount();
    const { history } = live().store;
    const made = watchSurfaces();
    await act(async () => {
      pageView().runRelease(() => live().nudge({ x: 1, y: 0 }));
    });
    expect(made).toEqual([]);
    waiting();
    untouched(history);
  });

  it('refuses when the memory for the look is not there, and leaves no charge either way', async () => {
    await mount();
    const { history } = live().store;
    const small = new WorkspaceMemoryLedger(64);
    memory.ledger = small;
    const made = watchSurfaces();
    await nudge(1, 0);
    expect(made).toEqual([]);
    expect(live().status?.refusal.message).toContain('not enough free memory');
    expect(small.snapshot()).toMatchObject({ availableBytes: 64, openReservations: 0 });
    untouched(history);
  });

  it('keeps pixels and outline on the last shown position when other work takes the page mid-drag', async () => {
    await mount();
    const { history } = live().store;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    const release = pageView().holdHeavy('other work')!;
    await pointer('pointerMove', 19, 15);

    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toMatchObject({ selection: { pos: { x: 12, y: 12 } } });
    await pointer('pointerUp', 19, 15);
    waiting();
    untouched(history);
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
    release();
  });

  it('shows the dragged position as soon as the page is free again, without the pointer having to move on', async () => {
    await mount();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    const release = pageView().holdHeavy('other work')!;
    await pointer('pointerMove', 19, 15);
    release();
    await pointer('pointerMove', 19, 15);

    expect(at(18, 14, previewed())).toEqual(RED);
    expect(readSelectionDragPreview()).toMatchObject({ selection: { pos: { x: 18, y: 14 } } });
    await pointer('pointerCancel', 19, 15);
  });

  it('never moves the ants without the pixels when a distance cannot be shown, and a nearer one still works', async () => {
    await mount();
    const { history } = live().store;
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    // Far past the largest layer a move may grow to: the preview is refused before any output is made.
    await pointer('pointerMove', 3_000_013, 13);

    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toMatchObject({ selection: { pos: { x: 12, y: 12 } } });
    await pointer('pointerMove', 17, 13);
    expect(readSelectionDragPreview()).toMatchObject({ selection: { pos: { x: 16, y: 12 } } });
    expect(at(16, 12, previewed())).toEqual(RED);
    await pointer('pointerMove', 3_000_013, 13);
    await pointer('pointerUp', 3_000_013, 13);
    expect(live().status?.refusal.code).toBe('commit-refused');
    untouched(history);
  });

  it('gives back every surface of the look, including one that finds nothing', async () => {
    await mount();
    (layer().bitmap as unknown as PathPixelCanvas).pixels.fill(0);
    const made = watchSurfaces();
    await nudge(1, 0);
    expect(live().status?.refusal.code).toBe('empty-selection');
    expect(made.length).toBeGreaterThan(0);
    expect(made.filter(({ width, height }) => width || height)).toEqual([]);
  });

  it('keeps a surface that could not be reset owed, and moves once it has been freed', async () => {
    await mount();
    const { history } = live().store;
    const Canvas = globalThis.OffscreenCanvas;
    let refuses = true;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Canvas {
        constructor(width: number, height: number) {
          super(width, height);
          if (!refuses) return;
          let held = width;
          Object.defineProperty(this, 'width', {
            get: () => held,
            set: (value: number) => {
              if (refuses) throw new Error('the reset is refused');
              held = value;
            },
          });
        }
      }
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await nudge(1, 0);
    waiting();
    untouched(history);
    expect(pageView().hasUnsettledMemory()).toBe(true);

    refuses = false;
    await nudge(1, 0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(outline()).toMatchObject({ x: 13, y: 12 });
  });
});
