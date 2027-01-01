/**
 * PEWORK-2051: a Magic Wand click is admitted before it reads a pixel.
 *
 * The Store, History, the page scope, the workspace ledger, the pointer hook, the tool and the region fill are real; the
 * document canvas is a double that hands back a 4 x 3 picture and counts every read. The rule is stated from outside:
 * while something else holds the page or the memory does not fit, a click reads nothing, computes nothing, leaves the
 * document as it was and says why; otherwise it commits one selection and gives everything back.
 */
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toolArgs = vi.hoisted(() => ({
  current: { contiguous: true, smoothing: 0, tolerance: 0, toolName: 'magic-wand' as const },
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolArgs.current }),
}));
/** Every action a component sends, by type, so that a refused click can be seen to send none. */
const dispatched = vi.hoisted((): string[] => []);
vi.mock('../../../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/StoreContext.tsx')>();
  type Dispatch = ReturnType<typeof actual.useStore>[1];
  const recording = new WeakMap<Dispatch, Dispatch>();
  return {
    ...actual,
    useStore: (): ReturnType<typeof actual.useStore> => {
      const [state, dispatch] = actual.useStore();
      let recorded = recording.get(dispatch);
      if (!recorded) {
        recorded = (action) => {
          dispatched.push(action.type);
          dispatch(action);
        };
        recording.set(dispatch, recorded);
      }
      return [state, recorded];
    },
  };
});

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { admitMagicWandClick, magicWandWorkingSetBytes } from '../../../contexts/magic-wand-admission.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import * as magicWandUtil from '../../../util/magicWand.ts';
import { MagicWandToolArea } from '../MagicWandToolArea.tsx';

const SIZE = { width: 4, height: 3 };

function payload(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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
    documentId: 'wand',
    history: [
      {
        id: 'open-wand',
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
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}

/**
 * Blue, with red at (0,0), (1,0) and, not touching them, (3,2):
 *   R R B B
 *   B B B B
 *   B B B R
 */
function picture(): ImageData {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  const red = new Set(['0,0', '1,0', '3,2']);
  for (let y = 0; y < SIZE.height; y += 1) {
    for (let x = 0; x < SIZE.width; x += 1) {
      data.set(red.has(`${x},${y}`) ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * SIZE.width + x) * 4);
    }
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as ImageData;
}

const getImageData = vi.fn(() => picture());
const createImageData = vi.fn((width: number, height: number) => ({
  data: new Uint8ClampedArray(width * height * 4),
  width,
  height,
  colorSpace: 'srgb' as const,
}));
/** Reads are counted; every other call, which only a replay makes, is accepted and ignored. */
const getTransform = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
const context = new Proxy({ getImageData, createImageData, getTransform } as unknown as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
});
const getContext = vi.fn(() => context);
const overlay = new Proxy({} as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
}) as unknown as CanvasRenderingContext2D;
const overlayRef = { current: overlay };

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, history: useHistory(), status: useCommandStatus() };
}
const probe: { current: ReturnType<typeof useEditor> | null } = { current: null };
const editor = () => probe.current!;
const live = () => editor().store.getCurrentState();

function Harness() {
  const value = useEditor();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return <MagicWandToolArea className="area" overlayCtxRef={overlayRef} />;
}

let toolArea: HTMLElement;

function mount(backing: Readonly<{ width: number; height: number }> = SIZE) {
  const view = render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => {
    editor().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload() });
  });
  const canvas = document.createElement('canvas');
  canvas.width = backing.width;
  canvas.height = backing.height;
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
  return view;
}

/** One click on the red pixel at (0,0). */
const click = () => {
  dispatched.length = 0;
  act(() => {
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 0.5, clientY: 0.5 });
  });
};

const documentState = () => ({
  history: live().history.map((entry) => entry.id),
  historyIndex: live().historyIndex,
  selections: live().selections,
  draft: live().selectionDraft,
  dirty: live().hasUnsavedChanges,
});

const drains: (() => void)[] = [];
function installLedger(capacity: number) {
  const ledger = new WorkspaceMemoryLedger(capacity);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const charged = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return unmaterializedBytes + headroomBytes;
};

const need = (contiguous = toolArgs.current.contiguous, hiDpiReadback = false) =>
  magicWandWorkingSetBytes(SIZE, { contiguous, hiDpiReadback });

