/**
 * PEWORK-1482: a Quick Selection stroke is admitted by the shared workspace ledger before it reads or allocates.
 *
 * The store, the workspace (with a dirty photo parked beside the active one), history, the pointer hook, the tool, the
 * algorithm and the ledger are real. The document canvas is a double that hands back two flat colour halves.
 */
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probes = vi.hoisted(() => ({
  accumulator: vi.fn(),
  rasterize: vi.fn(),
  polygon: vi.fn(),
  append: vi.fn(),
}));
vi.mock('../../../tools/quickSelection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/quickSelection.ts')>();
  return {
    ...actual,
    createQuickSelectionAccumulatorFromOwnedMask: (
      ...args: Parameters<typeof actual.createQuickSelectionAccumulatorFromOwnedMask>
    ) => {
      probes.accumulator();
      return actual.createQuickSelectionAccumulatorFromOwnedMask(...args);
    },
    rasterizeSelectionState: (...args: Parameters<typeof actual.rasterizeSelectionState>) => {
      probes.rasterize();
      return actual.rasterizeSelectionState(...args);
    },
    createQuickSelectionPolygon: (...args: Parameters<typeof actual.createQuickSelectionPolygon>) => {
      probes.polygon();
      return actual.createQuickSelectionPolygon(...args);
    },
  };
});
vi.mock('../../../contexts/history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/history-timeline.ts')>();
  return {
    ...actual,
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      probes.append();
      return actual.updateHistoryTimeline(...args);
    },
  };
});

const toolArgs = vi.hoisted(() => ({
  current: { size: 4, tolerance: 0, mode: 'add' as 'add' | 'subtract', alpha: 1, toolName: 'quick-selection' as const },
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: () => toolArgs.current }),
}));

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { openPhysicalScope, pageView } from '../../../contexts/open-physical-scope.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { quickSelectionWorkingSetBytes } from '../../../contexts/quick-selection-admission.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { getActiveSelection } from '../../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { QuickSelectionToolArea } from '../QuickSelectionToolArea.tsx';

const SIZE = { width: 40, height: 30 };
const FRAME = documentFrameFromSize(SIZE);
/** What the parked photo is taken to hold. */
const PARKED = 1000;

function payloadFor(documentId: string, dirty: boolean): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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
      hasUnsavedChanges: dirty,
      selections: [],
      activeSelectionId: null,
    },
  };
}

/** A traced outline stands one pixel outside its region. */
const outline = (x: number, width: number) => ({ x: x - 1, y: -1, width: width + 2, height: SIZE.height + 2 });

/** The left half blue, the right half red. */
function halves(): ImageData {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let pixel = 0; pixel < SIZE.width * SIZE.height; pixel += 1) {
    data.set(pixel % SIZE.width < SIZE.width / 2 ? [0, 0, 255, 255] : [255, 0, 0, 255], pixel * 4);
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as ImageData;
}

const getImageData = vi.fn(halves);
const getContext = vi.fn(() => ({ getImageData }));
const overlay = new Proxy({} as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
}) as unknown as CanvasRenderingContext2D;
const overlayRef = { current: overlay };

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, history: useHistory(), owner: useEditorWorkspace(), status: useCommandStatus() };
}
const probe: { current: (ReturnType<typeof useEditor> & { hideTool(): void }) | null } = { current: null };
const editor = () => probe.current!;
const live = () => editor().store.getCurrentState();

function Harness() {
  const value = useEditor();
  const [shown, setShown] = useState(true);
  useLayoutEffect(() => {
    probe.current = { ...value, hideTool: () => setShown(false) };
  });
  return shown && value.store.documentId === 'quick-b' ? (
    <QuickSelectionToolArea className="area" overlayCtxRef={overlayRef} />
  ) : null;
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
    editor().dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('quick-a', true) });
  });
  act(() => {
    expect(editor().owner.addPhoto({ label: 'b.png', payload: payloadFor('quick-b', false) }).ok).toBe(true);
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
  Object.assign(toolArea, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  return view;
}

type Modifiers = { shiftKey?: boolean; altKey?: boolean };
const down = (x: number, keys: Modifiers = {}) =>
  fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: 15, ...keys });
