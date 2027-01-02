/**
 * PEWORK-2375: a Ruler event or frame effect of a render the Store has moved past changes no measuring line.
 *
 * The Store accepts another photo, another replacement of this one or a moved frame while the old tool area is still in the
 * DOM. The Store, the Workspace, the pointer hook and the measurement store are the real ones; only the tool arguments and
 * the viewport rectangle are controlled.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../../../contexts/WorkspaceContext.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createHistoryItem } from '../../../contexts/history-utils.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import type { RulerMeasurement } from '../../../tools/ruler.ts';
import {
  captureRulerMeasurement,
  resetRulerMeasurementForTest,
  restoreRulerMeasurement,
  rulerEpoch,
} from '../../../tools/ruler-measurement-store.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../../util/constants.ts';
import Ruler from '../../ToolbarsRight/Ruler/Ruler.tsx';
import { RulerToolArea } from '../RulerToolArea.tsx';

const mode = vi.hoisted(() => ({ toolName: 'ruler' }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: mode, getToolArgs: () => mode }),
}));

type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
type At = { x: number; y: number };

const SIZE = { width: 40, height: 30 };
const FRAME = documentFrameFromSize(SIZE);
const A = 'ruler-a';
const B = 'ruler-b';
const LINE_OF_B: RulerMeasurement = { start: { x: 28, y: 24 }, end: { x: 36, y: 28 } };
const B_KEY = JSON.stringify([B, FRAME.x, FRAME.y, FRAME.width, FRAME.height]);

function payload(id: string): Payload {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { ...SIZE, close: vi.fn() } as unknown as ImageBitmap,
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      selectionCleared: null,
    },
  };
}

let editor: { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
let owner: ReturnType<typeof useEditorWorkspace>;
/** Runs once in the next commit, after the area's layout work and before its passive effects. */
let beforePassiveEffects: (() => void) | null = null;

function Interrupt() {
  useLayoutEffect(() => {
    const run = beforePassiveEffects;
    beforePassiveEffects = null;
    run?.();
  });
  return null;
}

function Harness() {
  const [store, dispatch] = useStore();
  const workspace = useEditorWorkspace();
  useLayoutEffect(() => {
    editor = { store, dispatch };
    owner = workspace;
  });
  return (
    <>
      <RulerToolArea key={`${store.documentId}:${store.documentRevision}`} className="area" />
      <Ruler />
      <Interrupt />
    </>
  );
}

const live = () => editor.store.getCurrentState();
const shown = () => ({ line: captureRulerMeasurement(), epoch: rulerEpoch() });

const capture = vi.fn();
const release = vi.fn();
let view: ReturnType<typeof render>;
const area = () => view.container.querySelector('.area') as HTMLElement;

function mount() {
  view = render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) }));
  const viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, SIZE.width, SIZE.height);
  for (const [key, value] of [
    ['clientWidth', SIZE.width],
    ['clientHeight', SIZE.height],
    ['offsetWidth', SIZE.width],
    ['offsetHeight', SIZE.height],
  ] as const) {
    Object.defineProperty(viewport, key, { value });
  }
  editor.store.containerRef.current = viewport;
}

const at = (target: HTMLElement, type: 'pointerDown' | 'pointerMove' | 'pointerUp', point: At) =>
  fireEvent[type](target, {
    button: type === 'pointerMove' ? -1 : 0,
    buttons: type === 'pointerUp' ? 0 : 1,
    pointerId: 1,
    clientX: point.x,
    clientY: point.y,
  });
const drag = (target: HTMLElement, from: At, to: At) => {
  at(target, 'pointerDown', from);
  at(target, 'pointerMove', to);
  at(target, 'pointerUp', to);
};

/** Puts photo B on screen with its own line, as a workspace swap does. */
const restoreLineOfB = () => restoreRulerMeasurement({ measurement: LINE_OF_B, frameKey: B_KEY });

function replaceWith(id: string) {
  const before = live().documentRevision;
  editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id) });
  expect(live().documentRevision).toBeGreaterThan(before);
}

function moveFrame() {
  editor.dispatch({
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: { ...FRAME, x: 2 }, totalSize: SIZE },
      historyItem: createHistoryItem({
        layerId: 'background',
        actionName: RENAME_LAYER_ACTION,
        args: { layerName: 'moved' },
      }),
    },
  });
  expect(live().documentFrame.x).toBe(2);
}

beforeEach(() => {
  resetRulerMeasurementForTest();
  viewStateRef.current = DEFAULT_VIEW_STATE;
  beforePassiveEffects = null;
  capture.mockReset();
  release.mockReset();
  Object.assign(HTMLElement.prototype, { setPointerCapture: capture, releasePointerCapture: release });
});

afterEach(() => {
  cleanup();
  resetRulerMeasurementForTest();
  viewStateRef.current = DEFAULT_VIEW_STATE;
  getAssetRegistry().disposeDocument(A);
  getAssetRegistry().disposeDocument(B);
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
  Reflect.deleteProperty(HTMLElement.prototype, 'releasePointerCapture');
});

