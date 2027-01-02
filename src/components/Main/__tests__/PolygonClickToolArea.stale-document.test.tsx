import { act, fireEvent, render } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  readDocumentGesture,
  resetDocumentGestures,
  type DocumentGestureReceiptSlot,
} from '../../../hooks/document-gesture.ts';
const selectedTool = vi.hoisted(() => ({ name: 'polygonal-lasso' }));
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import {
  clearSelectionDragPreview,
  publishSelectionDragPreview,
  readSelectionDragPreview,
} from '../../../hooks/selection-drag-preview.ts';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';

const switching = vi.hoisted(() => ({
  workspace: null as null | {
    workspace: { getSnapshot: () => { activationEpoch: number }; subscribe: (listener: () => void) => () => void };
  },
}));
vi.mock('../../../contexts/WorkspaceContext.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/WorkspaceContext.tsx')>()),
  useOptionalWorkspace: () => switching.workspace,
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: { clientX: number; clientY: number }) => ({ x: event.clientX, y: event.clientY }),
  }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: { toolName: selectedTool.name } }),
}));

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};
let contextOverride: CanvasRenderingContext2D | null = null;
let unmountEditor: () => void;
function Harness() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useEffect(() => {
    editor = { store, dispatch, layers };
  });
  const overlay = useRef<CanvasRenderingContext2D | null>(contextOverride);
  return <PolygonClickToolArea key={`${store.documentId}:${store.documentRevision}`} overlayCtxRef={overlay} />;
}
const live = () => editor.store.getCurrentState();
function overlayContext() {
  return {
    canvas: { width: 800, height: 600 },
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    setLineDash: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
}

function mount() {
  const view = render(
    <StoreProvider>
      <KeyboardEventsProvider>
        <Harness />
      </KeyboardEventsProvider>
    </StoreProvider>
  );
  unmountEditor = view.unmount;
  act(() => {
    editor.store.canvasRef.current = document.createElement('canvas');
    editor.store.toolOverlayRef.current = document.createElement('canvas');
    editor.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 800, height: 600 } },
      true
    );
  });
  const area = view.container.firstElementChild as HTMLElement;
  area.setPointerCapture = vi.fn();
  area.releasePointerCapture = vi.fn();
  return area;
}
function open() {
  const area = mount();
  for (const [x, y] of [
    [10, 10],
    [100, 10],
    [100, 100],
  ])
    fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
  expect(live().selectionDraft.status).toBe('draft');
  return area;
}
function replace() {
  const state = live();
  const frame = { x: 0, y: 0, width: 800, height: 600 };
  editor.dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId: 'replacement-b',
      history: [
        {
          id: 'open-b',
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: state.activeLayerId!,
          documentSource: { layers: state.layers, size: state.totalSize, frame },
        },
      ],
      historyIndex: 0,
      updates: {
        layers: state.layers,
        activeLayerId: state.activeLayerId,
        hasImage: true,
        totalSize: state.totalSize,
        documentFrame: frame,
        selections: [],
        activeSelectionId: null,
        hasUnsavedChanges: false,
      },
    },
  });
  expect(live().documentId).toBe('replacement-b');
}

afterEach(() => {
  selectedTool.name = 'polygonal-lasso';
  contextOverride = null;
  resetDocumentGestures();
  clearSelectionDragPreview();
});

