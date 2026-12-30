/**
 * What the callers of the selection copy do when the surface it made cannot be drawn into (PEWORK-1561, PEWORK-1562,
 * PEWORK-1538): ordinary Copy, Layer via Copy and the internal Paste. The copy gives its own surface back and rethrows
 * what failed, so the callers must neither give it back a second time nor lose the error, and must leave the document,
 * the clipboard and the history as they were.
 *
 * The store, the workspace, the append and the selection copy are real; the canvases are the pixel double's. Lives
 * under src/, so no meta-test registration is needed.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const released = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('../../util/release-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/release-canvas.ts')>();
  return {
    ...actual,
    releaseCanvas: (canvas: { width: number; height: number }) => {
      released.calls.push(canvas);
      actual.releaseCanvas(canvas);
    },
  };
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { pageView } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { createCommittedRectangleSelection, SelectionCanvasContextError } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  PixelOffscreenCanvas,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const DOCS = ['fault-a'];

function payloadFor(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const pixels = new Uint8ClampedArray(8 * 8 * 4).fill(200);
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { width: 8, height: 8, pixels, close: () => pixels.fill(0) } as unknown as ImageBitmap,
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
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, clipboard: useSelectionClipboard(), owner: useEditorWorkspace() };
}

function setup() {
  const hook = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('fault-a') });
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const snapshot = (harness: Harness) => {
  const state = live(harness);
  return {
    layers: Object.values(state.layers).map((layer) => layer.id),
    history: state.history.map((entry) => entry.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    clipboard: state.selectionClipboard,
    selections: state.selections,
  };
};

/** Every OffscreenCanvas made from now on, with each write to its sides. */
function watchCanvases() {
  const made: { writes: [string, number][]; canvas: OffscreenCanvas }[] = [];
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        const writes: [string, number][] = [];
        let w = this.width;
        let h = this.height;
        Object.defineProperty(this, 'width', {
          configurable: true,
          get: () => w,
          set: (value: number) => {
            writes.push(['width', value]);
            w = value;
          },
        });
        Object.defineProperty(this, 'height', {
          configurable: true,
          get: () => h,
          set: (value: number) => {
            writes.push(['height', value]);
            h = value;
          },
        });
        made.push({ writes, canvas: this });
      }
    }
  );
  return made;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  released.calls.length = 0;
});
afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

function commit(harness: Harness) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    harness.result.current.store.canvasRef.current = composite;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection',
        rect: { x1: 1, y1: 1, x2: 5, y2: 4 },
        imageSize: SIZE,
      })!,
    });
  });
}

const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const settle = async (
  harness: Harness,
  call: (clipboard: Harness['result']['current']['clipboard']) => Promise<boolean>
) => {
  let outcome = { answer: false } as { answer: boolean } | { error: unknown };
  await act(async () => {
    try {
      outcome = { answer: await call(harness.result.current.clipboard) };
    } catch (error) {
      outcome = { error };
    }
  });
  return outcome;
};

const REFUSED = new Error('the draw is refused');
const FAULTS = [
  ['no 2D context', () => null as never],
  [
    'a refused draw',
    () =>
      ({
        drawImage: () => {
          throw REFUSED;
        },
      }) as never,
  ],
] as const;

/** Makes the next surface that is asked for its 2D context fail. */
const failNextContext = (make: () => never) =>
  vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(make);

const givenBackOnce = (made: { canvas: OffscreenCanvas }) =>
  released.calls.filter((canvas) => canvas === made.canvas).length;

it('keeps the parent reservation until a bound child with a failed reset is physically settled', () => {
  const harness = setup();
  commit(harness);
  const ledger = new WorkspaceMemoryLedger(1024);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  expect(copy(harness)).toBe(true);
  const previous = live(harness).selectionClipboard;
  act(() => {
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection-next',
        rect: { x1: 0, y1: 0, x2: 3, y2: 2 },
        imageSize: SIZE,
      })!,
    });
  });

  const realCanvas = globalThis.OffscreenCanvas;
  vi.stubGlobal('OffscreenCanvas', undefined);
  let width = 0;
  let height = 0;
  let failSizing = true;
  let failReset = true;
  const sizingFailure = new Error('partial sizing failed');
  const scratch = {
    get width() {
      return width;
    },
    set width(value: number) {
      if (value > 0 && failSizing) {
        failSizing = false;
        width = value;
        throw sizingFailure;
      }
      if (value === 0 && failReset) throw new Error('reset still refused');
      width = value;
    },
    get height() {
      return height;
    },
    set height(value: number) {
      if (value === 0 && failReset) throw new Error('reset still refused');
      height = value;
    },
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
  const createElement = vi.spyOn(document, 'createElement').mockReturnValue(scratch);
  try {
    expect(() => copy(harness)).toThrow(sizingFailure);
    expect(live(harness).selectionClipboard).toBe(previous);
    expect(ledger.snapshot().liveBytes).toBe(48);
    expect(ledger.snapshot().openReservations).toBe(1);
    expect(ledger.snapshot().unmaterializedBytes).toBeGreaterThan(0);
    expect(pageView().holdHeavy('second producer')).toBeNull();
    expect(pageView().retryUnsettledMemory()).toBe(true);

    failReset = false;
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(ledger.snapshot().liveBytes).toBe(48);
    expect(ledger.snapshot().openReservations).toBe(0);
    const next = pageView().holdHeavy('producer after confirmed reset');
    expect(next).not.toBeNull();
    next?.();
  } finally {
    failReset = false;
    createElement.mockRestore();
    vi.stubGlobal('OffscreenCanvas', realCanvas);
    pageView().retryUnsettledMemory();
  }
});

