import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { RectangularSelectionToolArea } from '../../components/Main/RectangularSelectionToolArea.tsx';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import type { ToolName } from '../../contexts/tool-types.ts';
import { claimDocumentGesture, readDocumentGesture, resetDocumentGestures } from '../document-gesture.ts';
import { useApp } from '../useApp.ts';
import {
  publishSelectionDragPreview,
  readSelectionDragPreview,
  clearSelectionDragPreview,
} from '../selection-drag-preview.ts';

vi.hoisted(() => {
  vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'true');
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  selection: ReturnType<typeof useSelectionHistory>;
  history: ReturnType<typeof useHistory>;
  app: ReturnType<typeof useApp>;
};

function Editor({ probeRef }: { probeRef: { current: Probe } }) {
  const [store, dispatch] = useStore();
  const { containerRef, toolOverlayRef } = store;
  const layers = useLayers();
  const selection = useSelectionHistory();
  const history = useHistory();
  const app = useApp();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, selection, history, app };
  });
  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        if (node) {
          // The real pointer hook measures the client viewport, which jsdom does not lay out.
          Object.defineProperties(node, {
            clientWidth: { configurable: true, value: 100 },
            clientHeight: { configurable: true, value: 80 },
            offsetWidth: { configurable: true, value: 100 },
            offsetHeight: { configurable: true, value: 80 },
          });
        }
      }}
    >
      <canvas
        ref={(node) => {
          toolOverlayRef.current = node;
        }}
      />
      {store.toolName === 'rectangular-selection' && <RectangularSelectionToolArea className="marquee" />}
      {(['rectangular-selection', 'paint-bucket', 'blur'] as ToolName[]).map((tool) => (
        <button key={tool} onClick={() => app.goToTool(tool)}>
          {tool}
        </button>
      ))}
    </div>
  );
}

function setup() {
  const probe = { current: {} as Probe };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 100,
    bottom: 80,
    width: 100,
    height: 80,
    toJSON: () => ({}),
  });
  const view = render(
    <StoreProvider>
      <CurrentToolProvider>
        <Editor probeRef={probe} />
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    probe.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 100, height: 80 } },
      true
    );
  });
  act(() => {
    probe.current.app.goToTool('rectangular-selection');
  });
  const selection = createCommittedRectangleSelection({
    id: 'original',
    rect: { x1: 5, y1: 5, x2: 25, y2: 25 },
    imageSize: { width: 100, height: 80 },
  })!;
  act(() => {
    probe.current.selection.commitSelection(selection, 'create');
  });
  return { probe, view, selection };
}

function pressMarquee(view: ReturnType<typeof render>) {
  const surface = view.container.querySelector('.marquee')!;
  Object.assign(surface, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  const event = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 60, clientY: 45 });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  fireEvent(surface, event);
  expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });
}

