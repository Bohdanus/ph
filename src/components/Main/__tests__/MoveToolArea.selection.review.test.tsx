/**
 * Move tool inside an active selection: gesture edges the existing `MoveToolArea.selection.test.tsx` does not pin.
 * It repeats that file's harness (real store, layer writer, history, selection writer and processor over canvases that
 * keep their pixels) and adds:
 *
 * - the lift of the pixels is cut once per drag, not once per pointer move, and a second drag with another selection on
 *   the same untouched layer cuts its own selection, not the first drag's (a cached cut must be keyed by BOTH the layer
 *   and the selection);
 * - a pointer position between two pixels rounds to the nearest pixel, it does not floor;
 * - a selection too large to lift is refused with the over-pixel-limit reason, and any other failure to read the pixels
 *   with the stage-failed reason, both leaving history alone;
 *
 * Kills (found by mutation): a drag preview that cuts the pixels again on every pointer move, a delta that floors
 * instead of rounding, and the missing mapping of the range error of the pixel check to the over-pixel-limit refusal.
 * The test of a second selection after a cancelled drag is a regression guard that no mutant tried differs on.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos, Selection } from '../../../contexts/general-types.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { clearSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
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
  // The store swaps each new canvas for an ImageBitmap in the background; start after that.
  await act(async () => {});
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
  PathPixelCanvas.constructed = [];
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

const lifts = vi.hoisted(() => ({ fail: null as Error | null }));
vi.mock('../../../tools/moveSelection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/moveSelection.ts')>();
  return {
    ...actual,
    liftSelectionPixels: (...args: Parameters<typeof actual.liftSelectionPixels>) => {
      if (lifts.fail) throw lifts.fail;
      return actual.liftSelectionPixels(...args);
    },
    hasSelectedPixels: (...args: Parameters<typeof actual.hasSelectedPixels>) => {
      if (lifts.fail) throw lifts.fail;
      return actual.hasSelectedPixels(...args);
    },
  };
});

const SECOND = { x: 22, y: 12, width: 4, height: 3 };
const commitSecond = () => {
  const committed = createCommittedRectangleSelection({
    id: 'second',
    rect: { x1: SECOND.x, y1: SECOND.y, x2: SECOND.x + SECOND.width, y2: SECOND.y + SECOND.height },
    imageSize: DOC,
  })!;
  act(() => live().selection.commitSelection({ ...committed, metadata: { featherRadius: 0 } } as Selection, 'create'));
};
/** Canvases the lift makes for a 4 x 3 selection: the cut region and the moved pixels. */
const liftCanvases = () =>
  PathPixelCanvas.constructed.filter(({ width, height }) => width === 4 && height === 3).length;

describe('Move tool inside an active selection: lift and pointer edges', () => {
  it('cuts the selected pixels once for the whole drag, however many moves it takes', async () => {
    await mount();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    const afterFirst = liftCanvases();
    expect(afterFirst).toBeGreaterThan(0);
    await pointer('pointerMove', 17, 14);
    await pointer('pointerMove', 19, 15);
    await pointer('pointerMove', 14, 12);
    expect(liftCanvases()).toBe(afterFirst);
    expect(at(15, 13, previewed())).toEqual(RED);
    await pointer('pointerUp', 14, 12);
    expect(at(13, 12)).toEqual(RED);
  });

  it('cuts its own selection when a later drag on the untouched layer starts after a cancelled one', async () => {
    await mount();
    const original = layer();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15, 13);
    await pointer('pointerCancel', 15, 13);
    expect(layer()).toBe(original);
    expect(previewed()).toBeUndefined();

    commitSecond();
    expect(layer()).toBe(original);
    await pointer('pointerDown', 23, 13);
    await pointer('pointerMove', 25, 13);
    // The second selection (x 22 to 25) moved by two, to 24 to 27; the first one's pixels were never lifted again.
    expect(at(22, 13, previewed())).toEqual(CLEAR);
    expect(at(23, 13, previewed())).toEqual(CLEAR);
    expect(at(27, 13, previewed())).toEqual(RED);
    expect(at(13, 13, previewed())).toEqual(RED);
    await pointer('pointerUp', 25, 13);
    expect(at(13, 13)).toEqual(RED);
    expect(at(22, 13)).toEqual(CLEAR);
    expect(at(27, 13)).toEqual(RED);
  });

  it('rounds a pointer position between two pixels to the nearest one, not down', async () => {
    await mount();
    await pointer('pointerDown', 13, 13);
    await pointer('pointerMove', 15.6, 13.6);
    await pointer('pointerUp', 15.6, 13.6);
    // 2.6 and 0.6 round to 3 and 1; a floor would give 2 and 0.
    expect(outline()).toMatchObject({ x: 15, y: 13 });
    expect(at(15, 13)).toEqual(RED);
    expect(at(13, 12)).toEqual(CLEAR);
    expect(at(15, 12)).toEqual(CLEAR);
  });

  it('refuses a selection too large to lift with the over-pixel-limit reason, and any other read failure with stage-failed', async () => {
    await mount();
    const entries = live().store.history.length;
    lifts.fail = new RangeError('The selected area is too large');
    await dragBy(4, 4);
    expect(live().status?.refusal.code).toBe('over-pixel-limit');
    expect(live().store.history).toHaveLength(entries);
    expect(previewed()).toBeUndefined();

    clearCommandStatus();
    lifts.fail = new Error('canvas lost');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await dragBy(4, 4);
    expect(live().status?.refusal.code).toBe('stage-failed');
    expect(live().store.history).toHaveLength(entries);
    lifts.fail = null;
  });
});
