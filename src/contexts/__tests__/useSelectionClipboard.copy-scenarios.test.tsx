/**
 * PEWORK-1538: ordinary Copy and Layer via Copy ask the shared workspace ledger before they allocate, for every kind of
 * selection. With the ledger one byte short of the figure (or one byte of pressure on an exact fit) a refused command
 * allocates nothing at all (no canvas of either kind, no readback, no release), discards no Gallery draft and leaves the
 * clipboard, the selection, the history and the layers as they were; at the exact figure it succeeds and returns every
 * reservation. Layer via Copy hands its snapshot to the append and releases it exactly once, on success and on a throw,
 * and never touches the clipboard a plain Copy kept.
 *
 * The harness is the paste admission fixture's: the store, the workspace, the append, the selection copy and the ledger
 * are real. Lives under src/, so no meta-test registration is needed.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
const appendFault = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
    // The dispatcher's first step of an append, before anything is published.
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      const fault = appendFault.next;
      appendFault.next = null;
      if (fault) throw fault;
      return actual.updateHistoryTimeline(...args);
    },
  };
});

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

import { loadDocumentFile } from '../image-load-save-utils.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  selectionCopySize,
} from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import type { Selection } from '../general-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOCS = ['paste-a', 'paste-b', 'paste-next'];

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
function bitmapOf(width: number, height: number, data: ArrayLike<number>): Bitmap {
  const pixels = new Uint8ClampedArray(data);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as Bitmap;
}

/** Every bitmap the decoder double handed out. */
let bitmaps: Bitmap[] = [];
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<Bitmap>>>;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  const bitmap = bitmapOf(image.width, image.height, image.data);
  bitmaps.push(bitmap);
  return bitmap;
};

function payloadFor(documentId: string, frame = FRAME): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    status: useCommandStatus(),
  };
}

function setup(frame = FRAME) {
  const hook = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('paste-a', frame) });
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const names = (harness: Harness) => Object.values(live(harness).layers).map((layer) => layer.name);
const snapshot = (harness: Harness) => {
  const state = live(harness);
  return {
    documentId: state.documentId,
    layers: names(harness),
    history: state.history.map((entry) => entry.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    clipboard: state.selectionClipboard,
  };
};
function pasted(harness: Harness) {
  const layer = Object.values(live(harness).layers).find((candidate) => candidate.id !== 'background')!;
  return { layer, pixels: [...readPixelSource(layer.bitmap)!.data] };
}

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
/** Other work holding `bytes` of the ledger until the returned function is called. */
function pressure(ledger: WorkspaceMemoryLedger, bytes: number) {
  const held = ledger.tryReserve(bytes);
  if (!held.ok) throw new Error('the pressure did not fit');
  const drain = () => {
    if (held.reservation.state === 'pending') held.reservation.fail();
  };
  // A case that fails before it drains must not leave the next one a ledger that cannot be replaced.
  drains.push(drain);
  return drain;
}
const drains: (() => void)[] = [];

/** Every OffscreenCanvas made from now on, with the size it was made at. */
function watchCanvases() {
  const made: { size: string; canvas: OffscreenCanvas }[] = [];
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        made.push({ size: `${width}x${height}`, canvas: this });
      }
    }
  );
  return made;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  bitmaps = [];
  appendFault.next = null;
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.mocked(loadDocumentFile).mockReset();
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const layerViaCopy = async (harness: Harness) => {
  let answer = false;
  await act(async () => {
    answer = await harness.result.current.clipboard.layerViaCopy();
  });
  return answer;
};

const square = (x: number, y: number, side: number) => [
  { x, y },
  { x: x + side, y },
  { x: x + side, y: y + side },
  { x, y: y + side },
];
const triangle = [
  { x: 1, y: 1 },
  { x: 7, y: 1 },
  { x: 1, y: 7 },
];
const rect = (x1: number, y1: number, x2: number, y2: number, metadata?: Selection['metadata']) =>
  createCommittedRectangleSelection({ id: 'selection', rect: { x1, y1, x2, y2 }, imageSize: SIZE, metadata })!;
