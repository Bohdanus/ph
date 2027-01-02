/**
 * PEWORK-2311: the selection Move hooks take the layer that was active when their handler was rendered and do not
 * compare it with the layer the Store has accepted as active. Focus alone changes no history, layer or selection
 * reference, so their staleness checks cannot see it. An old press goes on to move the former layer; an old nudge reads
 * its pixels and is then refused by the layer writer.
 *
 * The witness is CONTROLLED: the focus change and the old handler run inside one `act`, so React cannot render between
 * them. Whether a native input can arrive in that window is not established here.
 *
 * `it.fails` holds the correct behaviour that fails today; turn it into `it` with the repair.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../__tests__/fixtures/pathPixelCanvas.ts';
import { MoveToolArea } from '../../components/Main/MoveToolArea.tsx';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import type { Selection } from '../../contexts/general-types.ts';
import type { Layer, LayerId } from '../../contexts/layer-types.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { LOCK_LAYER_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../document-gesture.ts';
import { clearSelectionDragPreview, readSelectionDragPreview } from '../selection-drag-preview.ts';
import { useMoveSelectionNudge } from '../useMoveSelectionGesture.ts';

// Real store, layer writer, history, selection writer, gesture hooks and processor over canvases that keep their pixels.
vi.mock('../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ setToolArgs: vi.fn() }) }));
vi.mock('../useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

/** How often the selected pixels were read, to look for them or to lift them. */
const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../tools/moveSelection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/moveSelection.ts')>();
  return {
    ...actual,
    hasSelectedPixels: (...args: Parameters<typeof actual.hasSelectedPixels>) => {
      reads.count += 1;
      return actual.hasSelectedPixels(...args);
    },
    liftSelectionPixels: (...args: Parameters<typeof actual.liftSelectionPixels>) => {
      reads.count += 1;
      return actual.liftSelectionPixels(...args);
    },
  };
});

const DOC = { width: 40, height: 30 };
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];
/** Inside both layers, so a Move of either has pixels to take. */
const SELECTED = { x: 12, y: 12, width: 4, height: 3 };
const DELTA = { x: 6, y: 2 };
const B_FRAME = { x: 8, y: 9, width: 12, height: 13 };

function useHarness() {
  const [store] = useStore();
  return {
    store,
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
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

const area = () => document.querySelector('.area') as HTMLElement;
const capture = vi.fn();

/** The store swaps each new canvas for an ImageBitmap in the background; go on once it has given the page back. */
async function idle() {
  await act(async () => {});
  await waitFor(() => expect(pageView().heavyHeld()).toBe(false));
}

/** A white Background, a red layer A, a blue layer B over another rectangle, a selection, and A active and rendered. */
async function mount(selected = true, frameOfB = B_FRAME) {
  render(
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
    live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos: { x: 10, y: 10, width: 20, height: 10 } });
  });
  const a = live().store.activeLayerId!;
  act(() => {
    live().layers.createBlankLayer({ color: '#0000ff', opacity: 1, pos: { ...frameOfB } });
  });
  const b = live().store.activeLayerId!;
  if (selected) {
    const committed = createCommittedRectangleSelection({
      id: 'sel',
      rect: { x1: SELECTED.x, y1: SELECTED.y, x2: SELECTED.x + SELECTED.width, y2: SELECTED.y + SELECTED.height },
      imageSize: DOC,
    })!;
    act(() =>
      live().selection.commitSelection({ ...committed, metadata: { featherRadius: 0 } } as Selection, 'create')
    );
  }
  await idle();
  act(() => void live().layers.setActiveLayer(a));
  await idle();
  // jsdom has no pointer capture.
  Object.assign(area(), { setPointerCapture: capture, releasePointerCapture: vi.fn() });
  expect(live().store.activeLayerId).toBe(a);
  expect(b).not.toBe(a);
  return { a, b };
}

const layer = (id: LayerId): Layer => live().store.getCurrentState().layers[id];
/** The pixel of a layer at a DOCUMENT point, or transparent outside the layer. */
const at = (id: LayerId, x: number, y: number) => {
  const target = layer(id);
  const { pixels, width, height } = (target.tmpCanvas ?? target.bitmap) as unknown as PathPixelCanvas;
  const column = x - target.pos.x;
  const row = y - target.pos.y;
  if (column < 0 || row < 0 || column >= width || row >= height) return CLEAR;
  return [...pixels.subarray((row * width + column) * 4, (row * width + column) * 4 + 4)];
};
/** A selected pixel, and where `DELTA` takes the last selected column: outside B's frame, inside A's. */
const pixels = (id: LayerId) => ({ source: at(id, 12, 12), destination: at(id, 21, 14) });