/** Each makes something else hold the page, and says how it lets go. */
const holders: Readonly<Record<string, () => () => void>> = {
  'a file that is reserved': () => {
    const token = Symbol();
    expect(openPhysicalScope().hold(token)).toBe(true);
    return () => openPhysicalScope().release(token);
  },
  'a file that is decoding': () => {
    const token = Symbol();
    expect(openPhysicalScope().hold(token)).toBe(true);
    expect(openPhysicalScope().startDecoding(token, 'b.png')).toBe(true);
    return () => openPhysicalScope().release(token);
  },
  'other heavy work': () => {
    const release = openPhysicalScope().holdHeavy('Save/export')!;
    expect(release).not.toBeNull();
    return release;
  },
  'memory that is not confirmed freed': () => {
    let freed = false;
    openPhysicalScope().retire({}, () => freed);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    return () => {
      freed = true;
    };
  },
  'a photo switch': () => {
    const owner = {};
    expect(openPhysicalScope().beginTopology(owner)).toBe(true);
    return () => openPhysicalScope().endTopology(owner);
  },
  'a release that is running': () => openPhysicalScope().beginRelease(),
};

const spyOnProcessor = () => vi.spyOn(magicWandUtil, 'createMagicWandSelectionFromCanvas');
let processor: ReturnType<typeof spyOnProcessor>;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  clearCommandStatus();
  toolArgs.current = { contiguous: true, smoothing: 0, tolerance: 0, toolName: 'magic-wand' };
  getImageData.mockClear();
  createImageData.mockClear();
  getContext.mockClear();
  processor = spyOnProcessor();
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

/** A click that was turned away: nothing read, nothing computed, the document as it was, and a reason on screen. */
function expectRefused(before: ReturnType<typeof documentState>, code: string) {
  expect(getContext).not.toHaveBeenCalled();
  expect(getImageData).not.toHaveBeenCalled();
  expect(createImageData).not.toHaveBeenCalled();
  expect(processor).not.toHaveBeenCalled();
  expect(dispatched).toEqual([]);
  expect(documentState()).toEqual(before);
  expect(editor().status?.refusal.code).toBe(code);
  expect(editor().status?.refusal.message).toContain('Magic Wand did not select');
}

describe.each([
  ['with no memory ledger', null],
  ['under a ledger with room for exactly one click', 'exact'],
] as const)('a Magic Wand click while something else holds the page, %s', (_name, policy) => {
  it.each(Object.keys(holders))('reads nothing and selects nothing during %s, and works after it', (name) => {
    mount();
    const ledger = policy ? installLedger(need()) : null;
    const before = documentState();
    const release = holders[name]!();
    // A failing case must not leave the page held for the next one.
    drains.push(release);

    click();

    // Memory that will not free itself is said so; everything else is a wait.
    const stuck = name === 'memory that is not confirmed freed';
    expectRefused(before, stuck ? 'over-memory-budget' : 'commit-refused');
    expect(editor().status?.refusal.message).toContain(
      stuck
        ? 'reload the page'
        : name === 'a release that is running'
          ? 'still finishing'
          : 'Try again once it has finished'
    );
    if (ledger) expect(charged(ledger)).toBe(0);

    act(() => release());
    click();

    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(live().selections).toHaveLength(1);
    expect(live().history).toHaveLength(2);
    expect(editor().status).toBeNull();
    if (ledger) expect(charged(ledger)).toBe(0);
  });
});

