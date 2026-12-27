/**
 * The Quick Selection stroke's reservation on the shared workspace ledger, driven through the mounted tool.
 *
 * The store, the workspace (a dirty photo parked beside the active one), history, the pointer hook, the tool, the
 * algorithm and the ledger are real; the document canvas is a double that hands back two flat colour halves. The model
 * is stated from outside the component: a stroke asks the ledger once, before the first pixel is read, for what the
 * admission figure says; a refusal leaves the ledger, the document and the tool as they were; and whatever way the
 * stroke ends (commit, cancel, lost capture, a switch of photo, unmount, a throw) the charge is back and nothing is
 * given back twice.
 */
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toolArgs = vi.hoisted(() => ({
  current: {
    size: 4,
    tolerance: 0,
    mode: 'add' as 'add' | 'subtract',
    alpha: 1,
    toolName: 'quick-selection' as const,
  },
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: () => toolArgs.current }),
}));

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { quickSelectionWorkingSetBytes } from '../../../contexts/quick-selection-admission.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import { getActiveSelection } from '../../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { QuickSelectionToolArea } from '../QuickSelectionToolArea.tsx';

let SIZE = { width: 40, height: 30 };
/** What the parked photo is taken to hold. */
const PARKED = 1000;

function payloadFor(documentId: string, dirty: boolean): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(SIZE);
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
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: frame,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: dirty,
      selections: [],
      activeSelectionId: null,
    },
  };
}

/** The left half blue, the right half red. */
function halves(): ImageData {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let pixel = 0; pixel < SIZE.width * SIZE.height; pixel += 1) {
    data.set(pixel % SIZE.width < SIZE.width / 2 ? [0, 0, 255, 255] : [255, 0, 0, 255], pixel * 4);
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as ImageData;
}

/** Everything the canvas was asked for, in order, with the ledger's own requests among them. */
let order: string[] = [];
const getImageData = vi.fn(() => {
  order.push('getImageData');
  return halves();
});
const getContext = vi.fn(() => {
  order.push('getContext');
  return { getImageData };
});
const overlay = new Proxy({} as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
}) as unknown as CanvasRenderingContext2D;
const overlayRef = { current: overlay };

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    owner: useEditorWorkspace(),
    status: useCommandStatus(),
  };
}
const probe: {
  current: (ReturnType<typeof useEditor> & { hideTool(): void }) | null;
} = { current: null };
const editor = () => probe.current!;
const live = () => editor().store.getCurrentState();

/** The tool stays mounted for either photo unless the test hides it, so a switch of photo reaches the tool itself. */
function Harness() {
  const value = useEditor();
  const [shown, setShown] = useState(true);
  useLayoutEffect(() => {
    probe.current = { ...value, hideTool: () => setShown(false) };
  });
  return shown ? <QuickSelectionToolArea className="area" overlayCtxRef={overlayRef} /> : null;
}

let toolArea: HTMLElement;
let parkedSession: string;

/** A dirty photo A parked, photo B active with the tool on it. */
function mount() {
  const view = render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => {
    editor().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: payloadFor('quick-a', true),
    });
  });
  act(() => {
    expect(
      editor().owner.addPhoto({
        label: 'b.png',
        payload: payloadFor('quick-b', false),
      }).ok
    ).toBe(true);
  });
  parkedSession = editor()
    .owner.workspace.getSnapshot()
    .sessions.find((session) => session.data.documentId === 'quick-a')!.id;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE.width;
  canvas.height = SIZE.height;
  Object.assign(canvas, { getContext });
  const container = document.createElement('div');
  container.getBoundingClientRect = () => ({ left: 0, top: 0, x: 0, y: 0, ...SIZE }) as DOMRect;
  Object.defineProperties(container, {
    clientWidth: { value: SIZE.width },
    clientHeight: { value: SIZE.height },
    offsetWidth: { value: SIZE.width },
    offsetHeight: { value: SIZE.height },
  });
  editor().store.canvasRef.current = canvas;
  (editor().store.containerRef as { current: HTMLDivElement | null }).current = container;
  toolArea = view.container.querySelector('.area')!;
  // jsdom has no pointer capture, and the pointer hook refuses a press it cannot capture.
  Object.assign(toolArea, {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
  });
  return view;
}

type Modifiers = { shiftKey?: boolean; altKey?: boolean };
const down = (x: number, keys: Modifiers = {}, pointerId = 1) =>
  fireEvent.pointerDown(toolArea, {
    button: 0,
    pointerId,
    clientX: x,
    clientY: 15,
    ...keys,
  });
const move = (x: number, keys: Modifiers = {}, pointerId = 1) =>
  fireEvent.pointerMove(toolArea, {
    pointerId,
    clientX: x,
    clientY: 15,
    ...keys,
  });
