/**
 * PEWORK-1624: a paste ends by giving back its private clone's backing store and the hold it took on the clipboard's own
 * raster. An accepted edit stays accepted, but a clone whose dimension setter refuses retains its own physical charge
 * and blocks new producers until that exact clone settles.
 *
 * The hook, store, workspace and ledger are real; the bitmaps are instances of a class standing for `ImageBitmap`. Only the
 * private clone is made to refuse.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pageView } from '../open-physical-scope.ts';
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

/** Set by a test to make the clone the paste takes of the clipboard refuse to be reset, or to throw once it exists. */
let onClone: ((canvas: { width: number; height: number }) => void) | null = null;
/** Set by a test to make the clone fail before anything is allocated, as a canvas constructor that throws would. */
let beforeClone: (() => void) | null = null;
vi.mock('../../util/selection.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../util/selection.ts')>();
  return {
    ...original,
    cloneBitmapToCanvas: (...args: Parameters<typeof original.cloneBitmapToCanvas>) => {
      beforeClone?.();
      const canvas = original.cloneBitmapToCanvas(...args);
      onClone?.(canvas);
      return canvas;
    },
  };
});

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

function Tree({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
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
beforeEach(() => {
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

/** Makes each named side of the clone throw when it is set to zero, and records every attempt at a reset. */
function refuseReset(sides: readonly ('width' | 'height')[], attempts: string[]) {
  let blocked = true;
  onClone = (canvas) => {
    for (const side of ['width', 'height'] as const) {
      let value = canvas[side];
      Object.defineProperty(canvas, side, {
        configurable: true,
        enumerable: true,
        get: () => value,
        set(next: number) {
          if (next === 0) attempts.push(side);
          if (blocked && next === 0 && sides.includes(side)) throw new Error(`the ${side} would not reset`);
          value = next;
        },
      });
    }
  };
  return () => {
    blocked = false;
  };
}

const paste = async (harness: Harness) => {
  let answer: boolean | undefined;
  await act(async () => {
    answer = await harness.result.current.clipboard.pasteSelectionClipboard();
  });
  return answer;
};

/** Replaces the clipboard with the second selection's: whatever still pinned the first raster stays charged. */
function replaceClipboard(harness: Harness) {
  select(harness, rect('b', 3));
  send(harness, { type: 'SET_ACTIVE_SELECTION', payload: 'b' });
  expect(copy(harness)).toBe(true);
}

afterEach(() => {
  onClone = null;
  beforeClone = null;
});

describe('a paste whose private clone cannot be reset', () => {
  it.each([
    { name: 'nothing refuses', sides: [] as const, tried: ['width', 'height'] },
    { name: 'the width refuses', sides: ['width'] as const, tried: ['width', 'height'] },
    { name: 'the height refuses', sides: ['height'] as const, tried: ['width', 'height'] },
    { name: 'both refuse', sides: ['width', 'height'] as const, tried: ['width', 'height'] },
  ])('is accepted, tries both sides and gives back the hold when $name', async ({ sides, tried }) => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const attempts: string[] = [];
    const loosen = refuseReset(sides, attempts);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await paste(harness)).toBe(true);

    expect(attempts).toEqual(tried);
    if (sides.length) {
      expect(error).toHaveBeenCalledWith('Clipboard clone retirement remains unsettled', expect.any(Error));
      expect(used()).toEqual({ live: 3 * A, pending: 0, allocations: 3, open: 0 });
      const before = harness.result.current.store.getCurrentState().selectionClipboard;
      expect(copy(harness)).toBe(false);
      expect(harness.result.current.store.getCurrentState().selectionClipboard).toBe(before);
      expect(used()).toEqual({ live: 3 * A, pending: 0, allocations: 3, open: 0 });
    } else {
      expect(error).not.toHaveBeenCalled();
    }
    loosen();
    // Exact fault is removed, only then can another allocation start.
    replaceClipboard(harness);
    expect(used()).toEqual({ live: A + B, pending: 0, allocations: 2, open: 0 });
    harness.unmount();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });
});

it('also retains physical clone debt without numerical accounting and permits a fresh request only after reset', async () => {
  const harness = setup();
  expect(copy(harness)).toBe(true);
  const attempts: string[] = [];
  const loosen = refuseReset(['width', 'height'], attempts);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await paste(harness)).toBe(true);
    expect(attempts.slice(0, 2)).toEqual(['width', 'height']);
    expect(pageView().retryUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('independent producer')).toBeNull();
    const before = harness.result.current.store.getCurrentState().selectionClipboard;
    expect(copy(harness)).toBe(false);
    expect(harness.result.current.store.getCurrentState().selectionClipboard).toBe(before);
    expect(await paste(harness)).toBe(false);
    loosen();
    onClone = null;
    expect(await paste(harness)).toBe(true);
    expect(pageView().retryUnsettledMemory()).toBe(false);
  } finally {
    loosen();
    pageView().retryUnsettledMemory();
    harness.unmount();
  }
});

describe.each([
  {
    stage: 'before drawing the admitted clone',
    fail: (failure: Error) => {
      beforeClone = () => {
        throw failure;
      };
    },
  },
  {
    stage: 'after the clone exists and was drawn',
    fail: (failure: Error) => {
      onClone = () => {
        throw failure;
      };
    },
  },
])('a paste whose private clone fails $stage', ({ fail }) => {
  it('answers false, reports the failure once and gives back the hold it took on the clipboard', async () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const failure = new Error('the clone failed');
    fail(failure);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await paste(harness)).toBe(false);
    onClone = null;
    beforeClone = null;

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('Unable to paste selection clipboard', failure);
    // The hold is taken before the clone and goes back whether or not a clone exists. The first clipboard goes when the
    // second is copied; a hold the failed paste kept on it would stay charged after that. No layer was made, so only the
    // second clipboard stays.
    replaceClipboard(harness);
    expect(used()).toEqual({ live: B, pending: 0, allocations: 1, open: 0 });
    harness.unmount();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });
});
