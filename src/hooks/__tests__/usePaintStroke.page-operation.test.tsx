/**
 * The shared paint hook (Draw, Eraser, Color Replacement and Patch all start a stroke through it) never starts native work for a
 * pointer that goes down while a semantic command holds the page, in any of its states: waiting behind an optional holder,
 * holding, or released and still draining a child (PEWORK-1672, PEMSG-11297). The count that is checked is the hook's own native
 * start: the move callback that draws the preview, and the commit. Real hook, real document claim, real page scope; only the
 * pointer plumbing and the store are mocked, as in the pending-edit test.
 */
import { act, renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPointerDownEvent, createPointerMoveEvent, createPointerUpEvent } from '@/__tests__/fixtures/pointer.ts';
import type { Size } from '../../contexts/general-types.ts';
import {
  beginHeavyResource,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../contexts/open-physical-scope.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../document-gesture.ts';
import { usePaintStroke, type PaintStrokeCallbacks } from '../usePaintStroke.ts';

const CANVAS_SIZE: Size = { width: 400, height: 300 };

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ totalSize: { width: 400, height: 300 }, documentFrame: null }, vi.fn()],
}));

// A stateful stand-in for the pointer tracking: a press makes moves and the release valid, and handing the pointer back ends them,
// as the real one does, so a refused press cannot be followed by a move that the tool would draw.
const pointerPositionMock = vi.hoisted(() => {
  const down = { current: false };
  return {
    down,
    isPointerDownValid: vi.fn(() => {
      down.current = true;
      return true;
    }),
    isPointerMoveValid: vi.fn(() => down.current),
    isPointerUpValid: vi.fn(() => down.current),
    releasePointer: vi.fn(() => {
      down.current = false;
    }),
    getLocalCoords: vi.fn((event: PointerEvent) => ({ x: event.clientX, y: event.clientY })),
    isMouseDown: { current: false },
    dimensionsRef: { current: null },
    pointerIdRef: { current: null as number | null },
  };
});

vi.mock('../usePointerPosition.ts', () => ({
  usePointerPosition: vi.fn(() => pointerPositionMock),
}));

let container: HTMLDivElement;
let containerRef: RefObject<HTMLElement | null>;

beforeEach(() => {
  vi.clearAllMocks();
  pointerPositionMock.down.current = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  containerRef = { current: container };
});

afterEach(() => {
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
  container.remove();
});

/** The native starts of one stroke: what the hook asked its tool to draw and commit. */
function mountStroke() {
  const moved = vi.fn();
  const committed = vi.fn();
  const callbacks: PaintStrokeCallbacks = { onMove: moved, onCommit: committed };
  const view = renderHook(() => usePaintStroke({ imageSize: CANVAS_SIZE, containerRef }, callbacks));
  const stroke = () => {
    act(() => view.result.current.onPointerDown(createPointerDownEvent({ clientX: 10, clientY: 20, pointerId: 5 })));
    act(() => view.result.current.onPointerMove(createPointerMoveEvent({ clientX: 20, clientY: 30, pointerId: 5 })));
    act(() => view.result.current.onPointerUp(createPointerUpEvent({ clientX: 30, clientY: 40, pointerId: 5 })));
  };
  return { stroke, moved, committed };
}

function listen() {
  const told: Array<RefusalReason | undefined> = [];
  const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));
  return { told, stop };
}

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

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a pointer that goes down while a command is %s', (phase) => {
  it('starts no stroke, draws and commits nothing, opens no gesture, and says so once', () => {
    const { stroke, moved, committed } = mountStroke();
    const end = enter(phase);
    const { told, stop } = listen();

    stroke();

    expect(moved, 'no preview was drawn').not.toHaveBeenCalled();
    expect(committed, 'nothing was committed').not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(pointerPositionMock.releasePointer, 'the pointer was handed back').toHaveBeenCalled();
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('starts the same stroke once the command has ended', () => {
    const { stroke, moved, committed } = mountStroke();
    const end = enter(phase);
    stroke();
    expect(moved).not.toHaveBeenCalled();

    end();
    stroke();

    expect(moved, 'the preview is drawn again').toHaveBeenCalled();
    expect(committed).toHaveBeenCalledTimes(1);
  });
});
