/**
 * PH-03 (PEWORK-84): a stroke whose result is computed after pointer-up. The pointer-up
 * interleavings (undo, document swap, unmount, layer lock, selection edit, duplicate or late
 * result, failed acknowledgment, Cancel, a second pointer) run against the real hook, the real
 * document claim and the real `EditAdmission`; only the pointer plumbing and the store are mocked.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefObject } from 'react';

import { usePaintStroke, type PaintStrokeCallbacks, type PendingStrokeEdit } from '../usePaintStroke.ts';
import { beginPendingStrokeEdit, type PendingStrokeHandle } from '../pending-stroke-edit.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import { createPointerDownEvent, createPointerUpEvent } from '@/__tests__/fixtures/pointer.ts';
import {
  cancelDocumentOperation,
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  refuseWhileDocumentGestureOpen,
  refuseWhileOperationHeld,
  resetDocumentGestures,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
  type DocumentGestureReceiptSlot,
} from '../document-gesture.ts';
import {
  EditAdmission,
  type EditAbortReason,
  type EditIdentity,
  type EditOutcome,
} from '../../engine/history/edit-admission.ts';

const CANVAS_SIZE: Size = { width: 400, height: 300 };

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ totalSize: { width: 400, height: 300 }, documentFrame: null }, vi.fn()],
}));

const pointerPositionMock = vi.hoisted(() => ({
  isPointerDownValid: vi.fn(() => true),
  isPointerMoveValid: vi.fn(() => true),
  isPointerUpValid: vi.fn(() => true),
  releasePointer: vi.fn(),
  getLocalCoords: vi.fn((event: PointerEvent) => ({ x: event.clientX, y: event.clientY })),
  isMouseDown: { current: false },
  dimensionsRef: { current: null },
  pointerIdRef: { current: null as number | null },
}));

vi.mock('../usePointerPosition.ts', () => ({
  usePointerPosition: vi.fn(() => pointerPositionMock),
}));

const baseIdentity: EditIdentity = {
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 1,
  historyIndex: 4,
  layerId: 'layer-a',
  layerRevision: 7,
  selectionRevision: 2,
  algorithmVersion: 2,
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('usePaintStroke with a pending edit', () => {
  let container: HTMLDivElement;
  let containerRef: RefObject<HTMLElement | null>;
  let live: EditIdentity;
  let refusal: EditAbortReason | null;
  let admission: EditAdmission;
  let history: { appends: number; gateOpenAtAppend: boolean[] };
  let rollbacks: EditAbortReason[];
  let settled: EditOutcome[];
  let pending: PendingStrokeHandle | null;
  let committed: Point[][];

  beforeEach(() => {
    vi.clearAllMocks();
    pointerPositionMock.isPointerDownValid.mockReturnValue(true);
    pointerPositionMock.isPointerMoveValid.mockReturnValue(true);
    pointerPositionMock.isPointerUpValid.mockReturnValue(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    containerRef = { current: container };
    live = baseIdentity;
    refusal = null;
    admission = new EditAdmission({ readIdentity: () => live, refusal: () => refusal });
    history = { appends: 0, gateOpenAtAppend: [] };
    rollbacks = [];
    settled = [];
    pending = null;
    committed = [];
  });

  afterEach(() => {
    resetDocumentGestures();
    container.remove();
  });

  /** The tool: starts a pending edit on commit, and appends through it when its result arrives. */
  const asyncTool = (owner: EditAdmission = admission): PaintStrokeCallbacks => ({
    onMove: () => {},
    onCommit: (points) => {
      committed.push([...points]);
      pending = beginPendingStrokeEdit(owner, {
        onAbort: (reason) => void rollbacks.push(reason),
        onSettled: (outcome) => void settled.push(outcome),
      });
      return pending?.edit;
    },
  });

  /** The worker's result arriving: prepare, then append once, releasing the claim first. */
  const deliverResult = (options: Parameters<PendingStrokeHandle['operation']['commit']>[1] = {}) => {
    const { operation, releaseClaim } = pending!;
    if (!operation.prepare()) return Promise.resolve(null);
    return operation.commit(() => {
      releaseClaim();
      history.gateOpenAtAppend.push(!isDocumentGestureOpen());
      history.appends++;
    }, options);
  };

  const renderStroke = (callbacks: PaintStrokeCallbacks, holdClaimOnCommit = true) =>
    renderHook(() => usePaintStroke({ imageSize: CANVAS_SIZE, containerRef, holdClaimOnCommit }, callbacks));

  const strokeToPointerUp = (result: { current: ReturnType<typeof usePaintStroke> }) => {
    act(() => result.current.onPointerDown(createPointerDownEvent({ clientX: 10, clientY: 20, pointerId: 5 })));
    act(() => result.current.onPointerUp(createPointerUpEvent({ clientX: 30, clientY: 40, pointerId: 5 })));
  };

  it('transfers the claim at pointer-up with no gap: it is held before, during and after onCommit', () => {
    const observed: boolean[] = [];
    const callbacks: PaintStrokeCallbacks = {
      onMove: () => {},
      onCommit: (points) => {
        observed.push(isDocumentGestureOpen());
        return asyncTool().onCommit(points);
      },
    };
    const { result } = renderStroke(callbacks);

    act(() => result.current.onPointerDown(createPointerDownEvent({ clientX: 10, clientY: 20, pointerId: 5 })));
    expect(isDocumentGestureOpen()).toBe(true);
    act(() => result.current.onPointerUp(createPointerUpEvent({ clientX: 30, clientY: 40, pointerId: 5 })));

    expect(observed).toEqual([true]);
    expect(isDocumentGestureOpen()).toBe(true);
    expect(isDocumentOperationHeld()).toBe(true);
    expect(result.current.isMouseDown).toBe(false);
    expect(committed).toEqual([
      [
        { x: 10, y: 20 },
        { x: 30, y: 40 },
      ],
    ]);
  });

  it('a second pointer-down is refused while the edit is pending', () => {
    const onStart = vi.fn();
    const { result } = renderStroke({ ...asyncTool(), onStart });
    strokeToPointerUp(result);
    onStart.mockClear();

    act(() => result.current.onPointerDown(createPointerDownEvent({ clientX: 1, clientY: 1, pointerId: 6 })));
    expect(onStart).not.toHaveBeenCalled();
    expect(committed).toHaveLength(1);
  });

  it('the result arriving appends exactly once, with the gate open for the writer, and frees the claim', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    const outcome = await deliverResult();
    expect(outcome).toMatchObject({ status: 'committed', durability: 'memory' });
    expect(history).toEqual({ appends: 1, gateOpenAtAppend: [true] });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(settled).toHaveLength(1);
    expect(rollbacks).toEqual([]);
  });

  it('commands refused meanwhile leave the real edit running: it still commits exactly once, and the next command is accepted (PEWORK-1633)', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);
    const said = vi.fn();
    const off = subscribeHeldOperationRefusal(said);

    // The commands a user can press while the worker computes: history, a shortcut, a tool or layer choice all ask these.
    expect(refuseWhileDocumentGestureOpen()).toBe(true);
    expect(refuseWhileOperationHeld()).toBe(true);
    off();

    expect(said).toHaveBeenCalledTimes(2);
    expect(rollbacks).toEqual([]);
    expect(pending!.operation.state()).not.toBe('aborted');
    expect(isDocumentOperationHeld()).toBe(true);

    const outcome = await deliverResult();
    expect(outcome).toMatchObject({ status: 'committed', durability: 'memory' });
    expect(history.appends).toBe(1);
    expect(rollbacks).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
    // A fresh deliberate command after the settlement is accepted, and says nothing.
    const after = vi.fn();
    const offAfter = subscribeHeldOperationRefusal(after);
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    expect(refuseWhileOperationHeld()).toBe(false);
    offAfter();
    expect(after).not.toHaveBeenCalled();
  });

  it('the explicit cancel still aborts the real edit once, fences its late result, and a listener that throws changes no refusal', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);
    const offThrowing = subscribeHeldOperationRefusal(() => {
      throw new Error('notice sink failed');
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(refuseWhileOperationHeld()).toBe(true);
    expect(quiet).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
    offThrowing();

    expect(cancelDocumentOperation()).toBe(true);
    expect(rollbacks).toHaveLength(1);
    expect(isDocumentGestureOpen()).toBe(false);
    // The worker's late answer is ignored: nothing appends.
    expect(await deliverResult()).toBeNull();
    expect(history.appends).toBe(0);
  });

  it('a duplicate or late response appends nothing more and never touches a newer claim', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);
    await deliverResult();

    // A different gesture takes the document; the first result arrives again.
    expect(claimDocumentGesture('brush-stroke', 9)).toBe(true);
    await deliverResult();
    pending!.releaseClaim();

    expect(history.appends).toBe(1);
    expect(isDocumentGestureOpen()).toBe(true);
  });

  it('undo (a cancel) while pending aborts it: nothing appended, preview rolled back, claim freed', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    expect(cancelDocumentOperation()).toBe(true);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(rollbacks).toEqual(['cancelled']);
    expect(await deliverResult()).toBeNull();
    expect(history.appends).toBe(0);
  });

  it.each<[string, () => void]>([
    ['a document swap', () => (live = { ...live, documentId: 'doc-2' })],
    ['a new history state', () => (live = { ...live, historyIndex: 5 })],
    ['a selection edit', () => (live = { ...live, selectionRevision: 3 })],
    ['a layer edit', () => (live = { ...live, layerRevision: 8 })],
    ['another layer becoming active', () => (live = { ...live, layerId: 'layer-b' })],
    ['the layer being locked', () => (refusal = 'refused')],
  ])('%s before the result arrives: the result is dropped and the claim freed', async (_, change) => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    change();
    expect(await deliverResult()).toBeNull();
    expect(history.appends).toBe(0);
    expect(rollbacks).toHaveLength(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a change while the acknowledgment is pending wins over the late acknowledgment', async () => {
    const ack = deferred<boolean>();
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    const committing = deliverResult({ acknowledge: () => ack.promise });
    live = { ...live, documentRevision: 2 };
    ack.resolve(true);

    expect(await committing).toMatchObject({ status: 'aborted', reason: 'stale' });
    expect(history.appends).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a failed acknowledgment appends nothing and reports unrecoverable, not saved', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    expect(await deliverResult({ acknowledge: () => false })).toMatchObject({
      status: 'aborted',
      reason: 'unrecoverable',
    });
    expect(history.appends).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('an unmount (the session disposed) aborts the pending edit and frees the claim', async () => {
    const { result, unmount } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    unmount();
    // The hook's own cleanup left the transferred claim alone; the owning session ends it.
    expect(isDocumentGestureOpen()).toBe(true);
    admission.dispose();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(rollbacks).toEqual(['session-disposed']);
    expect(await deliverResult()).toBeNull();
    expect(history.appends).toBe(0);
  });

  it('an old provider’s late release and teardown never free the claim of a newer provider’s edit', async () => {
    const oldAdmission = new EditAdmission({ readIdentity: () => live }, 'old-provider');
    const old = renderHook(() =>
      usePaintStroke({ imageSize: CANVAS_SIZE, containerRef, holdClaimOnCommit: true }, asyncTool(oldAdmission))
    );
    strokeToPointerUp(old.result);
    const oldPending = pending!;
    // The old provider's edit ends (the user cancels), and a newer provider starts its own.
    expect(cancelDocumentOperation()).toBe(true);
    old.unmount();

    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);
    expect(isDocumentOperationHeld()).toBe(true);

    // Everything the old provider can still do: release, abort, dispose, deliver a late result.
    oldPending.releaseClaim();
    oldPending.edit.abort();
    oldAdmission.dispose();
    expect(await oldPending.operation.commit(() => history.appends++)).toMatchObject({ status: 'aborted' });
    expect(isDocumentOperationHeld()).toBe(true);
    expect(history.appends).toBe(0);

    pending!.releaseClaim();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('an edit that already ended when the claim reaches it does not keep the document held', () => {
    const { result } = renderStroke({
      onMove: () => {},
      onCommit: (points) => {
        const edit = asyncTool().onCommit(points) as PendingStrokeEdit;
        // Superseded, cancelled or stale before the hook can hand it the claim.
        pending!.operation.abort('cancelled');
        return edit;
      },
    });

    strokeToPointerUp(result);

    expect(pending!.operation.state()).toBe('aborted');
    expect(isDocumentGestureOpen()).toBe(false);
    expect(rollbacks).toEqual(['cancelled']);
  });

  it('Cancel through the handle aborts once and is idempotent', () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);

    pending!.edit.abort();
    pending!.edit.abort();
    expect(rollbacks).toEqual(['cancelled']);
    expect(settled).toHaveLength(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a newer stroke in the same session supersedes the older edit, which cannot hold the claim', async () => {
    const { result } = renderStroke(asyncTool());
    strokeToPointerUp(result);
    const first = pending!;

    // Cancel frees the document; the user starts another stroke.
    expect(cancelDocumentOperation()).toBe(true);
    strokeToPointerUp(result);
    const second = pending!;

    expect(first.operation.state()).toBe('aborted');
    expect(second.operation.state()).toBe('preview');
    expect(isDocumentOperationHeld()).toBe(true);
    first.releaseClaim();
    expect(isDocumentOperationHeld()).toBe(true);
  });

  it('a tool that returns nothing, or a promise, has the claim released right after onCommit', () => {
    const returns: unknown[] = [undefined, Promise.resolve()];
    for (const value of returns) {
      const { result, unmount } = renderStroke({ onMove: () => {}, onCommit: () => value as undefined });
      strokeToPointerUp(result);
      expect(isDocumentGestureOpen()).toBe(false);
      unmount();
    }
  });

  it('an onCommit that throws releases the claim and rethrows', () => {
    const boom = new Error('tool failed');
    const { result } = renderStroke({
      onMove: () => {},
      onCommit: () => {
        throw boom;
      },
    });
    act(() => result.current.onPointerDown(createPointerDownEvent({ clientX: 1, clientY: 2, pointerId: 5 })));

    expect(() => result.current.onPointerUp(createPointerUpEvent({ clientX: 3, clientY: 4, pointerId: 5 }))).toThrow(
      boom
    );
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a claim reset during onCommit means no transfer: the edit is aborted, never adopted', () => {
    const adopt = vi.fn();
    const abort = vi.fn();
    const edit: PendingStrokeEdit = { abort, adopt };
    const { result } = renderStroke({
      onMove: () => {},
      onCommit: () => {
        resetDocumentGestures();
        return edit;
      },
    });

    strokeToPointerUp(result);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(adopt).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('an edit that cannot adopt its ticket does not leave the document held', () => {
    const { result } = renderStroke({
      onMove: () => {},
      onCommit: () => ({
        abort: () => {},
        adopt: () => {
          throw new Error('adopt failed');
        },
      }),
    });
    act(() => result.current.onPointerDown(createPointerDownEvent({ clientX: 1, clientY: 2, pointerId: 5 })));

    expect(() => result.current.onPointerUp(createPointerUpEvent({ clientX: 3, clientY: 4, pointerId: 5 }))).toThrow(
      'adopt failed'
    );
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('default mode is the synchronous contract: the claim is released BEFORE onCommit', () => {
    const observed: boolean[] = [];
    const { result } = renderStroke(
      {
        onMove: () => {},
        onCommit: () => {
          observed.push(isDocumentGestureOpen());
          return asyncTool().onCommit([]);
        },
      },
      false
    );
    strokeToPointerUp(result);

    expect(observed).toEqual([false]);
    // The returned edit is ignored in the default mode: the claim was already released.
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['a pending', true],
    ['a synchronous', false],
  ])('a claim replaced while %s commit runs is neither freed nor taken by the old stroke', (_, isPending) => {
    const successor: DocumentGestureReceiptSlot = { current: null };
    const { result } = renderStroke({
      onMove: () => {},
      onCommit: (points) => {
        const edit = isPending ? asyncTool().onCommit(points) : undefined;
        resetDocumentGestures();
        claimDocumentGesture('paint-stroke', 5, successor);
        return edit;
      },
    });
    strokeToPointerUp(result);

    expect(isDocumentOperationHeld()).toBe(false);
    expect(holdsDocumentGesture(successor.current)).toBe(true);
    expect(rollbacks).toHaveLength(isPending ? 1 : 0);
  });

  it('transferring needs the claim this stroke took: a foreign pointer cannot be transferred', () => {
    claimDocumentGesture('paint-stroke', 5);
    expect(transferDocumentGestureToOperation('paint-stroke', 6, { abort: () => {} })).toBeNull();
  });
});
