/**
 * PEWORK-1538: what a Copy and a Layer via Copy do for a selection that lies wholly outside the document, in each of the
 * nine kinds the admission figure is swept over, against the same selection partly inside the document.
 *
 * Wholly outside, the snapshot has no size and nothing is asked of the ledger: the answer is false whatever the ledger has
 * left, nothing is decoded or allocated, no refusal is shown (an earlier one is taken down), the clipboard, the layers and
 * History are as they were, and a Filter Gallery draft is left alone. Partly inside, the figure still covers the whole
 * decode of a packed mask, and the copy goes ahead when it fits.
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
import { probeSelectionCopy } from '../selection-copy-admission.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  selectionCopySize,
} from '../../util/selection.ts';
import { decodeRasterSelectionMask, encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Point, Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// This file observes `atob`, so packed masks are decoded through it here, also on an engine that needs no string
// (PEWORK-2094).
Reflect.deleteProperty(Uint8Array, 'fromBase64');

const drafts = vi.hoisted(() => ({ discard: vi.fn() }));
vi.mock('../../hooks/filter-gallery-draft.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/filter-gallery-draft.ts')>()),
  discardFilterGalleryDraftsBeforeLayerCommand: drafts.discard,
}));

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOC = 'empty-copy-a';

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

function documentPayload(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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
    documentId: DOC,
    history: [
      {
        id: `open-${DOC}`,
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
  return { store, dispatch, layers: useLayers(), clipboard: useSelectionClipboard(), status: useCommandStatus() };
}
type Harness = ReturnType<typeof renderHook<ReturnType<typeof useEditor>, unknown>>;

function setup(): Harness {
  const harness = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: documentPayload() });
  });
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
  });
  return harness;
}
const select = (harness: Harness, selection: Selection) =>
  act(() => {
    harness.result.current.dispatch({ type: 'COMMIT_SELECTION', payload: selection });
  });
const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const layerViaCopy = async (harness: Harness) => {
  let answer = true;
  await act(async () => {
    answer = await harness.result.current.clipboard.layerViaCopy();
  });
  return answer;
};
const state = (harness: Harness) => {
  const current = live(harness);
  return {
    layers: Object.keys(current.layers),
    history: current.history.map((entry) => entry.id),
    historyIndex: current.historyIndex,
    clipboard: current.selectionClipboard,
  };
};

let ledger: WorkspaceMemoryLedger;
function installLedger(budgetBytes: number) {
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
/** What a plain Copy of `selection` asks of an unlimited ledger at once: the figure admission holds it to. */
function figureOf(selection: Selection, appends: 'keeps-the-snapshot' | 'appends-a-layer'): number {
  const probe = new WorkspaceMemoryLedger(Number.MAX_SAFE_INTEGER);
  setExportMemoryPolicy({ ledger: probe, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const reserve = vi.spyOn(probe, 'tryReserve');
  const size = selectionCopySize({ ...selection, pos: selection.pos }, SIZE)!;
  expect(probeSelectionCopy(selection, size, appends)).toBeNull();
  const [final, extra = 0] = reserve.mock.calls[0]!;
  reserve.mockRestore();
  setExportMemoryPolicy(null);
  return final + extra;
}

beforeEach(() => {
  drafts.discard.mockClear();
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source);
      if (!image) throw new Error('Cannot copy a source without pixels');
      return bitmapOf(image.width, image.height, image.data);
    })
  );
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
});
afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(DOC);
});

type Kind =
  | 'rect'
  | 'rect-feathered'
  | 'wand-polygon'
  | 'wand-polygon-feathered'
  | 'lasso'
  | 'lasso-feathered'
  | 'multi-lasso'
  | 'raster'
  | 'raster-feathered';
const KINDS: readonly Kind[] = [
  'rect',
  'rect-feathered',
  'wand-polygon',
  'wand-polygon-feathered',
  'lasso',
  'lasso-feathered',
  'multi-lasso',
  'raster',
  'raster-feathered',
];
const SIDE = 24;
/** The top-left corner of a selection: far from the 8x8 document, or across its top-left corner. */
const PLACES = { outside: { x: 30, y: 30 }, partly: { x: -12, y: -12 } } as const;

const square = (at: Point, side = SIDE): Point[] => [
  { x: at.x, y: at.y },
  { x: at.x + side, y: at.y },
  { x: at.x + side, y: at.y + side },
  { x: at.x, y: at.y + side },
];