describe.each(FAULTS)('the selection copy cannot draw: %s', (fault, make) => {
  it('ordinary Copy gives the surface back once, keeps the clipboard and reports it', () => {
    const harness = setup();
    commit(harness);
    expect(copy(harness)).toBe(true);
    const kept = live(harness).selectionClipboard!;
    const before = snapshot(harness);
    const made = watchCanvases();
    released.calls.length = 0;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failNextContext(make);

    let answer: unknown;
    let thrown: unknown;
    try {
      answer = copy(harness);
    } catch (error) {
      thrown = error;
    }

    expect(made).toHaveLength(1);
    if (fault === 'no 2D context') {
      expect(answer).toBe(false);
      expect(thrown).toBeUndefined();
      expect(logged.mock.calls.map(([first]) => first)[0]).toBeInstanceOf(SelectionCanvasContextError);
    } else {
      expect(thrown).toBe(REFUSED);
    }
    expect(made[0]!.writes).toEqual([
      ['width', 0],
      ['height', 0],
    ]);
    expect(givenBackOnce(made[0]!)).toBe(0); // exact scoped retirement bypasses the legacy GC helper
    expect(snapshot(harness)).toEqual(before);
    expect(live(harness).selectionClipboard).toBe(kept);
    expect((kept.bitmap as OffscreenCanvas).width).toBeGreaterThan(0);
  });

  it('Layer via Copy gives the surface back once, adds no layer and keeps the clipboard', async () => {
    const harness = setup();
    commit(harness);
    expect(copy(harness)).toBe(true);
    const before = snapshot(harness);
    const draft = { discard: vi.fn(), preview: () => null };
    const unregister = registerFilterGalleryDraftOwner(draft);
    const made = watchCanvases();
    released.calls.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failNextContext(make);

    const outcome = await settle(harness, (clipboard) => clipboard.layerViaCopy());
    unregister();

    expect(made).toHaveLength(1);
    if (fault === 'no 2D context') expect(outcome).toEqual({ answer: false });
    else expect((outcome as { error: unknown }).error).toBe(REFUSED);
    expect(made[0]!.writes).toEqual([
      ['width', 0],
      ['height', 0],
    ]);
    expect(givenBackOnce(made[0]!)).toBe(0); // exact scoped retirement bypasses the legacy GC helper
    expect(snapshot(harness)).toEqual(before);
  });

  it('internal Paste gives the clone back once, keeps the clipboard surface and logs what failed', async () => {
    const harness = setup();
    commit(harness);
    expect(copy(harness)).toBe(true);
    const kept = live(harness).selectionClipboard!;
    const before = snapshot(harness);
    const made = watchCanvases();
    released.calls.length = 0;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failNextContext(make);

    const outcome = await settle(harness, (clipboard) => clipboard.pasteSelectionClipboard());

    expect(outcome).toEqual({ answer: false });
    expect(made).toHaveLength(1);
    expect(made[0]!.writes).toEqual([
      ['width', 0],
      ['height', 0],
    ]);
    expect(givenBackOnce(made[0]!)).toBe(0); // scoped retirement, not the legacy GC helper
    expect(released.calls.filter((canvas) => canvas === kept.bitmap)).toEqual([]);
    const [message, error] = logged.mock.calls.find(([first]) => first === 'Unable to paste selection clipboard')!;
    expect(message).toBe('Unable to paste selection clipboard');
    if (fault === 'no 2D context') expect(error).toBeInstanceOf(SelectionCanvasContextError);
    else expect(error).toBe(REFUSED);
    expect(snapshot(harness)).toEqual(before);
  });
});