const up = (x: number, keys: Modifiers = {}, pointerId = 1) =>
  fireEvent.pointerUp(toolArea, {
    button: 0,
    pointerId,
    clientX: x,
    clientY: 15,
    ...keys,
  });
const stroke = (x: number) => {
  down(x);
  up(x);
};

const activeSelection = () => getActiveSelection(live().selections, live().activeSelectionId);
const geometry = () => {
  const selection = activeSelection();
  return (
    selection && {
      pos: selection.pos,
      points: selection.points,
      rasterMask: selection.rasterMask,
    }
  );
};
const need = () =>
  quickSelectionWorkingSetBytes(SIZE, {
    hiDpiReadback: false,
    baseSelection: activeSelection() ?? null,
  });
/** A starting selection with `count` points, which is what makes holding it the most a small stroke needs. */
const outline = (count: number): Selection => ({
  id: 'heavy',
  isActive: true,
  pos: { x: 0, y: 0, width: SIZE.width, height: SIZE.height },
  points: [
    Array.from({ length: count }, (_, index) => ({
      x: SIZE.width / 2 + SIZE.width * 0.4 * Math.cos((2 * Math.PI * index) / count),
      y: SIZE.height / 2 + SIZE.height * 0.4 * Math.sin((2 * Math.PI * index) / count),
    })),
  ],
});
const documentState = () => ({
  history: live().history.map((entry) => entry.id),
  historyIndex: live().historyIndex,
  selections: live().selections,
  draft: live().selectionDraft,
  dirty: live().hasUnsavedChanges,
});

const drains: (() => void)[] = [];
function hold(ledger: WorkspaceMemoryLedger, bytes: number) {
  const held = ledger.tryReserve(bytes);
  if (!held.ok) throw new Error('the pressure did not fit');
  const drain = () => {
    if (held.reservation.state === 'pending') held.reservation.fail();
  };
  drains.push(drain);
  return drain;
}
/** A ledger with the parked photo's bytes held and exactly `room` left over. */
function installLedger(room: number) {
  const ledger = new WorkspaceMemoryLedger(PARKED + room);
  setExportMemoryPolicy({
    ledger,
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  });
  hold(ledger, PARKED);
  return ledger;
}
const charged = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return unmaterializedBytes + headroomBytes - PARKED;
};
/** The reservations a ledger granted, so a test can see how often each was settled. */
function watchGrants(ledger: WorkspaceMemoryLedger) {
  const grants: { bytes: number; fail: ReturnType<typeof vi.fn> }[] = [];
  const original = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...args: Parameters<typeof original>) => {
    order.push('reserve');
    const result = original(...args);
    if (result.ok && args[0] !== undefined && args[0] !== PARKED) {
      const fail = vi.fn(result.reservation.fail.bind(result.reservation));
      result.reservation.fail = fail as typeof result.reservation.fail;
      grants.push({ bytes: (args[0] ?? 0) + (args[1] ?? 0), fail });
    }
    return result;
  });
  return grants;
}

beforeEach(() => {
  SIZE = { width: 40, height: 30 };
  order = [];
  resetDocumentGestures();
  clearCommandStatus();
  toolArgs.current = {
    size: 4,
    tolerance: 0,
    mode: 'add',
    alpha: 1,
    toolName: 'quick-selection',
  };
  getImageData.mockClear();
  getContext.mockClear();
  // Previews are left queued: no case here is about the overlay.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  resetDocumentGestures();
  vi.restoreAllMocks();
});