const polygon = (
  contours: { x: number; y: number }[][],
  sourceTool: 'magic-wand' | 'polygonal-lasso' | 'freehand-lasso',
  metadata?: Selection['metadata']
) => createCommittedPolygonSelectionFromContours({ id: 'selection', points: contours, sourceTool, metadata })!;
const rasterMask = (metadata?: Selection['metadata']) => {
  const mask = new Uint8Array(64);
  for (let y = 2; y < 6; y += 1) for (let x = 2; x < 6; x += 1) mask[y * 8 + x] = (x + y) % 3 === 0 ? 0 : 1;
  const encoded = encodeRasterSelectionMask(mask, 8, 8, { x: 2, y: 2, width: 4, height: 4 })!;
  return createCommittedRasterSelection({
    id: 'selection',
    pos: { x: 2, y: 2, width: 4, height: 4 },
    rasterMask: encoded,
    sourceTool: 'magic-wand',
    metadata,
  })!;
};

/** What each shape allocates a pixel of its snapshot at once, from reading what the copy allocates. */
const KINDS: ReadonlyArray<readonly [string, () => Selection, number]> = [
  ['rectangle', () => rect(0, 0, 2, 2), 4],
  ['rectangle clipped by the document', () => rect(5, 5, 20, 20), 4],
  ['rectangle, feathered', () => rect(1, 1, 4, 4, { featherRadius: 1.5 } as never), 28],
  ['wand polygon', () => polygon([triangle], 'magic-wand'), 4],
  [
    'wand polygon larger than the document',
    () =>
      polygon(
        [
          [
            { x: -3, y: -3 },
            { x: 20, y: -3 },
            { x: -3, y: 20 },
          ],
        ],
        'magic-wand'
      ),
    4,
  ],
  ['two contours', () => polygon([square(0, 0, 3), square(4, 4, 3)], 'magic-wand'), 4],
  ['polygonal lasso', () => polygon([triangle], 'polygonal-lasso'), 18],
  ['freehand lasso, no antialiasing', () => polygon([triangle], 'freehand-lasso', { antiAlias: false } as never), 18],
  ['lasso, feathered', () => polygon([triangle], 'polygonal-lasso', { featherRadius: 2 } as never), 28],
  ['wand polygon, feathered', () => polygon([triangle], 'magic-wand', { featherRadius: 2 } as never), 28],
  ['raster mask', () => rasterMask(), 10],
  ['raster mask, feathered', () => rasterMask({ featherRadius: 1 } as never), 20],
];

function commit(harness: Harness, selection: Selection) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
    harness.result.current.dispatch({ type: 'COMMIT_SELECTION', payload: selection });
  });
}

/** Everything allocated from now on that a copy could be accused of: canvases of either kind and readbacks. */
function watchAllocations() {
  const made = watchCanvases();
  const elements = { canvases: 0, imageData: 0 };
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    if (tag === 'canvas') elements.canvases += 1;
    return create(tag, options);
  }) as typeof document.createElement);
  const real = PixelContext.prototype.getImageData;
  vi.spyOn(PixelContext.prototype, 'getImageData').mockImplementation(function (
    this: PixelContext,
    ...args: Parameters<typeof real>
  ) {
    elements.imageData += 1;
    return real.apply(this, args);
  });
  return { made, elements };
}

/** Beside its pixels a packed mask's decode takes these bytes: the 4x4 mask is 2 bytes, held three times over. */
const MASK_DECODE: Readonly<Record<string, number>> = { 'raster mask': 6, 'raster mask, feathered': 6 };
const ROWS = KINDS.flatMap(([name, make, bpp]) =>
  (['copy', 'layerViaCopy'] as const).map((op) => [`${name} / ${op}`, make, bpp, op, MASK_DECODE[name] ?? 0] as const)
);
const run = (harness: Harness, op: 'copy' | 'layerViaCopy') =>
  op === 'copy' ? Promise.resolve(copy(harness)) : layerViaCopy(harness);