/** A mask of its own contents, so that no two selections of a run decode the same one. */
let maskSerial = 0;
function selectionOf(kind: Kind, place: keyof typeof PLACES, id = 's'): Selection {
  const at = PLACES[place];
  const metadata = kind.endsWith('feathered') ? { featherRadius: 3, antiAlias: true } : undefined;
  const area = { x: at.x, y: at.y, width: SIDE, height: SIDE };
  if (kind === 'rect' || kind === 'rect-feathered') {
    // Built inside the document, then moved: a rectangle is clipped to the document when it is made.
    const inside = createCommittedRectangleSelection({
      id,
      rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
      imageSize: SIZE,
      metadata,
    })!;
    return { ...inside, pos: area };
  }
  if (kind === 'raster' || kind === 'raster-feathered') {
    maskSerial += 1;
    const mask = new Uint8Array(SIDE * SIDE);
    for (let i = 0; i < mask.length; i += 1) mask[i] = (i + maskSerial) % 5 === 0 ? 0 : 1;
    const encoded = encodeRasterSelectionMask(mask, SIDE, SIDE, { x: 0, y: 0, width: SIDE, height: SIDE })!;
    const selection = createCommittedRasterSelection({
      id,
      pos: { x: 0, y: 0, width: SIDE, height: SIDE },
      rasterMask: encoded,
      sourceTool: 'magic-wand',
      metadata,
    })!;
    return { ...selection, pos: area };
  }
  const points =
    kind === 'multi-lasso'
      ? [square(at, SIDE / 2), square({ x: at.x + SIDE / 2, y: at.y + SIDE / 2 }, SIDE / 2)]
      : [square(at)];
  return createCommittedPolygonSelectionFromContours({
    id,
    points,
    sourceTool: kind.startsWith('wand') ? 'magic-wand' : 'polygonal-lasso',
    metadata,
  })!;
}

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
const isRaster = (kind: Kind) => kind === 'raster' || kind === 'raster-feathered';

describe.each(KINDS)('%s', (kind) => {
  it('is what this block means: wholly outside it has no size, partly inside it has one', () => {
    expect(selectionCopySize(selectionOf(kind, 'outside'), SIZE)).toBeNull();
    expect(selectionCopySize(selectionOf(kind, 'partly'), SIZE)).not.toBeNull();
  });

  describe('wholly outside the document', () => {
    it.each([0, 1 << 20])('Copy answers false, decodes and allocates nothing, with a ledger of %d bytes', (budget) => {
      const harness = setup();
      select(harness, selectionOf(kind, 'outside'));
      emptyDecodeCache();
      installLedger(budget);
      const before = state(harness);
      const strings = vi.spyOn(globalThis, 'atob');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(copy(harness)).toBe(false);

      expect(strings).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
      expect(state(harness)).toEqual(before);
      expect(harness.result.current.status).toBeNull();
      expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
    });

    it('Copy takes down an earlier memory refusal, which it did not cause, and keeps what the clipboard held', () => {
      const harness = setup();
      installLedger(2 * 2 * 4);
      select(harness, selectionOf('rect', 'partly'));
      expect(copy(harness)).toBe(false);
      expect(harness.result.current.status?.refusal.message).toMatch(/^Not copied: not enough memory/);
      act(() => {
        harness.result.current.dispatch({
          type: 'COMMIT_SELECTION',
          payload: createCommittedRectangleSelection({
            id: 'small',
            rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
            imageSize: SIZE,
          })!,
        });
      });
      expect(copy(harness)).toBe(true);
      const kept = live(harness).selectionClipboard;
      expect(kept).not.toBeNull();
      expect(harness.result.current.status).toBeNull();
      select(harness, selectionOf('rect', 'partly', 'partly-again'));
      expect(copy(harness)).toBe(false);
      expect(harness.result.current.status).not.toBeNull();

      select(harness, selectionOf(kind, 'outside', 'outside'));
      expect(copy(harness)).toBe(false);

      expect(harness.result.current.status).toBeNull();
      expect(live(harness).selectionClipboard).toBe(kept);
    });

    it('Layer via Copy takes down an earlier memory refusal, which it did not cause', async () => {
      const harness = setup();
      installLedger(0);
      select(harness, selectionOf('rect', 'partly', 'partly'));
      expect(await layerViaCopy(harness)).toBe(false);
      expect(harness.result.current.status?.refusal.message).toMatch(/^Layer not added: not enough memory/);
      expect(drafts.discard).not.toHaveBeenCalled();

      select(harness, selectionOf(kind, 'outside', 'outside'));
      expect(await layerViaCopy(harness)).toBe(false);

      expect(harness.result.current.status).toBeNull();
      expect(drafts.discard).not.toHaveBeenCalled();
    });

    it.each([0, 1 << 20])(
      'Layer via Copy answers false and leaves the draft alone, with a ledger of %d bytes',
      async (budget) => {
        const harness = setup();
        select(harness, selectionOf(kind, 'outside'));
        emptyDecodeCache();
        installLedger(budget);
        const before = state(harness);
        const strings = vi.spyOn(globalThis, 'atob');

        expect(await layerViaCopy(harness)).toBe(false);

        expect(drafts.discard).not.toHaveBeenCalled();
        expect(strings).not.toHaveBeenCalled();
        expect(state(harness)).toEqual(before);
        expect(harness.result.current.status).toBeNull();
        expect(used()).toEqual({ live: 0, pending: 0, allocations: 0, open: 0 });
      }
    );
  });

  describe('partly inside the document', () => {
    it('Copy is refused before anything is decoded when the figure does not fit, and goes ahead when it does', () => {
      const harness = setup();
      const selection = selectionOf(kind, 'partly');
      select(harness, selection);
      const figure = figureOf(selection, 'keeps-the-snapshot');
      emptyDecodeCache();
      const strings = vi.spyOn(globalThis, 'atob');

      installLedger(figure - 1);
      expect(copy(harness)).toBe(false);
      expect(harness.result.current.status?.refusal.message).toMatch(/^Not copied: not enough memory/);
      expect(strings).not.toHaveBeenCalled();
      expect(live(harness).selectionClipboard).toBeNull();

      installLedger(figure);
      expect(copy(harness)).toBe(true);
      expect(live(harness).selectionClipboard).not.toBeNull();
      // A mask is decoded whole, however little of it the document keeps.
      expect(strings.mock.calls.length > 0).toBe(isRaster(kind));
    });

    it('Layer via Copy discards the draft and appends a layer when the figure fits', async () => {
      const harness = setup();
      const selection = selectionOf(kind, 'partly');
      select(harness, selection);
      installLedger(figureOf(selection, 'appends-a-layer'));

      expect(await layerViaCopy(harness)).toBe(true);

      expect(drafts.discard).toHaveBeenCalled();
      expect(Object.keys(live(harness).layers)).toHaveLength(2);
    });
  });
});

