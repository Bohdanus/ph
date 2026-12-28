import { act, fireEvent, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useHistory } from '../../contexts/useHistory.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import {
  cancelDocumentOperation,
  claimDocumentGesture,
  readDocumentGesture,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../document-gesture.ts';
import { useApp } from '../useApp.ts';
import { KeyboardEventsProvider, useKeyDownShortcut } from '../useKeyboardEvents.tsx';

const left = 'layer-a';
const right = 'layer-b';
const frame = { x: 0, y: 0, width: 4, height: 4 };
const cropped = { ...frame, width: 3 };
const undoDispatched = vi.fn();

function Providers({ children }: PropsWithChildren) {
  return (
    <KeyboardEventsProvider>
      <StoreProvider>{children}</StoreProvider>
    </KeyboardEventsProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const { setActiveLayer } = useLayers();
  const { undo } = useHistory();
  useKeyDownShortcut({
    key: 'z',
    mod: true,
    onKeyDown: () => {
      undoDispatched();
      void undo();
    },
  });
  return { store, dispatch, app, setActiveLayer };
}

function openDocument() {
  const view = renderHook(useHarness, { wrapper: Providers });
  const layers = {
    [left]: createMockLayer({ id: left, pos: frame, order: 0 }),
    [right]: createMockLayer({ id: right, pos: frame, order: 1 }),
  };
  act(() => {
    view.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'document-with-pending-edit',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: left,
            documentSource: { layers, size: frame, frame },
          },
          {
            id: 'crop',
            actionName: SET_DOCUMENT_FRAME_ACTION,
            layerId: 'document',
            args: { previousFrame: frame, nextFrame: cropped },
          },
        ],
        historyIndex: 1,
        updates: {
          layers,
          hasImage: true,
          totalSize: cropped,
          documentFrame: cropped,
          activeLayerId: left,
          toolName: 'draw',
        },
      },
    });
  });
  return view.result;
}

function hold(pointerId: number) {
  const abort = vi.fn();
  expect(claimDocumentGesture('paint-stroke', pointerId)).toBe(true);
  const ticket = transferDocumentGestureToOperation('paint-stroke', pointerId, { abort });
  if (!ticket) throw new Error('Pending edit did not acquire the document gesture');
  return { abort, ticket };
}

afterEach(() => {
  resetDocumentGestures();
  undoDispatched.mockClear();
});

describe('command admission while an asynchronous edit still owns the gesture', () => {
  it.each(['Undo shortcut', 'tool switch', 'layer selection'] as const)(
    'refuses %s without targeting or cancelling the pending edit',
    (command) => {
      const result = openDocument();
      const before = result.current.store;
      expect(before.activeLayerId).toBe(left);
      expect(before.toolName).toBe('draw');
      expect(before.historyIndex).toBe(1);
      const args = before.currentArgs.current;
      const pending = hold(7);

      act(() => {
        if (command === 'Undo shortcut') fireEvent.keyDown(document, { key: 'z', metaKey: true });
        else if (command === 'tool switch') result.current.app.goToTool('pencil');
        else result.current.setActiveLayer(right);
      });

      const after = result.current.store;
      expect({
        aborted: pending.abort.mock.calls.length,
        owner: readDocumentGesture(),
        activeLayerId: after.activeLayerId,
        tool: after.toolName,
        sameHistory: after.history === before.history,
        cursor: after.historyIndex,
        sameArgs: after.currentArgs.current === args,
        undoDispatched: undoDispatched.mock.calls.length,
      }).toEqual({
        aborted: 0,
        owner: { kind: 'paint-stroke', pointerId: 7 },
        activeLayerId: left,
        tool: 'draw',
        sameHistory: true,
        cursor: before.historyIndex,
        sameArgs: true,
        undoDispatched: 0,
      });
    }
  );

  it('says so when a switch to another tool is refused, and says nothing for choosing the tool already active', () => {
    const result = openDocument();
    const current = result.current.store.toolName;
    const pending = hold(7);
    const told = vi.fn();
    const stop = subscribeHeldOperationRefusal(told);
    try {
      let chosen: boolean | undefined;
      act(() => {
        chosen = result.current.app.goToTool(current);
      });
      // Not a switch: not refused, not said, and the edit the user already asked for keeps running.
      expect(chosen).not.toBe(false);
      expect(told).not.toHaveBeenCalled();
      expect(pending.abort).not.toHaveBeenCalled();
      expect(readDocumentGesture()).toEqual({ kind: 'paint-stroke', pointerId: 7 });

      act(() => {
        chosen = result.current.app.goToTool('pencil');
      });
      expect(chosen).toBe(false);
      expect(told).toHaveBeenCalledTimes(1);
      expect(pending.abort).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('accepts a tool and layer choice from the same mounted commands when no edit is pending', () => {
    const result = openDocument();
    act(() => {
      result.current.app.goToTool('pencil');
    });
    act(() => {
      result.current.setActiveLayer(right);
    });
    expect(result.current.store.toolName).toBe('pencil');
    expect(result.current.store.activeLayerId).toBe(right);
  });

  it('releases the logical claim on explicit cancel and ignores a stale completion', () => {
    const result = openDocument();
    const before = result.current.store;
    const pending = hold(7);

    expect(cancelDocumentOperation()).toBe(true);
    expect(pending.abort).toHaveBeenCalledTimes(1);
    expect(readDocumentGesture()).toBeNull();
    expect(result.current.store.documentId).toBe(before.documentId);
    expect(result.current.store.history).toBe(before.history);

    const next = hold(8);
    releaseDocumentOperation(pending.ticket);
    expect(readDocumentGesture()).toEqual({ kind: 'paint-stroke', pointerId: 8 });
    expect(next.abort).not.toHaveBeenCalled();
    releaseDocumentOperation(next.ticket);
  });
});
