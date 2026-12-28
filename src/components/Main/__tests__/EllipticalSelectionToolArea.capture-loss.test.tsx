import { act, fireEvent, render } from '@testing-library/react';
import { type RefObject, useLayoutEffect, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { clearSelectionDragPreview, readSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { useApp } from '../../../hooks/useApp.ts';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';

vi.hoisted(() => {
  vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'true');
});

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type Probe = {
  read: ReturnType<typeof useStore>[0]['getCurrentState'];
  createLayer: ReturnType<typeof useLayers>['createBlankLayer'];
  selectTool: ReturnType<typeof useApp>['goToTool'];
};

function Editor({ probeRef }: { probeRef: RefObject<Probe | null> }) {
  const [{ containerRef, toolOverlayRef, toolName, getCurrentState }] = useStore();
  const { createBlankLayer } = useLayers();
  const { goToTool } = useApp();
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  useLayoutEffect(() => {
    probeRef.current = { read: getCurrentState, createLayer: createBlankLayer, selectTool: goToTool };
  });

  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        if (node) {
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
          overlayCtxRef.current = node?.getContext('2d') ?? null;
        }}
      />
      {toolName === 'elliptical-selection' && (
        <EllipticalSelectionToolArea className="ellipse-surface" overlayCtxRef={overlayCtxRef} />
      )}
    </div>
  );
}

afterEach(() => {
  resetDocumentGestures();
  clearSelectionDragPreview();
  vi.restoreAllMocks();
});

it('releases real pointer tracking on create and move capture loss without committing either drag', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 80));
  const probe = { current: null as Probe | null };
  const { container } = render(
    <StoreProvider>
      <CurrentToolProvider>
        <Editor probeRef={probe} />
      </CurrentToolProvider>
    </StoreProvider>
  );
  await act(async () => {
    probe.current!.createLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 100, height: 80 } },
      true
    );
  });
  act(() => {
    expect(probe.current!.selectTool('elliptical-selection')).toBe(true);
  });
  const { read } = probe.current!;
  const surface = container.querySelector<HTMLDivElement>('.ellipse-surface')!;
  let captured: number | null = null;
  const setCapture = vi.fn((id: number) => {
    captured = id;
  });
  const releaseCapture = vi.fn((id: number) => {
    if (captured !== id) throw new DOMException('The browser already lost capture', 'NotFoundError');
    captured = null;
  });
  Object.assign(surface, { setPointerCapture: setCapture, releasePointerCapture: releaseCapture });
  const loseCapture = (id: number) => {
    expect(captured).toBe(id);
    captured = null;
    fireEvent.lostPointerCapture(surface, { pointerId: id, buttons: 1 });
  };
  const press = (pointerId: number, x: number, y: number) =>
    fireEvent.pointerDown(surface, { pointerId, button: 0, buttons: 1, clientX: x, clientY: y });
  const move = (pointerId: number, x: number, y: number) =>
    fireEvent.pointerMove(surface, { pointerId, buttons: 1, clientX: x, clientY: y });
  const release = (pointerId: number, x: number, y: number) =>
    fireEvent.pointerUp(surface, { pointerId, button: 0, buttons: 0, clientX: x, clientY: y });

  const initialHistory = read().history;
  press(7, 10, 10);
  move(7, 55, 55);
  expect(read().selectionDraft.status).toBe('draft');
  fireEvent.lostPointerCapture(surface, { pointerId: 99, buttons: 1 });
  expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 7 });
  loseCapture(7);
  expect(releaseCapture).toHaveBeenLastCalledWith(7);
  expect(readDocumentGesture()).toBeNull();
  expect(read().selectionDraft.status).toBe('idle');
  release(7, 60, 60);
  expect(read().history).toEqual(initialHistory);
  expect(read().selections).toEqual([]);

  press(8, 10, 10);
  expect(setCapture).toHaveBeenLastCalledWith(8);
  await act(async () => {
    release(8, 60, 60);
    fireEvent.lostPointerCapture(surface, { pointerId: 8, buttons: 0 });
  });
  const accepted = read();
  expect(accepted.history).toHaveLength(initialHistory.length + 1);
  expect(accepted.selections).toHaveLength(1);
  const { x, y } = accepted.selections[0].pos;

  press(9, 35, 35);
  move(9, 45, 40);
  const preview = readSelectionDragPreview();
  expect(preview?.kind).toBe('follow');
  fireEvent.lostPointerCapture(surface, { pointerId: 99, buttons: 1 });
  expect(readSelectionDragPreview()).toBe(preview);
  loseCapture(9);
  expect(releaseCapture).toHaveBeenLastCalledWith(9);
  expect(readSelectionDragPreview()).toBeNull();
  expect(readDocumentGesture()).toBeNull();
  release(9, 45, 40);
  expect(read().selections).toEqual(accepted.selections);
  expect(read().history).toEqual(accepted.history);

  press(10, 35, 35);
  expect(setCapture).toHaveBeenLastCalledWith(10);
  move(10, 45, 40);
  await act(async () => {
    release(10, 45, 40);
    fireEvent.lostPointerCapture(surface, { pointerId: 10, buttons: 0 });
  });
  expect(read().history).toHaveLength(accepted.history.length + 1);
  expect(read().selections[0].pos.x).toBeCloseTo(x + 10);
  expect(read().selections[0].pos.y).toBeCloseTo(y + 5);
  expect(readDocumentGesture()).toBeNull();
});
