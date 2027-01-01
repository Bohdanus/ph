/**
 * PEWORK-1664 (PEMSG-7607): the snapshot an ordinary Copy made and did not publish.
 *
 * The copy reserves its most on the shared ledger, makes the snapshot, and asks the reservation to keep it. When that is refused,
 * or throws, nothing is published and the reservation goes back; the snapshot is a canvas this copy made and nobody else holds, so
 * its backing is reset first, and only a reset that is confirmed gives the bytes back. A reset that is not confirmed leaves the
 * reservation counted, refuses the next copy, paste or Layer via Copy until the same canvas is reset, and then goes on.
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
  created: [] as object[],
  reset: new WeakSet<object>(),
}));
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
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import {
  PixelOffscreenCanvas,
  installPixelCanvasElement,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const DOCS = ['unpublished-a'];
/** A 2x2 rectangle's snapshot. */
const SNAPSHOT = 2 * 2 * 4;

/** A canvas whose sides cannot be reset: the writes are accepted and change nothing, until `loosen`. */
const stubbornSides = new WeakMap<object, { loosen: () => void }>();
function recordReset(canvas: object) {
  if (!trace.created.includes(canvas) || trace.reset.has(canvas)) return;
  trace.reset.add(canvas);
  trace.events.push('reset');
}
function stubborn(canvas: { width: number; height: number }) {
  let width = canvas.width;
  let height = canvas.height;
  let stuck = true;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => width,
    set: (value: number) => {
      if (value === 0) recordReset(canvas);
      if (!stuck) width = value;
    },
  });
  Object.defineProperty(canvas, 'height', {
    configurable: true,
    get: () => height,
    set: (value: number) => {
      if (value === 0) recordReset(canvas);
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
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        trace.created.push(this);
        let currentWidth = this.width;
        let currentHeight = this.height;
        Object.defineProperty(this, 'width', {
          configurable: true,
          get: () => currentWidth,
          set: (value: number) => {
            if (value === 0) recordReset(this);
            currentWidth = value;
          },
        });
        Object.defineProperty(this, 'height', {
          configurable: true,
          get: () => currentHeight,
          set: (value: number) => {
            if (value === 0) recordReset(this);
            currentHeight = value;
          },
        });
      }
    }
  );
  installPixelCanvasElement();
  trace.events.length = 0;
  trace.seen.length = 0;
  trace.acquire = 'real';
  trace.stubborn = false;
  trace.created.length = 0;
  trace.reset = new WeakSet<object>();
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

function select(harness: Harness, featherRadius = 0) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    harness.result.current.store.canvasRef.current = composite;
    const selection = createCommittedRectangleSelection({
      id: 'selection',
      rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
      imageSize: SIZE,
    })!;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: featherRadius ? { ...selection, metadata: { ...selection.metadata, featherRadius } } : selection,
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
    expect(logged).toHaveBeenCalledWith('Selection canvas retirement remains unsettled', expect.any(Error));
    expect(snapshot(harness)).toEqual(before);

    // The next copy allocates nothing beside it, retries the same canvas, and says why.
    trace.acquire = 'real';
    trace.events.length = 0;
    const seenBefore = trace.seen.length;
    expect(copy(harness)).toBe(false);
    expect(trace.seen).toHaveLength(seenBefore);
    expect(harness.result.current.status?.refusal.message).toMatch(/^Not copied: memory used by a clipboard copy/);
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

describe('a snapshot that stalled also stops the in-app Paste and Layer via Copy (PEMSG-7630)', () => {
  /** A clipboard that was published, then a second Copy whose snapshot cannot be reset: one cleanup is owed. */
  function stall() {
    const harness = setup();
    select(harness);
    const ledger = installLedger(16 * SNAPSHOT);
    expect(copy(harness)).toBe(true);
    trace.acquire = 'refuse';
    trace.stubborn = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(copy(harness)).toBe(false);
    trace.acquire = 'real';
    trace.stubborn = false;
    const stalled = trace.seen.at(-1)!;
    const owed = used(ledger).pending;
    expect(owed).toBeGreaterThan(0);
    return { harness, ledger, stalled, owed };
  }

  it('refuses an internal Paste before it clones or adopts anything, and goes on once the same canvas is reset', async () => {
    const { harness, ledger, stalled, owed } = stall();
    const before = snapshot(harness);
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
    const adopt = vi.spyOn(WorkspaceMemoryLedger.prototype, 'adopt');
    let answer = true;

    await act(async () => {
      answer = await harness.result.current.clipboard.pasteSelectionClipboard();
    });

    expect(answer).toBe(false);
    expect(made).toHaveLength(0);
    expect(adopt).not.toHaveBeenCalled();
    expect(harness.result.current.status?.refusal.message).toMatch(
      /^Paste unavailable while other work or unreleased memory/
    );
    expect(snapshot(harness)).toEqual(before);
    expect(used(ledger).pending).toBe(owed);

    stubbornSides.get(stalled)!.loosen();
    await act(async () => {
      answer = await harness.result.current.clipboard.pasteSelectionClipboard();
    });

    expect(answer).toBe(true);
    expect(snapshot(harness).layers).toHaveLength(before.layers.length + 1);
    expect(used(ledger).pending).toBe(0);
  });

  it('refuses Layer via Copy before it discards a draft or allocates, and goes on once the same canvas is reset', async () => {
    const { harness, ledger, stalled, owed } = stall();
    const draft = { discard: vi.fn(), preview: () => null };
    const unregister = registerFilterGalleryDraftOwner(draft);
    const before = snapshot(harness);
    let answer = true;

    await act(async () => {
      answer = await harness.result.current.clipboard.layerViaCopy();
    });

    expect(answer).toBe(false);
    expect(draft.discard).not.toHaveBeenCalled();
    expect(harness.result.current.status?.refusal.message).toMatch(/^Layer not added: memory held by an earlier/);
    expect(snapshot(harness)).toEqual(before);
    expect(used(ledger).pending).toBe(owed);

    stubbornSides.get(stalled)!.loosen();
    await act(async () => {
      answer = await harness.result.current.clipboard.layerViaCopy();
    });
    unregister();

    expect(answer).toBe(true);
    // The refusal above left the draft alone; the command that went on discarded it (the layer append asks again).
    expect(draft.discard).toHaveBeenCalled();
    expect(snapshot(harness).layers).toHaveLength(before.layers.length + 1);
    expect(used(ledger).pending).toBe(0);
  });

  it('asks nothing of a workspace with no ledger: a paste and Layer via Copy go through as before', async () => {
    const harness = setup();
    select(harness);
    expect(copy(harness)).toBe(true);
    const before = snapshot(harness);
    let answer = false;

    await act(async () => {
      answer = await harness.result.current.clipboard.pasteSelectionClipboard();
    });
    expect(answer).toBe(true);
    await act(async () => {
      answer = await harness.result.current.clipboard.layerViaCopy();
    });

    expect(answer).toBe(true);
    expect(snapshot(harness).layers).toHaveLength(before.layers.length + 2);
  });
});