/** Everything a refused Move must leave alone. */
function observe({ a, b }: { a: LayerId; b: LayerId }) {
  const state = live().store.getCurrentState();
  return {
    entries: state.history.length,
    cursor: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    selections: state.selections,
    a: pixels(a),
    b: pixels(b),
    preview: [state.activeLayerId, a, b].some((id) => id && live().store.previewLayers.current[id]?.toolArgs),
    outlineFollows: readSelectionDragPreview() !== null,
    claimed: isDocumentGestureOpen(),
    captures: capture.mock.calls.length,
    reads: reads.count,
  };
}

const pointerEvent = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number) =>
  fireEvent[type](area(), { button: 0, buttons: 1, pointerId: 1, clientX: x, clientY: y });
const pointer = (...args: Parameters<typeof pointerEvent>) =>
  act(async () => {
    pointerEvent(...args);
  });
const PRESS = { x: 13, y: 13 };
async function moveAndRelease() {
  await pointer('pointerMove', PRESS.x + DELTA.x, PRESS.y + DELTA.y);
  await pointer('pointerUp', PRESS.x + DELTA.x, PRESS.y + DELTA.y);
}

/**
 * Change the accepted state and run `old` with the handlers rendered before the change: both inside one `act`, so
 * nothing renders in between.
 */
async function beforeTheRender(change: () => void, old: (nudge: (delta: typeof DELTA) => void) => void) {
  const { nudge, store } = live();
  await act(async () => {
    change();
    expect(live().store).toBe(store);
    old(nudge);
  });
  await idle();
}
const focus = (id: LayerId) => () => expect(live().layers.setActiveLayer(id)).toBe(true);

