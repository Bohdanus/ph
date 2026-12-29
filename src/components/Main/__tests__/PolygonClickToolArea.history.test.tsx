import { act, fireEvent, render } from '@testing-library/react';
import { createRef, type Ref, useImperativeHandle, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { SELECTION_ACTION } from '../../../util/constants.ts';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';

// Isolate the coordinate conversion and selected tool. The store, selection writer,
// keyboard routing, and history navigation remain real.
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: { clientX: number; clientY: number }) => ({ x: event.clientX, y: event.clientY }),
  }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: { toolName: 'polygonal-lasso' } }),
}));

function useHarness() {
  const [store] = useStore();
  return { store, history: useHistory(), layers: useLayers() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('polygon anchor removal through real selection history (PEWORK-602)', () => {
  it.each(['Backspace', 'Delete'])('restores the replacement geometry after %s, undo and redo', async (key) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);

    const apiRef = createRef<ReturnType<typeof useHarness>>();
    function Harness({ apiRef }: { apiRef: Ref<ReturnType<typeof useHarness>> }) {
      const current = useHarness();
      useImperativeHandle(apiRef, () => current, [current]);
      const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);
      return <PolygonClickToolArea overlayCtxRef={overlayCtxRef} />;
    }

    const { container } = render(
      <StoreProvider>
        <KeyboardEventsProvider>
          <main data-keyboard-canvas="" tabIndex={-1}>
            <Harness apiRef={apiRef} />
          </main>
          <input type="range" />
          <input type="text" />
        </KeyboardEventsProvider>
      </StoreProvider>
    );
    const canvas = container.querySelector('main')!;
    const area = canvas.firstElementChild as HTMLElement;
    act(() => {
      apiRef.current!.store.canvasRef.current = document.createElement('canvas');
      apiRef.current!.store.toolOverlayRef.current = document.createElement('canvas');
    });
    act(() => {
      apiRef.current!.layers.createBlankLayer(
        { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 800, height: 600 } },
        true
      );
    });
    const initialHistoryLength = apiRef.current!.store.history.length;
    expect(apiRef.current!.store.selections).toHaveLength(0);

    for (const [x, y] of [
      [10, 10],
      [100, 10],
      [100, 100],
      [10, 100],
    ]) {
      fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    }
    expect(apiRef.current!.store.selectionDraft.status).not.toBe('idle');
    const draft = apiRef.current!.store.selectionDraft;
    for (const control of container.querySelectorAll('input')) {
      control.focus();
      for (const local of ['Enter', 'Escape', 'Backspace', 'Delete', 'o']) {
        expect(fireEvent.keyDown(control, { key: local })).toBe(true);
      }
    }
    canvas.focus();
    expect(fireEvent.keyDown(canvas, { key: 'Enter', isComposing: true })).toBe(true);
    expect(apiRef.current!.store.selectionDraft).toBe(draft);
    expect(apiRef.current!.store.history).toHaveLength(initialHistoryLength);
    expect(apiRef.current!.store.selections).toHaveLength(0);
    fireEvent.keyDown(canvas, { key });
    vi.setSystemTime(1_050);
    fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 12, clientY: 101 }));
    expect(apiRef.current!.store.selections).toHaveLength(0);
    expect(apiRef.current!.store.history).toHaveLength(initialHistoryLength);

    fireEvent.keyDown(canvas, { key: 'Enter' });
    expect(apiRef.current!.store.selections).toHaveLength(1);
    expect(apiRef.current!.store.history).toHaveLength(initialHistoryLength + 1);
    expect(apiRef.current!.store.history.at(-1)?.actionName).toBe(SELECTION_ACTION);
    expect(apiRef.current!.store.selections).toHaveLength(1);
    const selection = structuredClone(apiRef.current!.store.selections[0]!);
    expect(selection).toMatchObject({
      sourceTool: 'polygonal-lasso',
      geometry: 'polygon',
      pos: { x: 9, y: 9 },
      points: [
        [
          { x: 1, y: 1 },
          { x: 91, y: 1 },
          { x: 91, y: 91 },
          { x: 3, y: 92 },
        ],
      ],
    });

    await act(async () => {
      await apiRef.current!.history.undo();
    });
    expect(apiRef.current!.store.selections).toHaveLength(0);
    expect(apiRef.current!.history.canRedo()).toBe(true);

    await act(async () => {
      await apiRef.current!.history.redo();
    });
    expect(apiRef.current!.store.selections).toEqual([selection]);
    expect(apiRef.current!.store.activeSelectionId).toBe(selection.id);
    expect(apiRef.current!.store.history).toHaveLength(initialHistoryLength + 1);
  });
});

describe('an unfinished polygon when the document frame changes (PEWORK-1314)', () => {
  it.each([
    [
      'Image Size',
      (layers: ReturnType<typeof useLayers>) => layers.applyImageSize({ width: 400, height: 300 }, 'nearest'),
    ],
    [
      'Canvas Size',
      (layers: ReturnType<typeof useLayers>) => layers.applyCanvasSize({ width: 400, height: 300 }, 'center'),
    ],
  ])('drops the anchors on %s, whose coordinates belong to the old frame', (_label, change) => {
    const apiRef = createRef<ReturnType<typeof useHarness>>();
    function Harness({ api }: { api: Ref<ReturnType<typeof useHarness>> }) {
      const current = useHarness();
      useImperativeHandle(api, () => current, [current]);
      return <PolygonClickToolArea overlayCtxRef={useRef<CanvasRenderingContext2D | null>(null)} />;
    }
    const { container } = render(
      <StoreProvider>
        <KeyboardEventsProvider>
          <Harness api={apiRef} />
        </KeyboardEventsProvider>
      </StoreProvider>
    );
    const area = container.firstElementChild as HTMLElement;
    act(() => {
      apiRef.current!.store.canvasRef.current = document.createElement('canvas');
      apiRef.current!.store.toolOverlayRef.current = document.createElement('canvas');
    });
    act(() => {
      apiRef.current!.layers.createBlankLayer(
        { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 800, height: 600 } },
        true
      );
    });
    for (const [x, y] of [
      [10, 10],
      [700, 10],
      [700, 500],
    ]) {
      fireEvent(area, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    }
    act(() => void change(apiRef.current!.layers));
    expect(apiRef.current!.store.totalSize).toEqual({ width: 400, height: 300 });
    expect(apiRef.current!.store.selectionDraft.status).toBe('idle');
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(apiRef.current!.store.selections).toEqual([]);
  });
});