describe('an admitted click', () => {
  it('commits the connected red pixels as one history entry that undoes and redoes', async () => {
    mount();
    click();

    const [selection] = live().selections;
    const { pos, points } = selection!;
    expect(
      points.map((contour) => (contour as { x: number; y: number }[]).map(({ x, y }) => [x + pos.x, y + pos.y]))
    ).toEqual([
      [
        [0, 0],
        [1, 0],
        [2, 0],
        [2, 1],
        [1, 1],
        [0, 1],
      ],
    ]);
    expect(selection!.metadata?.magicWand?.selectedPixelCount).toBe(2);
    expect(live().history).toHaveLength(2);
    expect(live().selectionDraft).toEqual({ status: 'idle' });

    await act(() => editor().history.undo());
    expect(live().selections).toEqual([]);
    await act(() => editor().history.redo());
    expect(live().selections).toHaveLength(1);
  });

  it('holds the page and the ledger while it reads, and gives both back', () => {
    mount();
    const ledger = installLedger(need());
    const during: { held: boolean; charge: number; another: boolean }[] = [];
    getImageData.mockImplementationOnce(() => {
      const another = openPhysicalScope().holdHeavy('a second producer');
      another?.();
      during.push({ held: openPhysicalScope().heavyHeld(), charge: charged(ledger), another: another !== null });
      return picture();
    });

    click();

    expect(during).toEqual([{ held: true, charge: need(), another: false }]);
    expect(charged(ledger)).toBe(0);
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(live().selections).toHaveLength(1);
  });

  it.each([
    ['the read throws', () => getImageData.mockImplementationOnce(() => fail('no pixels'))],
    ['the canvas gives no context', () => getContext.mockImplementationOnce(() => null as never)],
    ['the fill throws', () => processor.mockImplementationOnce(() => fail('no memory'))],
    ['nothing is found', () => processor.mockImplementationOnce(() => null)],
  ])('gives everything back when %s, and the next click works', (_name, arrange) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mount();
    const ledger = installLedger(need());
    const before = documentState();
    arrange();

    click();

    expect(documentState()).toEqual(before);
    expect(charged(ledger)).toBe(0);
    expect(openPhysicalScope().heavyHeld()).toBe(false);

    click();
    expect(live().selections).toHaveLength(1);
  });

  it('does not ask for a reload while owed memory can still be freed and other work holds the page', () => {
    mount();
    const release = openPhysicalScope().holdHeavy('Save/export')!;
    drains.push(release);
    let freed = false;
    openPhysicalScope().retire({}, () => freed);
    freed = true;

    click();

    expect(editor().status?.refusal.message).toContain('Try again once it has finished');
  });

  it('asks about a running release itself, whatever its caller says', () => {
    const canvas = document.createElement('canvas');
    const end = openPhysicalScope().beginRelease();
    const admission = admitMagicWandClick(canvas, SIZE, true, false);
    end();

    expect(admission.ok).toBe(false);
    expect(openPhysicalScope().heavyHeld()).toBe(false);
  });

  it('takes an earlier refusal off the screen, even when it then finds nothing to select', () => {
    mount();
    const release = openPhysicalScope().holdHeavy('Save/export')!;
    click();
    expect(editor().status?.refusal.code).toBe('commit-refused');
    act(() => release());
    processor.mockImplementationOnce(() => null);

    click();

    expect(editor().status).toBeNull();
    expect(live().selections).toEqual([]);
  });

  it('gives the page and the memory back when something escapes the click', () => {
    mount();
    const ledger = installLedger(need());
    const escaped = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', escaped);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(overlay.clearRect).mockImplementationOnce(() => fail('the overlay is gone'));

    click();
    window.removeEventListener('error', escaped);

    expect(escaped).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
    expect(openPhysicalScope().heavyHeld()).toBe(false);
  });

  it('is refused while the Store releases what an accepted transition left', () => {
    const canvas = document.createElement('canvas');
    const admission = admitMagicWandClick(canvas, SIZE, true, true);

    expect(admission.ok).toBe(false);
    expect(openPhysicalScope().heavyHeld()).toBe(false);
    expect(admitMagicWandClick(canvas, SIZE, true, false).ok).toBe(true);
  });
});