function cancelMarquee(view: ReturnType<typeof render>) {
  const surface = view.container.querySelector('.marquee')!;
  const event = new MouseEvent('pointercancel', { bubbles: true, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  fireEvent(surface, event);
}

afterEach(() => {
  resetDocumentGestures();
  clearSelectionDragPreview();
  vi.restoreAllMocks();
});

describe('selection switch during a real marquee gesture', () => {
  it('cancels the marquee on owner capture loss and accepts the next drag', async () => {
    const { probe, view, selection } = setup();
    const historyLength = probe.current.store.getCurrentState().history.length;
    const surface = view.container.querySelector('.marquee')!;
    const sendPointer = (type: string, pointerId: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: 85, clientY: 70 });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(surface, event);
    };

    pressMarquee(view);
    sendPointer('pointermove', 7);
    sendPointer('lostpointercapture', 8);
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });
    expect(readSelectionDragPreview()).toEqual({ kind: 'marquee' });
    expect(probe.current.store.getCurrentState().selectionDraft.status).toBe('draft');

    sendPointer('lostpointercapture', 7);
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    expect(probe.current.store.getCurrentState().selectionDraft.status).toBe('idle');
    sendPointer('pointerup', 7);
    expect(probe.current.store.getCurrentState().selections).toEqual([selection]);
    expect(probe.current.store.getCurrentState().history).toHaveLength(historyLength);

    pressMarquee(view);
    await act(async () => {
      sendPointer('pointerup', 7);
      sendPointer('lostpointercapture', 7);
    });
    const accepted = probe.current.store.getCurrentState();
    expect(accepted.history).toHaveLength(historyLength + 1);
    expect(accepted.selections).toHaveLength(2);
    expect(accepted.selections).toContainEqual({ ...selection, isActive: false });
    expect(accepted.activeSelectionId).not.toBe(selection.id);
    expect(accepted.selections.find((item) => item.id === accepted.activeSelectionId)).toMatchObject({
      geometry: 'rectangle',
      isActive: true,
      lifecycle: 'committed',
      pos: { x: 60, y: 45, width: 25, height: 25 },
    });
    expect(accepted.selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
  });

  it('keeps the owner mounted until it cancels, then clears before activating an unsupported tool', async () => {
    const { probe, view, selection } = setup();
    const historyLength = probe.current.store.history.length;
    pressMarquee(view);
    fireEvent.click(screen.getByText('blur'));
    const state = probe.current.store.getCurrentState();
    expect(state.toolName).toBe('rectangular-selection');
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });
    expect(state.activeSelectionId).toBe(selection.id);
    expect(state.history).toHaveLength(historyLength);
    cancelMarquee(view);
    expect(probe.current.store.getCurrentState().selectionDraft.status).toBe('idle');
    fireEvent.click(screen.getByText('blur'));
    expect(probe.current.store.getCurrentState().toolName).toBe('blur');
    expect(probe.current.store.getCurrentState().activeSelectionId).toBeNull();
    expect(probe.current.store.getCurrentState().history).toHaveLength(historyLength + 1);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('preserves the committed selection on a supported switch and cancels the draft without history', async () => {
    const { probe, view, selection } = setup();
    const historyLength = probe.current.store.history.length;
    pressMarquee(view);
    fireEvent.click(screen.getByText('paint-bucket'));
    const state = probe.current.store.getCurrentState();
    expect(state.toolName).toBe('paint-bucket');
    expect(readDocumentGesture()).toBeNull();
    expect(state.selections).toEqual([selection]);
    expect(state.history).toHaveLength(historyLength);
    expect(state.selectionDraft.status).toBe('idle');
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('allows an unsupported switch without a committed selection and adds no clear entry', async () => {
    const { probe, view } = setup();
    act(() => {
      probe.current.selection.clearSelections();
    });
    const historyLength = probe.current.store.history.length;
    pressMarquee(view);
    fireEvent.click(screen.getByText('blur'));
    const state = probe.current.store.getCurrentState();
    expect(state.toolName).toBe('blur');
    expect(readDocumentGesture()).toBeNull();
    expect(state.activeSelectionId).toBeNull();
    expect(state.history).toHaveLength(historyLength);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('does not clear a replacement owner draft when the old marquee unmounts', () => {
    const { probe, view } = setup();
    pressMarquee(view);
    resetDocumentGestures();
    const replacementPreview = { kind: 'marquee' } as const;
    publishSelectionDragPreview(replacementPreview);
    expect(claimDocumentGesture('freehand-lasso', 8)).toBe(true);
    act(() => {
      probe.current.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } });
    });
    view.rerender(
      <StoreProvider>
        <CurrentToolProvider>
          <div />
        </CurrentToolProvider>
      </StoreProvider>
    );
    expect(readSelectionDragPreview()).toBe(replacementPreview);
    expect(readDocumentGesture()).toEqual({ kind: 'freehand-lasso', pointerId: 8 });
    expect(probe.current.store.getCurrentState().selectionDraft).toEqual({
      status: 'draft',
      sourceTool: 'freehand-lasso',
    });
  });

  it('clears once after the owner cancels, and undo/redo restore and clear the exact selection', async () => {
    const { probe, view, selection } = setup();
    const historyLength = probe.current.store.history.length;
    pressMarquee(view);
    cancelMarquee(view);
    expect(readDocumentGesture()).toBeNull();
    fireEvent.click(screen.getByText('blur'));
    expect(probe.current.store.getCurrentState().activeSelectionId).toBeNull();
    expect(probe.current.store.getCurrentState().history).toHaveLength(historyLength + 1);
    fireEvent.click(screen.getByText('blur'));
    expect(probe.current.store.getCurrentState().history).toHaveLength(historyLength + 1);
    await act(async () => {
      await probe.current.history.undo();
    });
    expect(probe.current.store.getCurrentState().selections).toEqual([selection]);
    await act(async () => {
      await probe.current.history.redo();
    });
    expect(probe.current.store.getCurrentState().activeSelectionId).toBeNull();
  });
});
