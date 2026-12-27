/**
 * PEWORK-1664 (PEMSG-7607): the snapshot an ordinary Copy made and did not publish.
 *
 * The copy reserves its most on the shared ledger, makes the snapshot, and asks the reservation to keep it. When that is refused,
 * or throws, nothing is published and the reservation goes back; the snapshot is a canvas this copy made and nobody else holds, so
 * its backing is reset first, and only a reset that is confirmed gives the bytes back. A reset that is not confirmed leaves the
 * reservation counted, refuses the next copy or paste until the same canvas is reset, and then goes on.
 *
 * The store, the workspace, the ledger and the selection copy are real. The reservation's `acquire` is a controlled port (it
 * records the snapshot, and refuses or throws on request), and `releaseCanvas` is observed, not changed.
 *
 * Fails if: a refused or throwing keep leaves the snapshot allocated, returns the bytes before the reset, credits for a reset
 * that was not confirmed, lets the next copy allocate beside it, or disturbs the clipboard, the selection or History.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const trace = vi.hoisted(() => ({
  events: [] as string[],
  acquire: 'real' as 'real' | 'refuse' | 'throw',
  stubborn: false,
  seen: [] as { width: number; height: number }[],
}));
vi.mock('../../util/release-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/release-canvas.ts')>();
  return {
    ...actual,
    releaseCanvas: (canvas: { width: number; height: number }) => {
      if (trace.seen.includes(canvas)) trace.events.push('reset');
      actual.releaseCanvas(canvas);
    },
  };
});
vi.mock('../selection-copy-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../selection-copy-admission.ts')>();
  return {
    ...actual,
    reserveSelectionCopy: (...args: Parameters<typeof actual.reserveSelectionCopy>) => {
      const reserved = actual.reserveSelectionCopy(...args);
      if (!reserved?.pending) return reserved;
      const real = reserved.pending;
      const pending = {
        get state() {
          return real.state;
        },
        finalBytes: real.finalBytes,
        peakExtraBytes: real.peakExtraBytes,
        acquire: (identity: { width: number; height: number }) => {
          trace.seen.push(identity);
          trace.events.push('acquire');
          if (trace.stubborn) stubborn(identity);
          if (trace.acquire === 'refuse') {
            return { ok: false as const, code: 'over-budget' as const, message: 'no' };
          }
          if (trace.acquire === 'throw') throw new Error('the ledger failed');
          return real.acquire(identity as never);
        },
        fail: () => {
          trace.events.push('fail');
          real.fail();
        },
        cancel: () => real.cancel(),
        drain: () => real.drain(),
      };
      return { pending };
    },
  };
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useSelectionClipboard, resetStalledClipboardRetirementsForTests } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { LedgerError, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const DOCS = ['unpublished-a'];
/** A 2x2 rectangle's snapshot. */
const SNAPSHOT = 2 * 2 * 4;

/** A canvas whose sides cannot be reset: the writes are accepted and change nothing, until `loosen`. */
const stubbornSides = new WeakMap<object, { loosen: () => void }>();
function stubborn(canvas: { width: number; height: number }) {
  let width = canvas.width;
  let height = canvas.height;
  let stuck = true;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => width,
    set: (value: number) => {
      if (!stuck) width = value;
    },
  });
  Object.defineProperty(canvas, 'height', {
    configurable: true,
    get: () => height,
    set: (value: number) => {
      if (!stuck) height = value;
    },
  });
  stubbornSides.set(canvas, {
    loosen: () => {
      stuck = false;
    },
  });
}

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
  return {
    store,
    dispatch,
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    status: useCommandStatus(),
  };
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
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('unpublished-a') });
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

function installLedger(budgetBytes: number) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  trace.events.length = 0;
  trace.seen.length = 0;
  trace.acquire = 'real';
  trace.stubborn = false;
  resetStalledClipboardRetirementsForTests();
});
afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetStalledClipboardRetirementsForTests();
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

function select(harness: Harness) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    harness.result.current.store.canvasRef.current = composite;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection',
        rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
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

