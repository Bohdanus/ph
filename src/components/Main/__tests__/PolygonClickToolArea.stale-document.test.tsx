import { act, fireEvent, render } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: { clientX: number; clientY: number }) => ({ x: event.clientX, y: event.clientY }),
  }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: { toolName: 'polygonal-lasso' } }),
}));

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};
function Harness() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useEffect(() => {
    editor = { store, dispatch, layers };
  });
  const overlay = useRef<CanvasRenderingContext2D | null>(null);
  return <PolygonClickToolArea key={`${store.documentId}:${store.documentRevision}`} overlayCtxRef={overlay} />;
}
const live = () => editor.store.getCurrentState();
function open() {
  const view = render(
    <StoreProvider>
      <KeyboardEventsProvider>
        <Harness />
      </KeyboardEventsProvider>
    </StoreProvider>
  );
  act(() => {
    editor.store.canvasRef.current = document.createElement('canvas');
    editor.store.toolOverlayRef.current = document.createElement('canvas');
    editor.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 800, height: 600 } },
      true
    );
  });
  const area = view.container.firstElementChild as HTMLElement;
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
});