describe('a press on the old area after another photo was accepted', () => {
  it('leaves the restored line of photo B alone and B then draws', () => {
    mount();
    const old = area();
    act(() => {
      expect(owner.addPhoto({ label: 'b.png', payload: payload(B) })).toMatchObject({ ok: true });
      restoreLineOfB();
      expect(old.isConnected).toBe(true);
      const before = shown();
      capture.mockClear();
      drag(old, { x: 4, y: 6 }, { x: 12, y: 9 });
      expect(shown()).toEqual(before);
      expect(capture).not.toHaveBeenCalled();
    });

    expect(old.isConnected).toBe(false);
    expect(captureRulerMeasurement()).toEqual({ measurement: LINE_OF_B, frameKey: B_KEY });
    drag(area(), { x: 4, y: 6 }, { x: 12, y: 9 });
    expect(captureRulerMeasurement().measurement).toEqual({ start: { x: 4, y: 6 }, end: { x: 12, y: 9 } });
  });

  it('asks again after pointer capture, and gives the capture back', () => {
    mount();
    const old = area();
    let before: ReturnType<typeof shown> | undefined;
    capture.mockImplementationOnce(() => {
      replaceWith(B);
      restoreLineOfB();
      before = shown();
    });
    act(() => {
      at(old, 'pointerDown', { x: 4, y: 6 });
      expect(shown()).toEqual(before);
      expect(release).toHaveBeenCalledWith(1);
    });
    expect(captureRulerMeasurement().measurement).toEqual(LINE_OF_B);
  });
});

const CHANGES = [
  ['another photo', () => replaceWith(B)],
  ['a replacement of the same photo', () => replaceWith(A)],
  ['a moved frame', moveFrame],
] as const;

const ENDS = [
  ['a move', (old: HTMLElement) => void at(old, 'pointerMove', { x: 20, y: 20 })],
  ['a release', (old: HTMLElement) => void at(old, 'pointerUp', { x: 20, y: 20 })],
  ['a release outside the picture', (old: HTMLElement) => void at(old, 'pointerUp', { x: 90, y: 90 })],
  ['a pointer cancel', (old: HTMLElement) => void fireEvent.pointerCancel(old, { pointerId: 1 })],
  ['a lost capture', (old: HTMLElement) => void fireEvent.lostPointerCapture(old, { pointerId: 1, buttons: 0 })],
  ['Escape', () => void fireEvent.keyDown(window, { key: 'Escape' })],
  ['leaving the tool', () => view.unmount()],
] as const;

describe.each(CHANGES)('a drag held on photo A when the Store accepts %s', (_change, accept) => {
  it.each(ENDS)('writes nothing on %s', (_end, end) => {
    mount();
    drag(area(), { x: 28, y: 24 }, { x: 36, y: 28 });
    const old = area();
    at(old, 'pointerDown', { x: 4, y: 6 });
    // Held outside the picture, so that an end which is still served clears the line and shows.
    at(old, 'pointerMove', { x: 90, y: 90 });
    act(() => {
      accept();
      const before = shown();
      expect(before.line.measurement).toEqual({ start: { x: 4, y: 6 }, end: { x: 90, y: 90 } });
      end(old);
      expect(shown()).toEqual(before);
    });
  });
});

describe('a frame effect of a render the Store has moved past', () => {
  it('does not drop the line of the accepted photo', () => {
    mount();
    act(() => {
      beforePassiveEffects = () => {
        replaceWith(B);
        restoreLineOfB();
      };
      moveFrame();
    });
    expect(live().documentId).toBe(B);
    expect(captureRulerMeasurement()).toEqual({ measurement: LINE_OF_B, frameKey: B_KEY });
  });
});

describe('Clear pressed while a drag is held', () => {
  it.each(ENDS)('keeps the line removed on %s', (_end, end) => {
    mount();
    drag(area(), { x: 28, y: 24 }, { x: 36, y: 28 });
    const old = area();
    at(old, 'pointerDown', { x: 4, y: 6 });
    at(old, 'pointerMove', { x: 12, y: 9 });

    fireEvent.click(view.getByTestId('ruler-clear'));
    expect(captureRulerMeasurement().measurement).toBeNull();
    end(old);

    expect(captureRulerMeasurement().measurement).toBeNull();
  });

  it('lets the next press draw', () => {
    mount();
    at(area(), 'pointerDown', { x: 4, y: 6 });
    fireEvent.click(view.getByTestId('ruler-clear'));
    at(area(), 'pointerUp', { x: 12, y: 9 });

    drag(area(), { x: 4, y: 6 }, { x: 12, y: 9 });

    expect(captureRulerMeasurement().measurement).toEqual({ start: { x: 4, y: 6 }, end: { x: 12, y: 9 } });
  });
});