describe('a Copy whose snapshot the ledger would not keep (PEMSG-7607)', () => {
  it.each(['refuse', 'throw'] as const)(
    'resets the snapshot, then gives the reservation back, and changes nothing else (the keep %ss)',
    (mode) => {
      const harness = setup();
      select(harness);
      const ledger = installLedger(4 * SNAPSHOT);
      const before = snapshot(harness);
      trace.acquire = mode;
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      let thrown: unknown;
      let answer: boolean | undefined;
      try {
        answer = copy(harness);
      } catch (error) {
        thrown = error;
      }

      if (mode === 'refuse') expect(answer).toBe(false);
      else expect((thrown as Error).message).toBe('the ledger failed');
      const [made] = trace.seen;
      expect(trace.events).toEqual(['acquire', 'reset', 'fail']);
      expect(made).toMatchObject({ width: 0, height: 0 });
      expect(used(ledger)).toEqual({ live: 0, pending: 0 });
      expect(snapshot(harness)).toEqual(before);
    }
  );

  it('publishes a snapshot the ledger kept, and resets nothing', () => {
    const harness = setup();
    select(harness);
    const ledger = installLedger(4 * SNAPSHOT);

    expect(copy(harness)).toBe(true);

    expect(trace.events).toEqual(['acquire']);
    expect(trace.seen[0]!.width).toBeGreaterThan(0);
    expect(live(harness).selectionClipboard).not.toBeNull();
    expect(used(ledger)).toEqual({ live: SNAPSHOT, pending: 0 });
  });
});

describe('a snapshot whose reset cannot be confirmed (PEMSG-7607)', () => {
  it('keeps the reservation counted, refuses the next copy before it allocates, and goes on once the same canvas is reset', () => {
    const harness = setup();
    select(harness);
    const ledger = installLedger(4 * SNAPSHOT);
    const before = snapshot(harness);
    trace.acquire = 'refuse';
    trace.stubborn = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(copy(harness)).toBe(false);
    // The reset was tried and not confirmed: the reservation is still counted, nothing was credited.
    expect(trace.events).toEqual(['acquire', 'reset']);
    expect(used(ledger).pending).toBeGreaterThan(0);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not be reset'));
    expect(snapshot(harness)).toEqual(before);

    // The next copy allocates nothing beside it, retries the same canvas, and says why.
    trace.acquire = 'real';
    trace.events.length = 0;
    const seenBefore = trace.seen.length;
    expect(copy(harness)).toBe(false);
    expect(trace.seen).toHaveLength(seenBefore);
    expect(harness.result.current.status?.refusal.message).toMatch(/earlier clipboard image/);
    expect(used(ledger).pending).toBeGreaterThan(0);

    // The platform lets go: the exact same canvas is reset, the bytes go back, and a copy then goes through.
    stubbornSides.get(trace.seen[0]!)!.loosen();
    expect(copy(harness)).toBe(true);
    expect(used(ledger)).toEqual({ live: SNAPSHOT, pending: 0 });
    expect(live(harness).selectionClipboard).not.toBeNull();
  });
});

describe('a paste whose reader the ledger would not pin (PEMSG-7607)', () => {
  it('is refused before the clone, says so, and leaves the clipboard, the document and the ledger as they were', async () => {
    const harness = setup();
    select(harness);
    const ledger = installLedger(8 * SNAPSHOT);
    expect(copy(harness)).toBe(true);
    const before = snapshot(harness);
    const held = used(ledger);
    const made: unknown[] = [];
    const Real = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          made.push(this);
        }
      }
    );
    // The ledger's own refusal of the paste's second hold on the clipboard raster (the first adopt the paste asks for).
    vi.spyOn(WorkspaceMemoryLedger.prototype, 'adopt').mockImplementationOnce(() => {
      throw new LedgerError('over-budget', 'the ledger refused');
    });

    let answer = true;
    await act(async () => {
      answer = await harness.result.current.clipboard.pasteSelectionClipboard();
    });

    expect(answer).toBe(false);
    expect(made).toHaveLength(0);
    expect(harness.result.current.status?.refusal.message).toMatch(/could not be kept in memory/);
    expect(snapshot(harness)).toEqual(before);
    expect(used(ledger)).toEqual(held);
  });
});