describe('canvases the copy made inside and could not reset (PEMSG-7632)', () => {
  const REFUSED = new Error('the draw is refused');

  /** From now on, the canvases made at these positions (counted from here) ignore writes to their sides. */
  function stickCanvases(...positions: number[]) {
    const made: OffscreenCanvas[] = [];
    const Real = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          if (positions.includes(made.length)) stubborn(this);
          made.push(this);
        }
      }
    );
    return made;
  }

  /** A published clipboard, then the state a second Copy is asked to start from. */
  function published(featherRadius = 0) {
    const harness = setup();
    select(harness, featherRadius);
    // A feathered copy also holds its halo and the mask planes, so it needs more room than the 2x2 itself.
    const ledger = installLedger((featherRadius ? 256 : 16) * SNAPSHOT);
    expect(copy(harness)).toBe(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return { harness, ledger, kept: live(harness).selectionClipboard, before: snapshot(harness) };
  }

  /** The next Copy refuses before it allocates; once the stuck canvas lets go the same Copy goes through. */
  function expectOwedThenSettled(
    { harness, ledger }: ReturnType<typeof published>,
    made: OffscreenCanvas[],
    stuck: OffscreenCanvas
  ) {
    const owed = used(ledger).pending;
    expect(owed).toBeGreaterThan(0);
    const count = made.length;
    expect(copy(harness)).toBe(false);
    expect(made).toHaveLength(count);
    expect(harness.result.current.status?.refusal.message).toMatch(/^Not copied: memory used by a clipboard copy/);
    expect(used(ledger).pending).toBe(owed);

    stubbornSides.get(stuck)!.loosen();
    expect(copy(harness)).toBe(true);
    expect(used(ledger).pending).toBe(0);
  }

  it.each([
    [
      'a refused draw',
      () =>
        ({
          drawImage: () => {
            throw REFUSED;
          },
        }) as never,
      true,
    ],
    ['no 2D context', () => null as never, false],
  ] as const)(
    'keeps the reservation counted when the destination of %s does not reset, preserves the original answer, and settles once it does',
    (_name, make, throws) => {
      const state = published();
      const made = stickCanvases(0);
      vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(make);

      let answer: unknown;
      let thrown: unknown;
      try {
        answer = copy(state.harness);
      } catch (error) {
        thrown = error;
      }

      if (throws) expect(thrown).toBe(REFUSED);
      else expect(answer).toBe(false);
      expect(snapshot(state.harness)).toEqual(state.before);
      expectOwedThenSettled(state, made, made[0]!);
    }
  );

  it('keeps the reservation counted, and publishes nothing, when the scratch of a feathered copy does not reset', () => {
    const state = published(1);
    // The destination is the first canvas of the copy; the scratch that rasterizes the mask is the second.
    const made = stickCanvases(1);

    expect(copy(state.harness)).toBe(false);

    expect(made.length).toBeGreaterThanOrEqual(2);
    expect(snapshot(state.harness)).toEqual(state.before);
    expect(live(state.harness).selectionClipboard).toBe(state.kept);
    expectOwedThenSettled(state, made, made[1]!);
  });

  it('stays owed until every canvas it is owed for is reset, not only the first', () => {
    const state = published(1);
    // Both the scratch (handed over from inside) and the destination (the unpublished snapshot) refuse to reset.
    const made = stickCanvases(0, 1);

    expect(copy(state.harness)).toBe(false);
    const owed = used(state.ledger).pending;
    expect(owed).toBeGreaterThan(0);

    stubbornSides.get(made[1]!)!.loosen();
    expect(copy(state.harness)).toBe(false);
    expect(used(state.ledger).pending).toBe(owed);

    stubbornSides.get(made[0]!)!.loosen();
    expect(copy(state.harness)).toBe(true);
    expect(used(state.ledger).pending).toBe(0);
  });

  it('gives the reservation straight back when the destination of a refused draw does reset', () => {
    const state = published();
    const made = stickCanvases();
    vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(
      () =>
        ({
          drawImage: () => {
            throw REFUSED;
          },
        }) as never
    );

    expect(() => copy(state.harness)).toThrow(REFUSED);

    expect(made[0]).toMatchObject({ width: 0, height: 0 });
    expect(used(state.ledger).pending).toBe(0);
    expect(copy(state.harness)).toBe(true);
  });
});