beforeEach(() => {
  stubPathPixelCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async ({ width, height, pixels: source }: PathPixelCanvas) => ({
      width,
      height,
      pixels: new Uint8ClampedArray(source),
      close: vi.fn(),
    }))
  );
  resetDocumentGestures();
  clearSelectionDragPreview();
  clearCommandStatus();
  capture.mockReset();
  reads.count = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('selection Move when focus changed after its handlers were rendered', () => {
  it('has the window: B is accepted while the handlers still hold A, and history, layers and selection are the same', async () => {
    const ids = await mount();
    const before = live().store.getCurrentState();

    await beforeTheRender(focus(ids.b), () => {
      const accepted = live().store.getCurrentState();
      expect(live().store.activeLayerId).toBe(ids.a);
      expect(accepted.activeLayerId).toBe(ids.b);
      expect(accepted.history).toBe(before.history);
      expect(accepted.historyIndex).toBe(before.historyIndex);
      expect(accepted.layers[ids.a]).toBe(before.layers[ids.a]);
      expect(accepted.layers[ids.b]).toBe(before.layers[ids.b]);
      expect(accepted.selections).toBe(before.selections);
    });

    expect([at(ids.a, 12, 12), at(ids.b, 12, 12), at(ids.b, 21, 14)]).toEqual([RED, BLUE, CLEAR]);
  });

  // The layer writer refuses a commit whose render no longer has the accepted active layer, so the nudge records
  // nothing. The nudge hook itself does not look, and reads A's pixels first.
  it('already records nothing for an old nudge: the writer refuses the commit for A', async () => {
    const ids = await mount();
    const { reads: _before, ...untouched } = observe(ids);

    await beforeTheRender(focus(ids.b), (nudge) => nudge(DELTA));

    const { reads: _after, ...after } = observe(ids);
    expect(after).toEqual(untouched);
  });

  it.fails("wrongly reads A's pixels on an old nudge after B is accepted as active", async () => {
    const ids = await mount();
    const untouched = observe(ids);

    await beforeTheRender(focus(ids.b), (nudge) => nudge(DELTA));

    expect(observe(ids)).toEqual(untouched);
  });

  it.fails(
    'wrongly claims the gesture and captures the pointer for A on an old press after B is accepted',
    async () => {
      const ids = await mount();
      const untouched = observe(ids);

      await beforeTheRender(focus(ids.b), () => pointerEvent('pointerDown', PRESS.x, PRESS.y));

      expect(observe(ids)).toEqual(untouched);
    }
  );

  it.fails('wrongly moves A when an old press that followed B being accepted is dragged and released', async () => {
    const ids = await mount();
    const untouched = observe(ids);

    await beforeTheRender(focus(ids.b), () => pointerEvent('pointerDown', PRESS.x, PRESS.y));
    await moveAndRelease();

    const { entries, a, b, selections } = observe(ids);
    expect({ entries, a, b, selections }).toEqual({
      entries: untouched.entries,
      a: untouched.a,
      b: untouched.b,
      selections: untouched.selections,
    });
  });

  it('moves only B for a fresh press once B is rendered, as one entry that undoes and redoes', async () => {
    const ids = await mount();
    act(() => focus(ids.b)());
    await idle();
    const entries = live().store.history.length;

    await pointer('pointerDown', PRESS.x, PRESS.y);
    await moveAndRelease();
    await idle();

    const moved = { source: CLEAR, destination: BLUE };
    expect(live().store.history).toHaveLength(entries + 1);
    expect(pixels(ids.b)).toEqual(moved);
    expect(pixels(ids.a)).toEqual({ source: RED, destination: RED });
    expect(live().store.selections[0].pos).toMatchObject({ x: 18, y: 14 });
    expect(isDocumentGestureOpen()).toBe(false);

    await act(async () => live().history.undo());
    await idle();
    expect(pixels(ids.b)).toEqual({ source: BLUE, destination: CLEAR });
    expect(live().store.selections[0].pos).toMatchObject({ x: 12, y: 12 });
    await act(async () => live().history.redo());
    await idle();
    expect(pixels(ids.b)).toEqual(moved);
    expect(pixels(ids.a)).toEqual({ source: RED, destination: RED });
  });

  it('moves only B for a fresh nudge once B is rendered, as one entry that undoes and redoes', async () => {
    const ids = await mount();
    act(() => focus(ids.b)());
    await idle();
    const entries = live().store.history.length;

    await act(async () => live().nudge(DELTA));
    await idle();

    const moved = { source: CLEAR, destination: BLUE };
    expect(live().store.history).toHaveLength(entries + 1);
    expect(pixels(ids.b)).toEqual(moved);
    expect(pixels(ids.a)).toEqual({ source: RED, destination: RED });

    await act(async () => live().history.undo());
    await idle();
    expect(pixels(ids.b)).toEqual({ source: BLUE, destination: CLEAR });
    await act(async () => live().history.redo());
    await idle();
    expect(pixels(ids.b)).toEqual(moved);
  });

  it('keeps a drag accepted on A pinned to A when focus changes to B before the release', async () => {
    const ids = await mount();
    const entries = live().store.history.length;

    await pointer('pointerDown', PRESS.x, PRESS.y);
    expect(isDocumentGestureOpen()).toBe(true);
    act(() => focus(ids.b)());
    await moveAndRelease();
    await idle();

    expect(live().store.history).toHaveLength(entries + 1);
    expect(pixels(ids.a)).toEqual({ source: CLEAR, destination: RED });
    expect(pixels(ids.b)).toEqual({ source: BLUE, destination: CLEAR });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('moves neither layer when a fresh press cannot capture the pointer, and gives the claim back (PEWORK-2357)', async () => {
    const ids = await mount();
    act(() => focus(ids.b)());
    await idle();
    const before = { a: pixels(ids.a), b: pixels(ids.b) };
    capture.mockImplementation(() => {
      throw new DOMException('no such pointer', 'NotFoundError');
    });

    await pointer('pointerDown', PRESS.x, PRESS.y);
    await moveAndRelease();
    await idle();

    // A press that cannot hold the pointer would never hear its release: it does not start, so no layer moves.
    expect(capture).toHaveBeenCalledTimes(1);
    expect({ a: pixels(ids.a), b: pixels(ids.b) }).toEqual(before);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['removed', (a: LayerId) => live().layers.removeLayer(a)],
    ['locked', (a: LayerId) => live().layers.updateLayer(a, { locked: true }, LOCK_LAYER_ACTION)],
  ])('already leaves everything alone for an old nudge and press when A was %s', async (_name, change) => {
    const ids = await mount();
    let entries = 0;
    let kept: Layer | undefined;

    await beforeTheRender(
      () => {
        focus(ids.b)();
        change(ids.a);
        entries = live().store.getCurrentState().history.length;
        kept = layer(ids.a);
      },
      (nudge) => {
        nudge(DELTA);
        pointerEvent('pointerDown', PRESS.x, PRESS.y);
      }
    );
    await moveAndRelease();

    expect(live().store.history).toHaveLength(entries);
    expect(layer(ids.a)).toBe(kept);
    expect(pixels(ids.b)).toEqual({ source: BLUE, destination: CLEAR });
    expect(live().store.selections[0].pos).toMatchObject({ x: 12, y: 12 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(reads.count).toBe(0);
  });

  it('moves the whole of B, and nothing else, for a fresh drag without a selection', async () => {
    // Large enough that a press in its middle is clear of every resize band.
    const frame = { x: 4, y: 4, width: 20, height: 22 };
    const ids = await mount(false, frame);
    act(() => focus(ids.b)());
    await idle();
    const entries = live().store.history.length;
    const a = layer(ids.a);

    await pointer('pointerDown', 14, 15);
    await pointer('pointerMove', 14 + DELTA.x, 15 + DELTA.y);
    await pointer('pointerUp', 14 + DELTA.x, 15 + DELTA.y);
    await idle();

    expect(live().store.history).toHaveLength(entries + 1);
    expect(layer(ids.b).pos).toMatchObject({ ...frame, x: frame.x + DELTA.x, y: frame.y + DELTA.y });
    expect(layer(ids.a)).toBe(a);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(reads.count).toBe(0);
  });
});
