/**
 * A marquee tool (the rectangular selection stands for the rest) starts no gesture, no selection draft and no rectangle tracking for a
 * pointer that goes down while a semantic command holds the page, in any of its states: waiting behind an optional holder, holding,
 * or released and still draining a child (PEWORK-1672, PEMSG-11297). The real tool area, the real document claim and the real page
 * scope; only the rectangle tracking and the store are mocked, as in the tool area's own test.
 */
import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginHeavyResource,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../../contexts/open-physical-scope.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';

const dispatchMock = vi.hoisted(() => vi.fn());
const useRectPointerDownMock = vi.hoisted(() => vi.fn(() => false));
const useRectIsMouseDown = vi.hoisted(() => ({ current: false }));
const rectangularToolArgs = vi.hoisted(() => ({
  toolName: 'rectangular-selection' as const,
  style: 'normal' as const,
  fixedRatio: 1,
  fixedWidth: 100,
  fixedHeight: 100,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      toolOverlayRef: { current: document.createElement('canvas') },
      totalSize: { width: 800, height: 600 },
      selections: [],
      activeSelectionId: null,
      history: [],
      historyIndex: 0,
      getCurrentState: () => ({
        selectionDraft: { status: 'idle' },
        selections: [],
        activeSelectionId: null,
        totalSize: { width: 800, height: 600 },
        documentFrame: { x: 30, y: 40, width: 800, height: 600 },
        history: [],
        historyIndex: 0,
      }),
      documentFrame: { x: 30, y: 40, width: 800, height: 600 },
    },
    dispatchMock,
  ],
}));

vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: () => ({
    pointerHandlers: {
      onPointerDown: (event: unknown) => {
        const delegate: (event: unknown) => boolean = useRectPointerDownMock;
        const result = delegate(event);
        useRectIsMouseDown.current = true;
        return result;
      },
      onPointerMove: vi.fn(),
      onPointerUp: vi.fn(),
      onPointerCancel: vi.fn(),
    },
    rectHandles: { redraw: vi.fn(), clearSelection: vi.fn() },
    pointerState: { isMouseDown: useRectIsMouseDown },
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: () => rectangularToolArgs }),
}));

beforeEach(() => {
  dispatchMock.mockClear();
  useRectPointerDownMock.mockReset();
  useRectPointerDownMock.mockReturnValue(false);
  useRectIsMouseDown.current = false;
});

afterEach(() => {
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
});

type Phase = 'waiting behind an optional holder' | 'holding the page' | 'draining a child after it was released';

/** Puts the page into the phase, and answers what ends it. */
function enter(phase: Phase) {
  const scope = openPhysicalScope();
  const earlier =
    phase === 'waiting behind an optional holder'
      ? scope.holdHeavy('background presentation', { optional: true })
      : null;
  const taken = scope.holdOperation('undo');
  if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
  const operation = taken.held;
  if (phase === 'draining a child after it was released') {
    const child = beginHeavyResource(operation.owner);
    if (!child) throw new Error('the child was not attached');
    child.start();
    operation.release();
    return () => child.finish();
  }
  return () => {
    operation.release();
    earlier?.();
  };
}

const draftsStarted = () =>
  (dispatchMock.mock.calls as unknown[][]).filter(
    ([action]) => (action as { type: string }).type === 'START_SELECTION_DRAFT'
  );

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a marquee press while a command is %s', (phase) => {
  it('starts no gesture, no selection draft and no rectangle tracking, and says so once', () => {
    const { container } = render(<RectangularSelectionToolArea className="marquee" />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    const end = enter(phase);
    const told: Array<RefusalReason | undefined> = [];
    const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 10 });

    expect(useRectPointerDownMock, 'the rectangle tracking never started').not.toHaveBeenCalled();
    expect(draftsStarted()).toHaveLength(0);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('starts the same press once the command has ended', () => {
    const { container } = render(<RectangularSelectionToolArea className="marquee" />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    const end = enter(phase);
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 10 });
    expect(draftsStarted()).toHaveLength(0);

    end();
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 10 });

    expect(useRectPointerDownMock).toHaveBeenCalledTimes(1);
    expect(draftsStarted()).toHaveLength(1);
  });
});