describe('polygon callbacks from a replaced photo', () => {
  it.each(['Enter', 'contextmenu', 'fourth anchor'])('cannot commit old geometry through %s', (route) => {
    const area = open();
    act(() => {
      replace();
      const before = live();
      expect(area.isConnected).toBe(true);
      if (route === 'Enter') fireEvent.keyDown(document, { key: 'Enter' });
      if (route === 'contextmenu') fireEvent.contextMenu(area);
      if (route === 'fourth anchor') {
        fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 100 }));
        fireEvent.keyDown(document, { key: 'Enter' });
      }
      expect(live().selections).toEqual(before.selections);
      expect(live().history).toEqual(before.history);
      expect(live().historyIndex).toBe(before.historyIndex);
      expect(live().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    });
    expect(area.isConnected).toBe(false);
  });
  it.each(['Escape', 'Backspace', 'Delete'])('cannot cancel the new photo draft using %s', (key) => {
    open();
    act(() => {
      replace();
      editor.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'polygonal-lasso' } });
      const draft = live().selectionDraft;
      expect(draft.status).toBe('draft');
      for (let i = 0; i < 3; i++) fireEvent.keyDown(document, { key });
      expect(live().selectionDraft).toBe(draft);
    });
  });
  it.each(['Enter', 'Escape', 'Backspace', 'Delete'])('leaves a newer same-photo draft alone on %s', (key) => {
    open();
    act(() => {
      editor.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'polygonal-lasso' } });
      const newer = live().selectionDraft;
      const before = live();
      for (let i = 0; i < 3; i++) fireEvent.keyDown(document, { key });
      expect(live().selectionDraft).toBe(newer);
      expect(live().history).toBe(before.history);
      expect(live().selections).toBe(before.selections);
    });
  });

  it('accepts a fresh selection on the replacement photo after refusing the obsolete one', () => {
    const old = open();
    act(() => {
      replace();
      fireEvent.keyDown(document, { key: 'Enter' });
    });
    expect(old.isConnected).toBe(false);
    const area = document.querySelector('.cursor-crosshair') as HTMLElement;
    for (const [x, y] of [
      [20, 20],
      [120, 20],
      [120, 120],
    ])
      fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(live().selections).toHaveLength(1);
    expect(live().selections[0]).toMatchObject({ geometry: 'polygon', sourceTool: 'polygonal-lasso' });
    expect(live().history).toHaveLength(2);
    expect(live().hasUnsavedChanges).toBe(true);
  });
  it('can finish its path after the store draft becomes idle on the same photo', () => {
    open();
    act(() => editor.dispatch({ type: 'CANCEL_SELECTION_DRAFT' }));
    expect(live().selectionDraft.status).toBe('idle');
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(live().selections).toHaveLength(1);
    expect(live().selections[0]?.sourceTool).toBe('polygonal-lasso');
  });
  it('releases the old claim when no successor exists', () => {
    selectedTool.name = 'freehand-lasso';
    const area = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 10, clientY: 10 });
    expect(readDocumentGesture()).toEqual({ kind: 'freehand-lasso', pointerId: 7 });
    act(() => {
      replace();
    });
    expect(readDocumentGesture()).toBeNull();
  });
  it.each(['polygon-selection', 'freehand-lasso'] as const)(
    'does not release a successor %s null-pointer claim the old polygon never owned',
    (kind) => {
      const area = open();
      expect(readDocumentGesture()).toBeNull();
      act(() => {
        replace();
        expect(area.isConnected).toBe(true);
        expect(claimDocumentGesture(kind, null)).toBe(true);
      });
      expect(area.isConnected).toBe(false);
      expect(readDocumentGesture()).toEqual({ kind, pointerId: null });
    }
  );
  it.each(['polygon-selection', 'freehand-lasso'] as const)(
    'does not release a successor %s claim that reuses the old pointer id',
    (kind) => {
      let area: HTMLElement;
      if (kind === 'freehand-lasso') {
        selectedTool.name = kind;
        area = mount();
      } else {
        area = open();
        fireEvent.keyDown(document, { key: 'Enter' });
      }
      fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 80, clientY: 40 });
      expect(readDocumentGesture()).toEqual({ kind, pointerId: 7 });
      const successor: DocumentGestureReceiptSlot = { current: null };
      act(() => {
        replace();
        expect(area.isConnected).toBe(true);
        // A provider teardown drops the old claim before the old surface has run its own cleanup.
        resetDocumentGestures();
        expect(claimDocumentGesture(kind, 7, successor)).toBe(true);
      });
      expect(area.isConnected).toBe(false);
      expect(holdsDocumentGesture(successor.current)).toBe(true);
    }
  );
  it('does not clear a successor selection preview the old polygon never owned', () => {
    const area = open();
    const successor = { kind: 'marquee' } as const;
    act(() => {
      replace();
      expect(area.isConnected).toBe(true);
      publishSelectionDragPreview(successor);
    });
    expect(area.isConnected).toBe(false);
    expect(readSelectionDragPreview()).toBe(successor);
  });
  it('does not clear a successor preview after publishing its own drag preview', () => {
    const area = open();
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(live().selections).toHaveLength(1);
    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(area, { pointerId: 7, clientX: 85, clientY: 45 });
    expect(readSelectionDragPreview()?.kind).toBe('follow');
    const successor = { kind: 'marquee' } as const;
    act(() => {
      replace();
      expect(area.isConnected).toBe(true);
      publishSelectionDragPreview(successor);
    });
    expect(area.isConnected).toBe(false);
    expect(readSelectionDragPreview()).toBe(successor);
  });
  it('keeps a successor preview published during capture release', () => {
    const area = open();
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 80, clientY: 40 });
    fireEvent.pointerMove(area, { pointerId: 7, clientX: 85, clientY: 45 });
    expect(readSelectionDragPreview()?.kind).toBe('follow');
    const successor = { kind: 'marquee' } as const;
    area.releasePointerCapture = vi.fn(() => publishSelectionDragPreview(successor));
    fireEvent.pointerUp(area, { pointerId: 7, clientX: 85, clientY: 45 });
    expect(area.releasePointerCapture).toHaveBeenCalledOnce();
    expect(readSelectionDragPreview()).toBe(successor);
  });
  it('does not clear the shared overlay from an old surface after replacement', () => {
    const ctx = overlayContext();
    contextOverride = ctx;
    const area = open();
    act(() => {
      replace();
      expect(area.isConnected).toBe(true);
      vi.mocked(ctx.clearRect).mockClear();
    });
    expect(area.isConnected).toBe(false);
    // The new surface redraws once; the obsolete surface must not clear first.
    expect(ctx.clearRect).toHaveBeenCalledTimes(1);
  });
  it('clears its own overlay on an ordinary unmount', () => {
    const ctx = overlayContext();
    contextOverride = ctx;
    open();
    vi.mocked(ctx.clearRect).mockClear();
    unmountEditor();
    expect(ctx.clearRect).toHaveBeenCalledOnce();
  });
  it('clears its overlay after an accepted same-photo frame change', () => {
    const ctx = overlayContext();
    contextOverride = ctx;
    open();
    act(() => {
      editor.layers.applyCanvasSize({ width: 400, height: 300 }, 'center');
    });
    expect(live().totalSize).toEqual({ width: 400, height: 300 });
    vi.mocked(ctx.clearRect).mockClear();
    unmountEditor();
    expect(ctx.clearRect).toHaveBeenCalledOnce();
  });

  const click = (area: Element, clientX: number, clientY: number) =>
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX, clientY });
  const triangle = (area: Element) => {
    click(area, 10, 10);
    click(area, 100, 10);
    click(area, 100, 100);
    fireEvent.keyDown(document, { key: 'Enter' });
  };

  it('keeps working after the workspace epoch moves with no other change', () => {
    let epoch = 1;
    const listeners = new Set<() => void>();
    switching.workspace = {
      workspace: {
        getSnapshot: () => ({ activationEpoch: epoch }),
        subscribe: (listener) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
      },
    };
    try {
      const area = mount();
      act(() => {
        epoch = 2;
        listeners.forEach((listener) => listener());
      });
      triangle(area);
      expect(live().selections).toHaveLength(1);
    } finally {
      switching.workspace = null;
    }
  });

  it('drops its own anchors, and keeps the newer draft, when another writer replaces the draft', () => {
    const area = mount();
    click(area, 10, 10);
    click(area, 100, 10);
    act(() => editor.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'quick-selection' } }));
    const newer = live().selectionDraft;
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(live().selectionDraft).toBe(newer);
    triangle(area);
    expect(live().selections).toHaveLength(1);
    expect(live().selections[0]?.geometry).toBe('polygon');
  });

  it('releases its freehand claim when the draft under the stroke is replaced', () => {
    selectedTool.name = 'freehand-lasso';
    const area = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 10, clientY: 10 });
    expect(readDocumentGesture()).toEqual({ kind: 'freehand-lasso', pointerId: 7 });
    act(() => editor.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'quick-selection' } }));
    const newer = live().selectionDraft;
    fireEvent.pointerUp(area, { button: 0, pointerId: 7, clientX: 100, clientY: 100 });
    expect(readDocumentGesture()).toBeNull();
    expect(live().selectionDraft).toBe(newer);
    expect(live().selections).toHaveLength(0);
  });
});
