// Reviewer test for PEWORK-620 / 7a938135d (RectangularSelectionToolArea): the AREA's own cancel route clears the
// marquee preview, independently of what the hook does. Passes at HEAD (8e48be410). Fails on the mutant that deletes
// the `clearSelectionDragPreview();` after `releaseDocumentClaim();` in handlePointerCancel (src/components/Main/
// RectangularSelectionToolArea.tsx, ~line 203). The existing Rectangular tests use a useRect mock that never
// publishes, so that line is unobserved by them; the real hook's own cancel also clears (useRect.ts endGesture), so
// in production this is a redundant second route, not a user-visible hole. Intended destination:
//   src/components/Main/__tests__/RectangularSelectionToolArea.cancel-preview.test.tsx
// The mocks above the describe are copied from RectangularSelectionToolArea.test.tsx so the file stands alone.
import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import { isDocumentGestureOpen, readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import {
  clearSelectionDragPreview,
  publishSelectionDragPreview,
  readSelectionDragPreview,
} from '../../../hooks/selection-drag-preview.ts';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';

const dispatchMock = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted((): { selections: Selection[]; activeSelectionId: string | null } => ({
  selections: [],
  activeSelectionId: null,
}));
const useRectProps = vi.hoisted((): { current: UseRectProps | null } => ({ current: null }));
const useRectPointerDownMock = vi.hoisted(() => vi.fn(() => false));
const useRectPointerCancelMock = vi.hoisted(() => vi.fn());
/**
 * `isMouseDown` is part of what `useRect` returns, and the component reads it
 * BEFORE delegating, to tell a press that starts a gesture from one `useRect`
 * refuses (a non-primary button, or a second pointer while one is already down).
 */
const useRectIsMouseDown = vi.hoisted(() => ({ current: false }));
const useRectRefusesPress = vi.hoisted(() => ({ current: false }));
const rectangularToolArgs = vi.hoisted(() => ({
  toolName: 'rectangular-selection' as const,
  style: 'normal' as const,
  fixedRatio: 1,
  fixedWidth: 100,
  fixedHeight: 100,
}));

/**
 * The rectangle commit is routed through `useSelectionHistory`, which reads the
 * selection baseline AND the legacy append point (`history`/`historyIndex`) off
 * the same store tuple the tool area reads, so the mock carries every field the
 * single-writer hook destructures.
 */
vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      toolOverlayRef: { current: document.createElement('canvas') },
      totalSize: { width: 800, height: 600 },
      selections: storeState.selections,
      activeSelectionId: storeState.activeSelectionId,
      history: [],
      historyIndex: 0,
      getCurrentState: () => ({
        selectionDraft: { status: 'idle' },
        selections: storeState.selections,
        activeSelectionId: storeState.activeSelectionId,
        totalSize: { width: 800, height: 600 },
        documentFrame: { x: 30, y: 40, width: 800, height: 600 },
        history: [],
        historyIndex: 0,
      }),
      // Non-zero on purpose: a zero-origin frame makes document and canvas
      // coordinates identical, so a conversion that dropped the offset would
      // still satisfy every assertion in this file.
      documentFrame: { x: 30, y: 40, width: 800, height: 600 },
    },
    dispatchMock,
  ],
}));

vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: (props: UseRectProps) => {
    useRectProps.current = props;

    // Grouped to match the real hook's return. The component reads
    // `pointerHandlers` for the div and `pointerState.isMouseDown` for the
    // press, so a flat mock here silently starves both.
    return {
      pointerHandlers: {
        // The real hook leaves `isMouseDown` set after an accepted press and clears it when it
        // refuses one (for example when pointer capture throws).
        onPointerDown: (event: unknown) => {
          const delegate: (event: unknown) => boolean = useRectPointerDownMock;
          const result = delegate(event);
          useRectIsMouseDown.current = !useRectRefusesPress.current;

          return result;
        },
        onPointerMove: vi.fn(),
        onPointerUp: vi.fn(),
        onPointerCancel: useRectPointerCancelMock,
      },
      rectHandles: {
        redraw: vi.fn(),
        clearSelection: vi.fn(),
      },
      pointerState: {
        isMouseDown: useRectIsMouseDown,
      },
    };
  },
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: () => rectangularToolArgs }),
}));

describe('RectangularSelectionToolArea cancel route', () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    useRectPointerDownMock.mockReset();
    useRectPointerCancelMock.mockReset();
    useRectIsMouseDown.current = false;
    useRectRefusesPress.current = false;
    storeState.selections = [];
    storeState.activeSelectionId = null;
    useRectProps.current = null;
    resetDocumentGestures();
    clearSelectionDragPreview();
  });

  it('a cancel of the pointer that holds the claim gives the claim back and clears the marquee preview', () => {
    // A hook double that, like the real one, publishes the marquee once it accepts a press, but whose own cancel
    // handler does nothing: whatever clears the slot afterwards is the area.
    useRectPointerDownMock.mockImplementation(() => {
      publishSelectionDragPreview({ kind: 'marquee' });
      return false;
    });
    const { container } = render(<RectangularSelectionToolArea className="test-rectangular-selection-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 20, clientY: 10 });
    expect(readSelectionDragPreview()).toEqual({ kind: 'marquee' });
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });

    fireEvent.pointerCancel(toolArea, { pointerId: 7, clientX: 20, clientY: 10 });

    expect(useRectPointerCancelMock).toHaveBeenCalledTimes(1);
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a cancel from a foreign pointer leaves both the claim and the preview alone', () => {
    useRectPointerDownMock.mockImplementation(() => {
      publishSelectionDragPreview({ kind: 'marquee' });
      return false;
    });
    const { container } = render(<RectangularSelectionToolArea className="test-rectangular-selection-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 20, clientY: 10 });
    fireEvent.pointerCancel(toolArea, { pointerId: 99, clientX: 30, clientY: 20 });

    expect(readSelectionDragPreview()).toEqual({ kind: 'marquee' });
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });
  });
});