describe.each(ROWS)('%s, ledger states', (_label, make, bpp, op, decodeBytes) => {
  const sizeOf = (selection: Selection) => selectionCopySize(selection, SIZE)!;
  // Copy asks for the snapshot and its scratch; Layer via Copy for at least the snapshot and the append's copy.
  const needed = (selection: Selection) => {
    const { width, height } = sizeOf(selection);
    const pixels = width * height;
    const scratch = pixels * bpp + decodeBytes;
    return op === 'copy' ? scratch : Math.max(scratch, 8 * pixels);
  };

  it('asks for exactly its scratch: it fits at the figure and returns every byte', async () => {
    const harness = setup();
    const selection = make();
    commit(harness, selection);
    const ledger = installLedger(needed(selection));
    expect(await run(harness, op)).toBe(true);
    // A plain copy stays charged for the snapshot the clipboard retains, a layer made by the copy for its own raster.
    const { width, height } = sizeOf(selection);
    expect(used(ledger)).toEqual({ live: width * height * 4, pending: 0 });
    if (op === 'copy') {
      // Held under the retained canvas itself, at that canvas's own size: the census adopts it by the same two.
      const { bitmap } = live(harness).selectionClipboard!;
      const capability = ledger.adopt(bitmap, bitmap.width * bitmap.height * 4);
      expect(used(ledger).live).toBe(width * height * 4);
      capability.release();
    } else expect(names(harness)).toHaveLength(2);
  });

  it.each([
    ['one byte short', 0, -1],
    ['one byte of pressure on an exact fit', 1, 0],
  ] as const)('%s: refuses before allocating anything, and changes nothing', async (_name, held, short) => {
    const harness = setup();
    const selection = make();
    commit(harness, selection);
    // Something to keep: an earlier clipboard, taken under no ledger.
    if (op === 'copy') expect(copy(harness)).toBe(true);
    const before = snapshot(harness);
    const kept = live(harness).selections.find((candidate) => candidate.id === 'selection');
    const draft = { discard: vi.fn(), preview: () => null };
    const unregister = registerFilterGalleryDraftOwner(draft);
    const ledger = installLedger(needed(selection) + short);
    if (held) pressure(ledger, held);
    const seen = watchAllocations();
    released.calls.length = 0;

    expect(await run(harness, op)).toBe(false);
    unregister();

    expect(seen.made).toEqual([]);
    expect(seen.elements).toEqual({ canvases: 0, imageData: 0 });
    expect(released.calls).toEqual([]);
    expect(draft.discard, 'a refusal comes before the gallery draft is discarded').not.toHaveBeenCalled();
    expect(snapshot(harness)).toEqual(before);
    expect(live(harness).selections.find((candidate) => candidate.id === 'selection')).toBe(kept);
    expect(harness.result.current.status?.refusal.message).toMatch(
      op === 'copy' ? /^Not copied: not enough memory/ : /^Layer not added: not enough memory/
    );
    expect(used(ledger)).toEqual({ live: 0, pending: held });
  });

  it('with no ledger it is not gated, and says nothing', async () => {
    const harness = setup();
    commit(harness, make());
    expect(await run(harness, op)).toBe(true);
    expect(harness.result.current.status).toBeNull();
  });
});

describe('Layer via Copy hands its snapshot to the append and gives it back once', () => {
  it.each(ROWS.filter((row) => row[3] === 'layerViaCopy'))(
    '%s: the layer keeps the pixels, the snapshot is released exactly once',
    async (_label, make) => {
      const harness = setup();
      const selection = make();
      commit(harness, selection);
      const draft = { discard: vi.fn(), preview: () => null };
      const unregister = registerFilterGalleryDraftOwner(draft);
      const ledger = installLedger(1 << 20);
      const seen = watchAllocations();
      released.calls.length = 0;

      expect(await layerViaCopy(harness)).toBe(true);
      unregister();

      const snapshotCanvas = seen.made[0]!.canvas;
      expect(released.calls.filter((canvas) => canvas === snapshotCanvas)).toHaveLength(0); // scoped retirement, not the legacy GC helper
      expect([snapshotCanvas.width, snapshotCanvas.height]).toEqual([0, 0]);
      expect(draft.discard).toHaveBeenCalled();
      const layer = pasted(harness).layer;
      expect(layer.bitmap).not.toBe(snapshotCanvas);
      expect(used(ledger).pending).toBe(0);
      expect(live(harness).selectionClipboard).toBeNull();
    }
  );

  it('a clipboard taken before it is untouched, and the snapshot is released once when the append is refused or throws', async () => {
    const harness = setup();
    commit(harness, rect(0, 0, 2, 2));
    expect(copy(harness)).toBe(true);
    const clipboard = live(harness).selectionClipboard!;
    const clipboardCanvas = clipboard.bitmap as unknown as { width: number; height: number };
    const [w, h] = [clipboardCanvas.width, clipboardCanvas.height];
    const ledger = installLedger(1 << 20);
    const seen = watchAllocations();
    released.calls.length = 0;

    appendFault.next = new Error('the append fails');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await layerViaCopy(harness)).toBe(false);
    logged.mockRestore();

    expect(released.calls.filter((canvas) => canvas === seen.made[0]!.canvas)).toHaveLength(0); // scoped retirement, not the legacy GC helper
    expect(live(harness).selectionClipboard).toBe(clipboard);
    expect([clipboardCanvas.width, clipboardCanvas.height]).toEqual([w, h]);
    expect(names(harness)).toHaveLength(1);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });
});

