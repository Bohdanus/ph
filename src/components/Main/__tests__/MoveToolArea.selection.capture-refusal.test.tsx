/** PEWORK-2357: a selected-pixel Move whose pointer capture is refused starts nothing and gives back the claim it took (PEWORK-1672). */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos, Selection } from '../../../contexts/general-types.ts';
import { pageView } from '../../../contexts/open-physical-scope.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { getHistoryItemTitle, useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  resetDocumentGestures,
  type DocumentGestureReceiptSlot,
} from '../../../hooks/document-gesture.ts';
import {
  clearSelectionDragPreview,
  readSelectionDragPreview,
  publishSelectionDragPreview,
} from '../../../hooks/selection-drag-preview.ts';
import { useMoveSelectionNudge } from '../../../hooks/useMoveSelectionGesture.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import { MoveToolArea } from '../MoveToolArea.tsx';

// Real store, layer writer, history, selection writer and processor over canvases that keep their pixels.
const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../tools/moveSelection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/moveSelection.ts')>();
  return {
    ...actual,
    hasSelectedPixels: (...args: Parameters<typeof actual.hasSelectedPixels>) => {
      reads.count++;
      return actual.hasSelectedPixels(...args);
    },
    liftSelectionPixels: (...args: Parameters<typeof actual.liftSelectionPixels>) => {
      reads.count++;
      return actual.liftSelectionPixels(...args);
    },
  };
});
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
  reads.count = 0;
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

describe('selected-pixel Move capture refusal', () => {
  it('still commits a normal captured move and releases the claim', async () => {
    await mount();
    const entries = live().store.history.length;
    await dragBy(6, 2);
    expect(live().store.history).toHaveLength(entries + 1);
    expect(getHistoryItemTitle(live().store.history.at(-1)!)).toBe('move selection');
    expect([at(12, 12), at(18, 14)]).toEqual([CLEAR, RED]);
    expect(outline()).toMatchObject({ x: 18, y: 14 });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('releases the provisional claim and accepts a fresh move after initial capture fails', async () => {
    await mount();
    const old = layer();
    const state = live().store.getCurrentState();
    const history = state.history.length;
    const cursor = state.historyIndex;
    const dirty = state.hasUnsavedChanges;
    const selection = { ...outline() };
    const before = [at(12, 12), at(18, 14)];
    Object.assign(area(), {
      setPointerCapture: vi.fn(() => {
        throw new DOMException('Inactive', 'NotFoundError');
      }),
    });
    await pointer('pointerDown', 13, 13);
    expect(reads.count).toBe(0);
    expect(live().store.getCurrentState().history).toHaveLength(history);
    expect(live().store.getCurrentState().historyIndex).toBe(cursor);
    expect(live().store.getCurrentState().hasUnsavedChanges).toBe(dirty);
    expect(outline()).toEqual(selection);
    expect(layer()).toBe(old);
    expect([at(12, 12), at(18, 14)]).toEqual(before);
    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
    fireEvent.pointerLeave(area(), { pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(document.body, { pointerId: 1, button: 0 });
    await pointer('pointerUp', 19, 15, { pointerId: 2 });
    expect(live().store.getCurrentState().history).toHaveLength(history);
    Object.assign(area(), { setPointerCapture: vi.fn() });
    await dragBy(6, 2);
    expect(live().store.getCurrentState().history).toHaveLength(history + 1);
    expect(getHistoryItemTitle(live().store.history.at(-1)!)).toBe('move selection');
    expect([at(12, 12), at(18, 14)]).toEqual([CLEAR, RED]);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('consumes the refused press, and a later move without a press shows nothing', async () => {
    await mount();
    const old = layer();
    const before = [at(12, 12), at(18, 14)];
    const refuse = vi.fn(() => {
      throw new DOMException('Inactive', 'NotFoundError');
    });
    Object.assign(area(), { setPointerCapture: refuse });
    await pointer('pointerDown', 13, 13);
    // The press was this gesture's: nothing else (the whole-layer drag, a selection) asked for the pointer after it.
    expect(refuse).toHaveBeenCalledTimes(1);
    // No drag is left to follow the pointer: a move with nobody pressing draws nothing and publishes no ants.
    await pointer('pointerMove', 19, 15);
    expect(layer()).toBe(old);
    expect(previewed()).toBeUndefined();
    expect(readSelectionDragPreview()).toBeNull();
    expect([at(12, 12), at(18, 14)]).toEqual(before);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('does not discard a preexisting reposition preview on the refused press', async () => {
    await mount();
    const current = layer();
    const prior = { layer: current, baseLayer: current, toolArgs: { toolName: 'reposition' } as never };
    live().store.previewLayers.current[current.id] = prior;
    const selection = live().store.selections[0];
    const ants = { kind: 'follow' as const, selection };
    publishSelectionDragPreview(ants);
    Object.assign(area(), {
      setPointerCapture: vi.fn(() => {
        throw new DOMException('Inactive', 'NotFoundError');
      }),
    });
    await pointer('pointerDown', 13, 13);
    expect(live().store.previewLayers.current[current.id]).toBe(prior);
    expect(readSelectionDragPreview()).toBe(ants);
  });

  it('leaves a newer claim alone when the capture it was refused came after that claim was taken', async () => {
    await mount();
    const newer: DocumentGestureReceiptSlot = { current: null };
    Object.assign(area(), {
      setPointerCapture: vi.fn(() => {
        // Between this press's claim and its refusal, the claim ends and the same tool and pointer take another.
        releaseDocumentGesture('layer-transform', 1);
        claimDocumentGesture('layer-transform', 1, newer);
        throw new DOMException('Inactive', 'NotFoundError');
      }),
    });

    await pointer('pointerDown', 13, 13);

    expect(holdsDocumentGesture(newer.current)).toBe(true);
  });
});