describe('a rectangle that carries a mask', () => {
  const carrying = (place: keyof typeof PLACES): Selection => {
    const mask = selectionOf('raster', place);
    return { ...selectionOf('rect', place), rasterMask: mask.rasterMask };
  };

  it('is copied by its rectangle, without decoding the mask', () => {
    const harness = setup();
    select(harness, carrying('partly'));
    emptyDecodeCache();
    installLedger(1 << 20);
    const strings = vi.spyOn(globalThis, 'atob');

    expect(copy(harness)).toBe(true);

    expect(strings).not.toHaveBeenCalled();
    expect(live(harness).selectionClipboard).not.toBeNull();
  });

  it('copies nothing when it lies outside the document, and still decodes nothing', () => {
    const harness = setup();
    select(harness, carrying('outside'));
    emptyDecodeCache();
    installLedger(0);
    const strings = vi.spyOn(globalThis, 'atob');

    expect(copy(harness)).toBe(false);

    expect(strings).not.toHaveBeenCalled();
    expect(harness.result.current.status).toBeNull();
  });
});

describe('a selection of one pixel', () => {
  const onePixel = () =>
    createCommittedRectangleSelection({ id: 'one', rect: { x1: 1, y1: 1, x2: 2, y2: 2 }, imageSize: SIZE })!;

  it('is copied: a snapshot of one pixel is a snapshot, not nothing', () => {
    const harness = setup();
    select(harness, onePixel());
    installLedger(1 << 20);

    expect(selectionCopySize(onePixel(), SIZE)).toEqual({ width: 1, height: 1 });
    expect(copy(harness)).toBe(true);

    expect(live(harness).selectionClipboard).toMatchObject({ pos: { width: 1, height: 1 } });
  });

  it('is copied to a new layer', async () => {
    const harness = setup();
    select(harness, onePixel());
    installLedger(1 << 20);

    expect(await layerViaCopy(harness)).toBe(true);

    expect(Object.keys(live(harness).layers)).toHaveLength(2);
  });
});