describe('the memory a click asks for', () => {
  it.each([
    ['contiguous', true, SIZE],
    ['every matching pixel', false, SIZE],
    ['contiguous on a denser backing', true, { width: 8, height: 6 }],
  ])('%s: the exact figure is admitted and one byte less is refused', (_name, contiguous, backing) => {
    toolArgs.current = { ...toolArgs.current, contiguous };
    const hiDpi = backing.width !== SIZE.width;
    mount(backing);
    const bytes = need(contiguous, hiDpi);

    const small = installLedger(bytes - 1);
    const before = documentState();
    click();
    expectRefused(before, 'over-memory-budget');
    expect(charged(small)).toBe(0);
    expect(openPhysicalScope().heavyHeld()).toBe(false);

    const fitting = installLedger(bytes);
    click();
    expect(processor).toHaveBeenCalledTimes(1);
    expect(live().selections).toHaveLength(1);
    expect(charged(fitting)).toBe(0);
    expect(editor().status).toBeNull();
  });

  it('counts the packed mask, not the outline, at the largest selection size', () => {
    const size = { width: 4096, height: 4096 };
    expect(magicWandWorkingSetBytes(size, { contiguous: false, hiDpiReadback: false })).toBe(94_371_840);
    expect(magicWandWorkingSetBytes(size, { contiguous: true, hiDpiReadback: false })).toBe(167_772_160);
  });

  it('counts the flood scratch only for a contiguous fill, and the readback strip only for a denser backing', () => {
    const size = { width: 4000, height: 3000 };
    const pixels = size.width * size.height;
    const bytes = (contiguous: boolean, hiDpiReadback: boolean) =>
      magicWandWorkingSetBytes(size, { contiguous, hiDpiReadback });

    // The picture, the mask, the visited bytes and the Int32 queue: 10 bytes a pixel, 120 MB at 12 megapixels.
    expect(bytes(true, false)).toBe(pixels * 10);
    // Without them the largest moment is the picture, the mask and the traced outline of the most edges a selection keeps.
    expect(bytes(false, false)).toBe(pixels * 5 + 32_768 * 256);
    // A denser backing adds a strip only while the picture is being read, which is never the largest moment here.
    expect(bytes(true, true)).toBe(bytes(true, false));
    expect(
      magicWandWorkingSetBytes({ width: 4, height: 1 }, { contiguous: false, hiDpiReadback: true })
    ).toBeGreaterThan(magicWandWorkingSetBytes({ width: 4, height: 1 }, { contiguous: false, hiDpiReadback: false }));
  });
});

function fail(message: string): never {
  throw new Error(message);
}

describe('Magic Wand refuses old pixels even when the previous DOM handler is still mounted', () => {
  it('refuses the old click after the actual Store accepts a new photo in the same turn', () => {
    mount();
    const canvas = editor().store.canvasRef.current!;
    markPaintedDocument(canvas, live().documentId);
    let before!: ReturnType<typeof documentState>;
    act(() => {
      const next = payload();
      next.documentId = 'wand-b';
      next.history = [{ ...next.history[0]!, id: 'open-wand-b' }];
      editor().dispatch({ type: 'REPLACE_DOCUMENT', payload: next });
      expect(live().documentId).toBe('wand-b');
      expect(editor().store.canvasRef.current).toBe(canvas);
      before = documentState();
      getImageData.mockClear();
      processor.mockClear();
      dispatched.length = 0;
      expect(toolArea.isConnected).toBe(true);
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 0.5, clientY: 0.5 });
    });
    expect(live().documentId).toBe('wand-b');
    expect({
      reads: getImageData.mock.calls.length,
      compute: processor.mock.calls.length,
      actions: dispatched,
      state: documentState(),
    }).toEqual({ reads: 0, compute: 0, actions: [], state: before });
    markPaintedDocument(canvas, 'wand-b');
    const blue = picture();
    for (let i = 0; i < blue.data.length; i += 4) blue.data.set([0, 0, 255, 255], i);
    getImageData.mockReturnValueOnce(blue);
    click();
    expect(live().history).toHaveLength(before.history.length + 1);
    expect(live().selections).toHaveLength(1);
    expect(live().selections[0].metadata?.magicWand).toMatchObject({
      sampleColor: { r: 0, g: 0, b: 255, a: 255 },
      selectedPixelCount: 12,
    });
  });
  it.each(['foreign', 'same-document'] as const)(
    'refuses stale click after the retirement callback changes the %s paint',
    (mode) => {
      mount();
      const canvas = editor().store.canvasRef.current!;
      markPaintedDocument(canvas, live().documentId);
      const before = documentState();
      let settle = false,
        callbackCount = 0;
      expect(
        openPhysicalScope().retire({}, () => {
          if (!settle) return false;
          callbackCount++;
          markPaintedDocument(canvas, mode === 'foreign' ? 'wand-old' : live().documentId);
          return true;
        })
      ).toBe(false);
      settle = true;
      click();
      expect(callbackCount).toBe(1);
      expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
      expect({
        reads: getImageData.mock.calls.length,
        compute: processor.mock.calls.length,
        actions: dispatched,
        state: documentState(),
      }).toEqual({ reads: 0, compute: 0, actions: [], state: before });
      markPaintedDocument(canvas, live().documentId);
      click();
      expect(live().history).toHaveLength(before.history.length + 1);
    }
  );
});