const move = (x: number, keys: Modifiers = {}) =>
  fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: x, clientY: 15, ...keys });
const up = (x: number, keys: Modifiers = {}) =>
  fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: 15, ...keys });
const stroke = (x: number) => {
  down(x);
  up(x);
};

/** Undo or redo without the canvas double, which a replay cannot draw on. */
async function replay(step: 'undo' | 'redo') {
  const canvasRef = editor().store.canvasRef;
  const canvas = canvasRef.current;
  canvasRef.current = null;
  await act(async () => {
    await editor().history[step]();
  });
  canvasRef.current = canvas;
}

const activeSelection = () => getActiveSelection(live().selections, live().activeSelectionId);
const geometry = () => {
  const selection = activeSelection();
  return selection && { pos: selection.pos, points: selection.points, rasterMask: selection.rasterMask };
};
const need = () =>
  quickSelectionWorkingSetBytes(SIZE, { hiDpiReadback: false, baseSelection: activeSelection() ?? null });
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
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  hold(ledger, PARKED);
  return ledger;
}
const charged = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return unmaterializedBytes + headroomBytes - PARKED;
};

beforeEach(() => {
  resetDocumentGestures();
  clearCommandStatus();
  toolArgs.current = { size: 4, tolerance: 0, mode: 'add', alpha: 1, toolName: 'quick-selection' };
  getImageData.mockReset().mockImplementation(halves);
  getContext.mockClear();
  for (const spy of Object.values(probes)) spy.mockReset();
  // Previews are left queued: no case here is about the overlay.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

describe('Quick Selection is admitted before it reads or allocates (PEWORK-1482)', () => {
  it('refuses one byte over, then makes the same stroke under an exact fit, with undo and redo', async () => {
    mount();
    const ledger = installLedger(need());
    const drain = hold(ledger, 1);
    const before = documentState();

    stroke(5);
    expect(getContext).not.toHaveBeenCalled();
    expect(getImageData).not.toHaveBeenCalled();
    expect(probes.accumulator).not.toHaveBeenCalled();
    expect(documentState()).toEqual(before);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(editor().status?.refusal.code).toBe('over-memory-budget');
    expect(charged(ledger)).toBe(1);

    drain();
    stroke(5);
    expect(editor().status).toBeNull();
    expect(live().history).toHaveLength(before.history.length + 1);
    expect(activeSelection()!.pos).toEqual(outline(0, 20));
    expect(charged(ledger)).toBe(0);
    const committed = geometry();

    await replay('undo');
    expect(activeSelection()).toBeFalsy();
    await replay('redo');
    expect(geometry()).toEqual(committed);

    // The switch holds display memory until it has painted, so it needs real frames.
    vi.mocked(window.requestAnimationFrame).mockRestore();
    drains.splice(0).forEach((release) => release());
    setExportMemoryPolicy(null);
    await act(async () => {
      await editor().owner.workspace.switchTo(parkedSession);
    });
    expect(live().documentId).toBe('quick-a');
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('holds the charge until the history append has returned', () => {
    mount();
    const ledger = installLedger(need());
    const seen: number[] = [];
    probes.append.mockImplementation(() => seen.push(charged(ledger)));
    const bytes = need();

    down(5);
    expect(charged(ledger)).toBe(bytes);
    up(5);

    // The first call is the commit's own; later ones are the store replaying it.
    expect(seen[0]).toBe(bytes);
    expect(charged(ledger)).toBe(0);
  });

  it('selects the same pixels as without a ledger', async () => {
    mount();
    stroke(30);
    const ungated = geometry();
    expect(ungated?.pos).toEqual(outline(20, 20));
    await replay('undo');
    expect(activeSelection()).toBeFalsy();

    const ledger = installLedger(need());
    stroke(30);
    expect(geometry()).toEqual(ungated);
    expect(charged(ledger)).toBe(0);
  });

  it('asks once for a stroke that reverses its mode over a selection', () => {
    mount();
    stroke(5);
    const bytes = need();
    const ledger = installLedger(bytes);
    const asked = vi.spyOn(ledger, 'tryReserve');
    toolArgs.current.mode = 'subtract';

    down(5);
    move(30, { shiftKey: true });
    move(5, { altKey: true });
    move(30, { shiftKey: true });
    expect(charged(ledger)).toBe(bytes);
    up(30, { shiftKey: true });

    expect(asked).toHaveBeenCalledTimes(1);
    expect(activeSelection()!.pos).toEqual(outline(0, 40));
    expect(charged(ledger)).toBe(0);
  });

  it('refuses over a selection before rasterizing it', () => {
    mount();
    stroke(5);
    installLedger(need() - 1);
    probes.rasterize.mockClear();
    const before = documentState();

    stroke(30);

    expect(probes.rasterize).not.toHaveBeenCalled();
    expect(documentState()).toEqual(before);
    expect(editor().status?.refusal.code).toBe('over-memory-budget');
  });

  it.each([
    ['pointer cancel', () => fireEvent.pointerCancel(toolArea, { pointerId: 1 })],
    ['lost capture', () => fireEvent.lostPointerCapture(toolArea, { pointerId: 1 })],
    ['unmount', () => act(() => editor().hideTool())],
  ])('gives the charge back on %s', (_name, end) => {
    mount();
    const ledger = installLedger(need());
    const before = documentState();
    down(5);
    expect(charged(ledger)).toBe(need());

    end();

    expect(charged(ledger)).toBe(0);
    expect(documentState()).toEqual(before);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    [
      'readback',
      () =>
        getImageData.mockImplementationOnce(() => {
          throw new Error('readback failed');
        }),
    ],
    [
      'first mask',
      () =>
        probes.accumulator.mockImplementationOnce(() => {
          throw new Error('allocation failed');
        }),
    ],
    [
      'final trace',
      () =>
        probes.polygon.mockImplementationOnce(() => {
          throw new Error('trace failed');
        }),
    ],
    [
      'history append',
      () =>
        probes.append.mockImplementation(() => {
          throw new Error('append failed');
        }),
    ],
  ])('gives the charge back when the %s throws, and the next stroke works', (_name, arm) => {
    mount();
    const ledger = installLedger(need());
    const before = documentState();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    arm();

    stroke(5);
    expect(charged(ledger)).toBe(0);
    expect(documentState()).toEqual(before);

    probes.append.mockReset();
    stroke(5);
    expect(live().history).toHaveLength(before.history.length + 1);
    expect(charged(ledger)).toBe(0);
  });
});

describe('the page a stroke needs', () => {
  /** What a stroke makes before it can select anything. */
  const nothingStarted = (before: ReturnType<typeof documentState>) => {
    expect(getImageData).not.toHaveBeenCalled();
    expect(probes.accumulator).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(documentState()).toEqual(before);
    expect(editor().status?.refusal.message).toContain('Wait for the current operation');
    expect(toolArea.releasePointerCapture).toHaveBeenCalled();
  };

  const holders: [string, () => () => void][] = [
    [
      'a file is reserved',
      () => {
        const token = Symbol('open');
        openPhysicalScope().hold(token);
        return () => openPhysicalScope().release(token);
      },
    ],
    [
      'a file is decoding',
      () => {
        const token = Symbol('decode');
        openPhysicalScope().hold(token);
        openPhysicalScope().startDecoding(token, 'b.png');
        return () => openPhysicalScope().release(token);
      },
    ],
    [
      'other heavy work has the page',
      () => {
        const release = pageView().holdHeavy('other work')!;
        return () => release();
      },
    ],
    [
      'memory is not confirmed freed',
      () => {
        let confirmed = false;
        pageView().retire({}, () => confirmed);
        return () => {
          confirmed = true;
        };
      },
    ],
  ];

  describe.each(['with a memory budget', 'without one'])('%s', (policy) => {
    it.each(holders)('reads nothing while %s, and the next press selects', (_name, holder) => {
      mount();
      const ledger = policy === 'with a memory budget' ? installLedger(10_000_000) : null;
      const before = documentState();
      const free = holder();

      act(() => stroke(5));

      nothingStarted(before);
      if (ledger) expect(charged(ledger)).toBe(0);
      free();
      act(() => stroke(5));
      expect(geometry()).toBeTruthy();
      expect(live().history).toHaveLength(before.history.length + 1);
    });
  });

  it('reads nothing while a release callback is running', () => {
    mount();
    const before = documentState();

    act(() => {
      pageView().runRelease(() => down(5));
    });

    nothingStarted(before);
  });

  it.each<[string, () => void]>([
    ['the release', () => up(5)],
    ['a cancelled pointer', () => fireEvent.pointerCancel(toolArea, { pointerId: 1 })],
    ['a lost capture', () => fireEvent.lostPointerCapture(toolArea, { pointerId: 1 })],
    ['the tool going away', () => editor().hideTool()],
  ])('keeps the page for the whole stroke and gives it back on %s', (_name, end) => {
    mount();

    act(() => down(5));
    act(() => move(8));
    expect(pageView().holdHeavy('other work')).toBeNull();
    act(() => end());

    const release = pageView().holdHeavy('other work');
    expect(release).not.toBeNull();
    release?.();
  });

  it('gives the page back when the numeric budget refuses the stroke', () => {
    mount();
    installLedger(64);

    act(() => stroke(5));

    expect(getImageData).not.toHaveBeenCalled();
    const release = pageView().holdHeavy('other work');
    expect(release).not.toBeNull();
    release?.();
  });

  it.each<[string, () => void]>([
    ['nothing', () => getImageData.mockImplementation(() => null as unknown as ImageData)],
    [
      'an error',
      () =>
        getImageData.mockImplementation(() => {
          throw new Error('read refused');
        }),
    ],
  ])('gives the page back when the readback returns %s', (_name, arrange) => {
    mount();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange();

    act(() => down(5));

    const release = pageView().holdHeavy('other work');
    expect(release).not.toBeNull();
    release?.();
  });
});

describe.each(['foreign', 'same-document', 'stable'] as const)(
  'Quick Selection after retirement changes %s paint',
  (mode) => {
    it('only reads and commits from the exact current paint', () => {
      mount();
      const canvas = editor().store.canvasRef.current!;
      markPaintedDocument(canvas, live().documentId);
      const ledger = installLedger(need());
      const before = documentState();
      let settle = false,
        callbackCount = 0;
      expect(
        openPhysicalScope().retire({}, () => {
          if (!settle) return false;
          callbackCount++;
          if (mode !== 'stable') markPaintedDocument(canvas, mode === 'foreign' ? 'quick-a' : live().documentId);
          return true;
        })
      ).toBe(false);
      settle = true;
      stroke(5);
      expect(callbackCount).toBe(1);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      if (mode !== 'stable') {
        expect({
          reads: getImageData.mock.calls.length,
          compute: probes.accumulator.mock.calls.length,
          state: documentState(),
          retained: charged(ledger),
        }).toEqual({ reads: 0, compute: 0, state: before, retained: 0 });
        expect(isDocumentGestureOpen()).toBe(false);
        markPaintedDocument(canvas, 'quick-b');
        stroke(5);
      }
      expect(live().history).toHaveLength(before.history.length + 1);
      expect(activeSelection()!.pos).toEqual(outline(0, 20));
      expect(charged(ledger)).toBe(0);
      expect(isDocumentGestureOpen()).toBe(false);
    });
  }
);