describe('ordinary Copy keeps the snapshot it makes', () => {
  it('retires a private canvas and refuses publication when the ledger changes in its constructor', () => {
    const harness = setup();
    commit(harness, rect(0, 0, 2, 2));
    const ledger = new WorkspaceMemoryLedger(1 << 20);
    const Real = globalThis.OffscreenCanvas;
    const made: OffscreenCanvas[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          made.push(this);
          setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
        }
      }
    );

    expect(() => copy(harness)).toThrow('Scratch workspace ledger changed during production');

    expect(made).toHaveLength(1);
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
    expect(live(harness).selectionClipboard).toBeNull();
    expect(
      live(harness).selections.find((selection) => selection.id === 'selection')?.metadata?.copiedAtVersion
    ).toBeUndefined();
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it('does not release the clipboard snapshot, and a later refused copy keeps it', () => {
    const harness = setup();
    commit(harness, rect(0, 0, 2, 2));
    released.calls.length = 0;
    expect(copy(harness)).toBe(true);
    const first = live(harness).selectionClipboard!;
    expect(released.calls).toEqual([]);
    expect([first.bitmap.width, first.bitmap.height]).toEqual([2, 2]);
    const ledger = installLedger(2 * 2 * 4 - 1);
    expect(copy(harness)).toBe(false);
    expect(live(harness).selectionClipboard).toBe(first);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it('a copy of nothing (a selection wholly outside the document) is not an admission question', () => {
    const harness = setup();
    commit(
      harness,
      polygon(
        [
          [
            { x: 20, y: 20 },
            { x: 30, y: 20 },
            { x: 20, y: 30 },
          ],
        ],
        'magic-wand'
      )
    );
    const ledger = installLedger(1);
    expect(copy(harness)).toBe(false);
    expect(harness.result.current.status).toBeNull();
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });
});

describe('the copy is measured in the canvas, where the snapshot is taken', () => {
  // A document whose frame starts left of and above the origin (after a canvas was extended): document and canvas
  // coordinates differ by the frame's origin, and the figure must be asked for the pixels the snapshot really has.
  const OFFSET = { x: -4, y: -4, width: SIZE.width, height: SIZE.height };
  const inTheCorner = () =>
    polygon(
      [
        [
          { x: -3, y: -3 },
          { x: 2, y: -3 },
          { x: -3, y: 2 },
        ],
      ],
      'magic-wand'
    );

  it.each(['copy', 'layerViaCopy'] as const)(
    '%s: the figure is the snapshot the copy takes, one byte less refuses',
    async (op) => {
      // The truth first: the snapshot a plain copy takes with no ledger at all.
      const truth = setup(OFFSET);
      commit(truth, inTheCorner());
      expect(copy(truth)).toBe(true);
      const { width, height } = live(truth).selectionClipboard!.bitmap;
      // Larger than the same selection clipped in document coordinates (2 x 2), which is what a wrong space would ask for.
      expect(width * height).toBeGreaterThan(4);
      const needed = (op === 'copy' ? 4 : 8) * width * height;

      const refused = setup(OFFSET);
      commit(refused, inTheCorner());
      const tight = installLedger(needed - 1);
      expect(await run(refused, op)).toBe(false);
      expect(used(tight)).toEqual({ live: 0, pending: 0 });
      expect(refused.result.current.status?.refusal.code).toBe('over-memory-budget');

      const fits = setup(OFFSET);
      commit(fits, inTheCorner());
      const exact = installLedger(needed);
      expect(await run(fits, op)).toBe(true);
      expect(used(exact).pending).toBe(0);
    }
  );
});

describe('Layer via Copy makes no canvas that a plain Copy of the same selection does not', () => {
  it.each(KINDS)('%s: the same canvases, the same readbacks', async (_name, make) => {
    const plainHarness = setup();
    commit(plainHarness, make());
    const layerHarness = setup();
    commit(layerHarness, make());
    const seen = watchAllocations();

    expect(copy(plainHarness)).toBe(true);
    const plain = { offscreen: seen.made.length, canvases: seen.elements.canvases, imageData: seen.elements.imageData };
    expect(await layerViaCopy(layerHarness)).toBe(true);
    const layered = {
      offscreen: seen.made.length - plain.offscreen,
      canvases: seen.elements.canvases - plain.canvases,
      imageData: seen.elements.imageData - plain.imageData,
    };

    // The layer takes the snapshot as it is (the append keeps its own immutable copy), so nothing is cloned first.
    expect(plain.offscreen + plain.canvases).toBeGreaterThan(0);
    expect(layered).toEqual(plain);
  });
});
