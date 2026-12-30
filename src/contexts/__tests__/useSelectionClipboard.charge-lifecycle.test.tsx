/**
 * PEWORK-1538: the clipboard's hold over a long life and at the edges the copy, paste and census tests do not reach: a
 * hundred copies in a row, a store whose effects are undone and run again, an action that throws after it has already
 * cleared the clipboard, a copy whose last step throws, a ledger that turns the hold down, a store that goes while a paste
 * is still waiting for its decode.
 *
 * The hook, store, workspace and ledger are real; the bitmaps are instances of a class standing for `ImageBitmap`.
 */
import { Activity, useSyncExternalStore, type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOC = 'lifecycle-a';
const NEXT = 'lifecycle-b';
const A = 2 * 2 * 4;
const B = 3 * 3 * 4;

class FakeImageBitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  constructor(width: number, height: number, data: ArrayLike<number>) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(data);
  }
  close() {
    this.pixels.fill(0);
  }
}
const bitmapOf = (width: number, height: number, data: ArrayLike<number>) =>
  new FakeImageBitmap(width, height, data) as unknown as ImageBitmap;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  return bitmapOf(image.width, image.height, image.data);
};
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<ImageBitmap>>>;

function documentPayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: bitmapOf(8, 8, new Uint8ClampedArray(8 * 8 * 4).fill(200)),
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
  return { store, dispatch, layers: useLayers(), clipboard: useSelectionClipboard() };
}
const rect = (id: string, side: number) =>
  createCommittedRectangleSelection({ id, rect: { x1: 0, y1: 0, x2: side, y2: side }, imageSize: SIZE })!;

/** Hides the whole tree and shows it again: its layout effects are undone and run again over the same store. */
let shown = true;
const watchers = new Set<() => void>();
const setVisible = (next: boolean) => {
  shown = next;
  for (const watcher of watchers) watcher();
};
const subscribe = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};
function Tree({ children }: { children: ReactNode }) {
  const visible = useSyncExternalStore(subscribe, () => shown);
  return (
    <Activity mode={visible ? 'visible' : 'hidden'}>
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </Activity>
  );
}

function setup() {
  const harness = renderHook(useEditor, { wrapper: Tree });
  act(() => {
    harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: documentPayload(DOC) });
  });
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
  });
  select(harness, rect('a', 2));
  return harness;
}
type Harness = ReturnType<typeof renderHook<ReturnType<typeof useEditor>, unknown>>;
function select(harness: Harness, selection: Selection) {
  act(() => {
    harness.result.current.dispatch({ type: 'COMMIT_SELECTION', payload: selection });
  });
}
const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const send = (harness: Harness, action: Parameters<Harness['result']['current']['dispatch']>[0]) =>
  act(() => {
    harness.result.current.dispatch(action);
  });
const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const retained = (harness: Harness) => live(harness).selectionClipboard!.bitmap as object;

let ledger: WorkspaceMemoryLedger;
const mine: (() => void)[] = [];
function installLedger(budgetBytes = 1 << 20) {
  ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = () => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes, liveAllocations, openReservations } = ledger.snapshot();
  return {
    live: liveBytes,
    pending: unmaterializedBytes + headroomBytes,
    allocations: liveAllocations,
    open: openReservations,
  };
};
const isHeld = (identity: object, bytes: number) => {
  const before = ledger.snapshot().liveBytes;
  try {
    const capability = ledger.adopt(identity, bytes);
    const shared = ledger.snapshot().liveBytes === before;
    capability.release();
    return shared;
  } catch {
    return false;
  }
};

beforeEach(() => {
  shown = true;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
});
afterEach(() => {
  cleanup();
  for (const release of mine.splice(0)) release();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(DOC);
  getAssetRegistry().disposeDocument(NEXT);
});

describe('over a long life', () => {
  it('a hundred copies in a row leave one hold, no reservation and the ledger exactly as after the second', () => {
    const harness = setup();
    installLedger();
    select(harness, rect('b', 3));
    const dropped: object[] = [];
    let afterSecond: ReturnType<typeof used> | undefined;

    for (let cycle = 1; cycle <= 100; cycle += 1) {
      send(harness, { type: 'SET_ACTIVE_SELECTION', payload: cycle % 2 ? 'a' : 'b' });
      expect(copy(harness)).toBe(true);
      const bytes = cycle % 2 ? A : B;
      expect(used()).toEqual({ live: bytes, pending: 0, allocations: 1, open: 0 });
      if (cycle === 2) afterSecond = used();
      if (cycle === 100) expect(used()).toEqual(afterSecond);
      if (cycle > 1) dropped.push(retained(harness));
    }

    // Every canvas the clipboard let go of is gone from the ledger, not only the one before the last.
    expect(dropped).toHaveLength(99);
    for (const [index, canvas] of dropped.slice(0, -1).entries()) {
      expect(isHeld(canvas, index % 2 ? A : B), `copy ${index + 2}`).toBe(false);
    }
  });

  it('a store that is hidden and shown again, its effects undone and run again, holds what it copies afterwards', () => {
    const harness = setup();
    installLedger();
    act(() => setVisible(false));
    act(() => setVisible(true));

    expect(copy(harness)).toBe(true);

    expect(used()).toEqual({ live: A, pending: 0, allocations: 1, open: 0 });
    expect(isHeld(retained(harness), A)).toBe(true);
    harness.unmount();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });
});

