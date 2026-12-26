/**
 * PEWORK-1538: a Copy of a packed mask that lies wholly outside the document asks the ledger for nothing, because the
 * snapshot it would make has no size. It must not decode the mask to find that out.
 */
import type { ReactNode } from 'react';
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
import { createCommittedRasterSelection, createCommittedRectangleSelection } from '../../util/selection.ts';
import { decodeRasterSelectionMask, encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const drafts = vi.hoisted(() => ({ discard: vi.fn() }));
vi.mock('../../hooks/filter-gallery-draft.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/filter-gallery-draft.ts')>()),
  discardFilterGalleryDraftsBeforeLayerCommand: drafts.discard,
}));

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOC = 'outside-a';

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

function setup() {
  const harness = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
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
const live = (harness: Harness) => harness.result.current.store.getCurrentState();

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
  drafts.discard.mockClear();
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
});

const OUTSIDE = { x: 20, y: 20, width: 24, height: 24 };

/** Two masks that are not the selection's, so that the decode cache no longer holds the selection's own. */
function emptyDecodeCache() {
  for (const side of [3, 5]) {
    const decoy = createCommittedRasterSelection({
      id: `decoy-${side}`,
      pos: { x: 0, y: 0, width: side, height: side },
      rasterMask: encodeRasterSelectionMask(new Uint8Array(side * side).fill(1), side, side, {
        x: 0,
        y: 0,
        width: side,
        height: side,
      })!,
      sourceTool: 'magic-wand',
    })!;
    decodeRasterSelectionMask(decoy.rasterMask!);
  }
}

function outsideMask(): Selection {
  const mask = new Uint8Array(64 * 64);
  for (let y = OUTSIDE.y; y < OUTSIDE.y + OUTSIDE.height; y += 1)
    for (let x = OUTSIDE.x; x < OUTSIDE.x + OUTSIDE.width; x += 1) mask[y * 64 + x] = (x + y) % 3 === 0 ? 0 : 1;
  return createCommittedRasterSelection({
    id: 'outside',
    pos: OUTSIDE,
    rasterMask: encodeRasterSelectionMask(mask, 64, 64, OUTSIDE)!,
    sourceTool: 'magic-wand',
  })!;
}

describe('a mask wholly outside the document', () => {
  it('is the selection this test means: it has no snapshot, and the copy answers false', () => {
    const harness = setup();
    select(harness, outsideMask());
    installLedger(1 << 20);

    expect(copy(harness)).toBe(false);

    expect(live(harness).selectionClipboard).toBeNull();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });

  it('decodes nothing when the ledger has no room for its decode', () => {
    const harness = setup();
    select(harness, outsideMask());
    emptyDecodeCache();
    installLedger(0);
    const strings = vi.spyOn(globalThis, 'atob');

    expect(copy(harness)).toBe(false);

    expect(strings).not.toHaveBeenCalled();
  });

  it('leaves a Filter Gallery draft alone on copy to a new layer, which has nothing to copy', async () => {
    const harness = setup();
    select(harness, outsideMask());
    emptyDecodeCache();
    installLedger(1 << 20);
    const strings = vi.spyOn(globalThis, 'atob');

    let answer = true;
    await act(async () => {
      answer = await harness.result.current.clipboard.layerViaCopy();
    });

    expect(answer).toBe(false);
    expect(drafts.discard).not.toHaveBeenCalled();
    expect(strings).not.toHaveBeenCalled();
    expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
  });

  it('discards the draft before a copy to a new layer that does have pixels (control)', async () => {
    const harness = setup();
    installLedger(1 << 20);

    await act(async () => {
      await harness.result.current.clipboard.layerViaCopy();
    });

    expect(drafts.discard).toHaveBeenCalled();
  });
});