describe('the stroke asks the ledger first, once, for the figure', () => {
  it('reserves before the canvas is asked for its context or its pixels, and settles the grant once', () => {
    mount();
    const ledger = installLedger(need() * 2);
    const grants = watchGrants(ledger);

    stroke(5);

    // The ledger is asked before the first thing the canvas hears of the stroke.
    expect(order.slice(0, 3)).toEqual(['reserve', 'getContext', 'getImageData']);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.bytes).toBe(
      quickSelectionWorkingSetBytes(SIZE, {
        hiDpiReadback: false,
        baseSelection: null,
      })
    );
    expect(grants[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('bills the stroke as headroom, as the other admissions do, and leaves what the parked photo holds where it was', () => {
    mount();
    const ledger = installLedger(need() * 2);
    const grants = watchGrants(ledger);

    down(5);

    const { headroomBytes, unmaterializedBytes } = ledger.snapshot();
    expect(headroomBytes).toBe(grants[0]!.bytes);
    expect(unmaterializedBytes).toBe(PARKED);
    up(5);
    expect(charged(ledger)).toBe(0);
  });

  it('counts the selection the stroke starts from when holding it is the most the stroke needs, to the byte', () => {
    mount();
    const args = (baseSelection: Selection | null) => ({
      hiDpiReadback: false,
      baseSelection,
    });
    const plain = quickSelectionWorkingSetBytes(SIZE, args(null));
    let selection = outline(4096);
    while (quickSelectionWorkingSetBytes(SIZE, args(selection)) <= plain) {
      if (selection.points[0]!.length > 2 ** 20)
        throw new Error('no selection made the starting mask the largest phase');
      selection = outline(selection.points[0]!.length * 2);
    }
    const withSelection = quickSelectionWorkingSetBytes(SIZE, args(selection));
    act(() => {
      editor().dispatch({ type: 'SET_SELECTIONS', payload: [selection] });
    });
    expect(activeSelection()?.id).toBe('heavy');

    // One byte short of what holding the selection costs is refused, though the stroke without it would fit.
    const short = installLedger(withSelection - 1);
    const refused = watchGrants(short);
    down(5);
    expect(refused).toHaveLength(0);
    expect(getContext).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(charged(short)).toBe(0);
    for (const drain of drains.splice(0)) drain();
    setExportMemoryPolicy(null);

    const exact = installLedger(withSelection);
    const granted = watchGrants(exact);
    down(5);
    expect(granted).toHaveLength(1);
    expect(granted[0]!.bytes).toBe(withSelection);
    expect(granted[0]!.bytes).toBeGreaterThan(plain);
    up(5);
    expect(granted[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(exact)).toBe(0);
  });

  it('asks again for the next stroke, over the selection the first one made, and settles each once', () => {
    mount();
    const ledger = installLedger(need() * 4);
    const grants = watchGrants(ledger);

    stroke(5);
    const firstBytes = grants[0]!.bytes;
    stroke(30);

    expect(grants).toHaveLength(2);
    // The second stroke starts from a selection, which the figure counts, so it is not smaller.
    expect(grants[1]!.bytes).toBeGreaterThanOrEqual(firstBytes);
    expect(grants.map((grant) => grant.fail.mock.calls.length)).toEqual([1, 1]);
    expect(charged(ledger)).toBe(0);
  });

  it('does not ask while another gesture owns the document, and a second press during a stroke asks for nothing more', () => {
    mount();
    const ledger = installLedger(need() * 4);
    const grants = watchGrants(ledger);

    claimDocumentGesture('paint-stroke', 9);
    down(5);
    expect(grants).toHaveLength(0);
    expect(charged(ledger)).toBe(0);
    expect(getContext).not.toHaveBeenCalled();
    releaseDocumentGesture('paint-stroke', 9);

    down(5);
    expect(grants).toHaveLength(1);
    expect(charged(ledger)).toBe(grants[0]!.bytes);
    // Another finger, and the same finger again: the stroke in progress is the only one.
    down(30, {}, 2);
    down(30, {}, 1);
    expect(grants).toHaveLength(1);
    expect(charged(ledger)).toBe(grants[0]!.bytes);
    expect(isDocumentGestureOpen()).toBe(true);

    up(5);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
  });
});

describe('the charge is back however the stroke ends', () => {
  it('when the document is replaced under a stroke that is still on screen, with nothing left for a stale release', () => {
    mount();
    const ledger = installLedger(need() * 10);
    const grants = watchGrants(ledger);

    down(5);
    expect(charged(ledger)).toBe(grants[0]!.bytes);
    expect(isDocumentGestureOpen()).toBe(true);

    act(() => {
      editor().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: payloadFor('quick-c', false),
      });
    });

    expect(live().documentId).toBe('quick-c');
    expect(grants).toHaveLength(1);
    expect(grants[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live().selectionDraft).toEqual({ status: 'idle' });
    expect(live().history).toHaveLength(1);
    // The tool is still there for the new document, and its next stroke asks afresh.
    stroke(5);
    expect(grants).toHaveLength(2);
    expect(charged(ledger)).toBe(0);
  });

  it.each([
    ['the capture is lost', () => fireEvent.lostPointerCapture(toolArea, { pointerId: 1 })],
    ['the tool is unmounted', () => act(() => editor().hideTool())],
  ])('when %s mid-stroke: the charge is back once and the gesture is closed', (_name, end) => {
    mount();
    const ledger = installLedger(need() * 10);
    const grants = watchGrants(ledger);

    down(5);
    move(12);
    expect(charged(ledger)).toBe(grants[0]!.bytes);
    expect(isDocumentGestureOpen()).toBe(true);

    end();

    expect(grants).toHaveLength(1);
    expect(grants[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live().selectionDraft).toEqual({ status: 'idle' });
  });

  it('when the canvas gives no context after the grant: nothing is read, nothing is held, and the next stroke works', () => {
    mount();
    const ledger = installLedger(need() * 10);
    const grants = watchGrants(ledger);
    getContext.mockImplementationOnce(() => {
      order.push('getContext');
      return null as never;
    });

    down(5);

    expect(order).toEqual(['reserve', 'getContext']);
    expect(getImageData).not.toHaveBeenCalled();
    expect(grants).toHaveLength(1);
    expect(grants[0]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live().selectionDraft).toEqual({ status: 'idle' });
    expect(live().history).toHaveLength(1);

    stroke(5);
    expect(grants).toHaveLength(2);
    expect(grants[1]!.fail).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(live().selections).toHaveLength(1);
  });

  it('is not interrupted by a request to switch photo, which the editor refuses while the stroke holds the document', async () => {
    mount();
    const ledger = installLedger(need() * 10);
    const grants = watchGrants(ledger);

    down(5);
    const outcome = await editor().owner.workspace.switchTo(parkedSession);

    expect(outcome.ok).toBe(false);
    expect(live().documentId).toBe('quick-b');
    expect(charged(ledger)).toBe(grants[0]!.bytes);
    up(5);
    expect(charged(ledger)).toBe(0);
  });

  it('on pointer cancel after moves, and a fresh stroke then works under the same ledger', () => {
    mount();
    const ledger = installLedger(need());
    const before = documentState();

    down(5);
    move(10);
    move(30);
    fireEvent.pointerCancel(toolArea, { pointerId: 1 });

    expect(charged(ledger)).toBe(0);
    expect(documentState()).toEqual(before);

    stroke(30);
    expect(live().history).toHaveLength(before.history.length + 1);
    expect(charged(ledger)).toBe(0);
  });

  it('when a later preview frame fails, and nothing is settled twice', () => {
    mount();
    const ledger = installLedger(need());
    const grants = watchGrants(ledger);
    const frames: FrameRequestCallback[] = [];
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => frames.push(callback));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const record = overlay as unknown as Record<string, unknown>;
    record.beginPath = vi.fn(() => {
      throw new Error('overlay refused');
    });
    try {
      down(5);
      expect(charged(ledger)).toBe(grants[0]!.bytes);
      act(() => frames.splice(0).forEach((frame) => frame(0)));
    } finally {
      delete record.beginPath;
    }

    expect(grants[0]!.fail.mock.calls.length).toBe(1);
    expect(charged(ledger)).toBe(0);
    expect(isDocumentGestureOpen()).toBe(false);
  });
});

describe('a refused stroke leaves everything as it found it', () => {
  it('whatever the ledger holds, the same stroke is then admitted when it fits, with the same pixels as without a ledger', () => {
    const SEEDS = Number(process.env.QUICK_SELECTION_COMPONENT_SEEDS ?? 14);
    const rng = (seed: number) => () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) | 0;
      return ((seed >>> 0) % 1_000_003) / 1_000_003;
    };
    const ran = { refused: 0, admitted: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = rng(seed);
      SIZE = {
        width: 4 + Math.floor(random() * 56),
        height: 3 + Math.floor(random() * 40),
      };
      toolArgs.current = {
        ...toolArgs.current,
        tolerance: random() < 0.5 ? 0 : 40,
        size: 1 + Math.floor(random() * 6),
        mode: 'add',
      };
      const x = Math.floor(random() * SIZE.width);

      // Without a ledger.
      const bare = mount();
      stroke(x);
      const ungated = geometry();
      bare.unmount();
      cleanup();

      // With one that is one byte short, then with room to spare.
      mount();
      const bytes = need();
      const ledger = installLedger(bytes - 1);
      const before = documentState();
      const ledgerBefore = ledger.snapshot();
      getContext.mockClear();

      stroke(x);
      expect(getContext, `seed ${seed}`).not.toHaveBeenCalled();
      expect(documentState(), `seed ${seed}`).toEqual(before);
      expect(ledger.snapshot(), `seed ${seed}`).toEqual(ledgerBefore);
      expect(editor().status?.refusal.code, `seed ${seed}`).toBe('over-memory-budget');
      expect(isDocumentGestureOpen(), `seed ${seed}`).toBe(false);
      ran.refused += 1;

      // The same stroke under an exact fit: admitted, and it selects what the ungated one did.
      for (const drain of drains.splice(0)) drain();
      setExportMemoryPolicy(null);
      const fitting = installLedger(bytes);
      stroke(x);
      expect(editor().status, `seed ${seed}`).toBeNull();
      expect(geometry(), `seed ${seed}`).toEqual(ungated);
      expect(charged(fitting), `seed ${seed}`).toBe(0);
      ran.admitted += 1;

      cleanup();
      for (const drain of drains.splice(0)) drain();
      setExportMemoryPolicy(null);
    }
    expect(ran).toEqual({ refused: SEEDS, admitted: SEEDS });
  });
});
