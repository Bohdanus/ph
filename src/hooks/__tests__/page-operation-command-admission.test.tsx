/**
 * While a semantic command (a History command) holds the page, in whichever state, every input route refuses what is not its own and
 * says so, BEFORE it commits or discards anything for a write that the Store would then refuse (PEWORK-1672, PEMSG-10978,
 * PEMSG-11124, and the design review of PEMSG-11245). Mounted Store, real page scope, real shortcut layer; the operation is taken on
 * the page directly because no command takes one yet. Not the gesture module's "held operation" (a pending asynchronous edit), which
 * has its own file.
 */
import { act, fireEvent, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useHistory } from '../../contexts/useHistory.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import {
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../contexts/open-physical-scope.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  refuseWhileDocumentGestureOpen,
  releaseDocumentGesture,
  resetDocumentGestures,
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
  const { setActiveLayer, applyCanvasSize, applyImageSize, convertBedrockLayer } = useLayers();
  const { undo } = useHistory();
  useKeyDownShortcut({
    key: 'z',
    mod: true,
    onKeyDown: () => {
      undoDispatched();
      void undo();
    },
  });
  return { store, dispatch, app, setActiveLayer, applyCanvasSize, applyImageSize, convertBedrockLayer };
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
        documentId: 'document-under-a-command',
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

/** The refusals that the page announced, with the reason each one was said as. */
function listen() {
  const told: Array<RefusalReason | undefined> = [];
  const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));
  return { told, stop };
}

function takeOperation(waiting: boolean) {
  const earlier = waiting ? openPhysicalScope().holdHeavy('background presentation', { optional: true }) : null;
  const result = openPhysicalScope().holdOperation('undo');
  if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
  expect(result.held.pending()).toBe(waiting);
  return {
    held: result.held,
    end() {
      result.held.release();
      earlier?.();
    },
  };
}

afterEach(() => {
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
  undoDispatched.mockClear();
  vi.restoreAllMocks();
});

describe.each([
  ['waiting for an earlier holder', true],
  ['holding the page', false],
] as const)('while a command is %s', (_label, waiting) => {
  it.each(['canvas size', 'image size', 'bedrock conversion'] as const)(
    'refuses the %s command, says so once, and leaves the document as it was',
    (command) => {
      const result = openDocument();
      const before = result.current.store;
      const operation = takeOperation(waiting);
      const { told, stop } = listen();

      act(() => {
        if (command === 'canvas size')
          expect(result.current.applyCanvasSize({ width: 2, height: 2 }, 'center')).toBe(false);
        else if (command === 'image size')
          expect(result.current.applyImageSize({ width: 2, height: 2 }, null)).toMatch(/could not be resized now/);
        else void result.current.convertBedrockLayer(left);
      });

      const after = result.current.store;
      expect({
        told: told.length,
        sameHistory: after.history === before.history,
        sameLayers: after.layers === before.layers,
      }).toEqual({
        told: 1,
        sameHistory: true,
        sameLayers: true,
      });
      stop();
      operation.end();
    }
  );

  it.each(['Undo shortcut', 'tool switch', 'layer selection'] as const)(
    'refuses %s, says so, and leaves the document, the draft and the tool as they were',
    (command) => {
      const result = openDocument();
      const before = result.current.store;
      const args = before.currentArgs.current;
      const operation = takeOperation(waiting);
      const { told, stop } = listen();

      act(() => {
        if (command === 'Undo shortcut') fireEvent.keyDown(document, { key: 'z', metaKey: true });
        else if (command === 'tool switch') expect(result.current.app.goToTool('pencil')).toBe(false);
        else result.current.setActiveLayer(right);
      });

      const after = result.current.store;
      expect({
        told: told.length,
        activeLayerId: after.activeLayerId,
        tool: after.toolName,
        sameHistory: after.history === before.history,
        cursor: after.historyIndex,
        sameArgs: after.currentArgs.current === args,
        undoDispatched: undoDispatched.mock.calls.length,
      }).toEqual({
        told: 1,
        activeLayerId: left,
        tool: 'draw',
        sameHistory: true,
        cursor: before.historyIndex,
        sameArgs: true,
        undoDispatched: 0,
      });
      stop();
      operation.end();
    }
  );

  it('refuses a stroke at its entry and says so, and takes none for a gesture that was never claimed', () => {
    const operation = takeOperation(waiting);
    const { told, stop } = listen();

    expect(claimDocumentGesture('paint-stroke', 1)).toBe(false);
    expect(isDocumentGestureOpen(), 'nothing is open: the stroke never previewed').toBe(false);
    expect(told).toHaveLength(1);

    operation.end();
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    releaseDocumentGesture('paint-stroke', 1);
    stop();
  });

  it('is what every input route asks: the question answers yes and says so', () => {
    const operation = takeOperation(waiting);
    const { told, stop } = listen();
    expect(refuseWhileDocumentGestureOpen()).toBe(true);
    expect(told).toHaveLength(1);
    operation.end();
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    stop();
  });

  it('is not Save-certifiable: a navigation counts as pending for as long as the command holds the page', () => {
    const result = openDocument();
    const { documentId, documentRevision, hasPendingHistoryReplayPresentation } = result.current.store;
    expect(hasPendingHistoryReplayPresentation(documentId, documentRevision)).toBe(false);
    const operation = takeOperation(waiting);
    expect(
      hasPendingHistoryReplayPresentation(documentId, documentRevision),
      'a Save, an autosave, a census wait'
    ).toBe(true);
    operation.end();
    expect(hasPendingHistoryReplayPresentation(documentId, documentRevision)).toBe(false);
  });
});

describe('what is not a command of the page', () => {
  it('leaves the other holders as they were: heavy work that is not an operation does not refuse a gesture at its entry', () => {
    const heavy = openPhysicalScope().holdHeavy('export');
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    releaseDocumentGesture('paint-stroke', 1);
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    heavy?.();
  });

  it('accepts a tool and layer choice from the same mounted commands when no command holds the page', () => {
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
});