describe('at the edges', () => {
  it('a copy whose last step throws, after the clipboard is published, has charged the canvas the clipboard names', () => {
    const harness = setup();
    installLedger();
    // The selection's record is read once more by the step that marks it copied; from the moment the clipboard's canvas has
    // taken its place in the ledger, that read throws.
    let armed = false;
    const record = live(harness).selections[0]!;
    const metadata = record.metadata;
    const tryReserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...args: Parameters<typeof tryReserve>) => {
      const granted = tryReserve(...args);
      if (!granted.ok) return granted;
      const materialize = granted.reservation.materialize.bind(granted.reservation);
      return {
        ...granted,
        reservation: {
          ...granted.reservation,
          materialize: (identity: object) => {
            const capability = materialize(identity);
            armed = true;
            return capability;
          },
        },
      } as typeof granted;
    });
    Object.defineProperty(record, 'metadata', {
      configurable: true,
      enumerable: true,
      get() {
        if (armed) throw new Error('the selection record is gone');
        return metadata;
      },
    });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(copy(harness)).toBe(true);
    expect(logged).toHaveBeenCalledWith(
      'Clipboard was accepted but the selection mark failed',
      expect.objectContaining({ message: 'the selection record is gone' })
    );
    // The clipboard was published before the throw, so it names a canvas, and that canvas is charged.
    expect(isHeld(retained(harness), A)).toBe(true);
    expect(used()).toEqual({ live: A, pending: 0, allocations: 1, open: 0 });
    harness.unmount();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });

  it('an action that throws after it replaced the document and cleared the clipboard still gives the hold back', () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const registry = getAssetRegistry();
    const dispose = registry.disposeDocument.bind(registry);
    // The disposal starts, ends the document's generation, and then throws: the store publishes the replacement and raises
    // the fault afterwards.
    const faulty = vi.spyOn(registry, 'disposeDocument').mockImplementationOnce((id: string) => {
      dispose(id);
      throw new Error('late disposal fault');
    });
    const payload = documentPayload(NEXT);

    let thrown: unknown;
    act(() => {
      try {
        harness.result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: { ...payload, updates: { ...payload.updates, selectionClipboard: null } },
        });
      } catch (error) {
        thrown = error;
      }
    });

    faulty.mockRestore();
    expect(thrown).toMatchObject({ message: 'late disposal fault' });
    expect(live(harness).documentId).toBe(NEXT);
    expect(live(harness).selectionClipboard).toBeNull();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });

  it('a ledger-known canvas alias is refused without disturbing the old clipboard or alias', () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const previous = live(harness).selectionClipboard;
    select(harness, rect('b', 3));
    // The new canvas is already known to the ledger at another size when the copy tries to take it over.
    const Real = globalThis.OffscreenCanvas;
    let alias: OffscreenCanvas | undefined;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          alias = this;
          const capability = ledger.adopt(this, 1);
          mine.push(() => capability.release());
        }
      }
    );

    expect(copy(harness)).toBe(false);

    expect(live(harness).selectionClipboard).toBe(previous);
    expect([alias?.width, alias?.height]).toEqual([3, 3]);
    expect(used()).toEqual({ live: A + 1, pending: 0, allocations: 2, open: 0 });
    expect(isHeld(retained(harness), A)).toBe(true);
  });

  it('a store that goes while a paste waits for its decode: the paste gives its hold back when it ends, and nothing is left', async () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const source = retained(harness);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    decode.mockImplementationOnce(async (input) => {
      const bitmap = await copyPixels(input);
      await gate;
      return bitmap;
    });
    let paste!: Promise<boolean>;
    act(() => {
      paste = harness.result.current.clipboard.pasteSelectionClipboard();
    });
    expect(used()).toEqual({ live: 2 * A, pending: A, allocations: 2, open: 1 });

    harness.unmount();
    // The store's own hold went with it; the paste still holds the raster it started from, and its reservation.
    expect(used()).toEqual({ live: 2 * A, pending: A, allocations: 2, open: 1 });
    expect(isHeld(source, A)).toBe(true);

    await act(async () => {
      finish();
      await paste;
    });

    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });
});
