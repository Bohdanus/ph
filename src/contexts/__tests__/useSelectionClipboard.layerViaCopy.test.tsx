import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockCanvas, createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { PathPixelCanvas, stubPathPixelCanvas } from '@/__tests__/fixtures/pathPixelCanvas.ts';
import { stubPixelOffscreenCanvas } from '@/__tests__/fixtures/pixelCanvas.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { Selection, SelectionClipboard } from '../general-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import * as selectionUtils from '../../util/selection.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { acceptPaintedPresentation, markPaintedDocument, markPresentationUnavailable } from '../painted-document.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import * as openAdmissionGate from '../open-admission-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';

const dispatchMock = vi.hoisted(() => vi.fn());
const clipboardChargeMock = vi.hoisted(() => {
  const holds: Array<[object, { release(): void }]> = [];
  return {
    holds,
    hold: (raster: object, lease: { release(): void }) => {
      holds.push([raster, lease]);
    },
    borrow: (_ledger: object, _raster: object) => () => undefined,
  };
});

type CreateLayerInput = { bitmap: unknown; name: string; pos: { x: number; y: number; width: number; height: number } };

const createLayerFromBitmapMock = vi.hoisted(() => vi.fn(async () => true));

const storeState = vi.hoisted(
  (): {
    activeSelectionId: string | null;
    canvasRef: { current: unknown };
    documentId: string;
    documentRevision: number;
    isStoreMounted: boolean;
    documentFrame: DocumentFrame | undefined;
    layers: Record<string, { name: string }> | undefined;
    selectionClipboard: SelectionClipboard | null;
    selections: Selection[];
    totalSize: { width: number; height: number };
  } => ({
    activeSelectionId: null,
    canvasRef: { current: null },
    documentId: 'document-1',
    documentRevision: 0,
    isStoreMounted: true,
    documentFrame: undefined,
    layers: undefined,
    selectionClipboard: null,
    selections: [],
    totalSize: { width: 100, height: 100 },
  })
);

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [
    {
      activeSelectionId: storeState.activeSelectionId,
      canvasRef: storeState.canvasRef,
      getCurrentState: () => storeState,
      isStoreMounted: () => storeState.isStoreMounted,
      isWorkspaceShell: () => false,
      documentId: storeState.documentId,
      documentRevision: storeState.documentRevision,
      documentFrame: storeState.documentFrame,
      layers: storeState.layers,
      selectionClipboard: storeState.selectionClipboard,
      selectionClipboardCharge: clipboardChargeMock,
      selections: storeState.selections,
      totalSize: storeState.totalSize,
    },
    dispatchMock,
  ],
}));

vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    createLayerFromBitmap: createLayerFromBitmapMock,
  }),
}));

// `useStore` is mocked, so the hook needs no provider and can be driven straight
// through `renderHook`.
function renderProbe() {
  return renderHook(() => useSelectionClipboard()).result.current;
}

function createLayerInputs(): CreateLayerInput[] {
  return (createLayerFromBitmapMock.mock.calls as unknown as [CreateLayerInput][]).map(([input]) => input);
}

function polygonSelection(overrides: Partial<Selection> = {}): Selection {
  return {
    id: 'selection-1',
    isActive: true,
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool: 'freehand-lasso',
    points: [
      [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 30, y: 40 },
        { x: 0, y: 40 },
      ],
    ],
    pos: { x: 10, y: 20, width: 30, height: 40 },
    ...overrides,
  };
}

beforeEach(() => {
  dispatchMock.mockClear();
  clipboardChargeMock.holds.length = 0;
  dispatchMock.mockImplementation((action: { type: string; payload?: SelectionClipboard }) => {
    if (action.type === 'SET_SELECTION_CLIPBOARD' && action.payload) storeState.selectionClipboard = action.payload;
  });
  setExportMemoryPolicy(null);
  createLayerFromBitmapMock.mockClear();
  storeState.documentId = 'document-1';
  storeState.documentRevision = 0;
  storeState.isStoreMounted = true;
  createLayerFromBitmapMock.mockImplementation(async () => true);
  storeState.activeSelectionId = null;
  storeState.canvasRef = { current: createMockCanvas({ width: 100, height: 100 }) };
  storeState.documentFrame = undefined;
  storeState.layers = undefined;
  storeState.selectionClipboard = null;
  storeState.selections = [polygonSelection()];
  storeState.totalSize = { width: 100, height: 100 };
});

afterEach(() => {
  setExportMemoryPolicy(null);
});

describe('useSelectionClipboard copy guards', () => {
  it('refuses both readers until the canvas has the live photo’s paint', async () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    const canvas = storeState.canvasRef.current as HTMLCanvasElement;
    markPaintedDocument(canvas, 'other');
    expect(api.copyActiveSelection()).toBe(false);
    await expect(api.layerViaCopy()).resolves.toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();

    markPaintedDocument(canvas, storeState.documentId);
    expect(api.copyActiveSelection()).toBe(true);
    await expect(api.layerViaCopy()).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledTimes(1);
  });

  it('checks Layer via Copy on both sides of Gallery discard', async () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    const canvas = storeState.canvasRef.current as HTMLCanvasElement;
    const discard = vi.fn(() => markPaintedDocument(canvas, 'other'));
    const unregister = registerFilterGalleryDraftOwner({ discard, preview: () => null });
    try {
      markPaintedDocument(canvas, 'other');
      await expect(api.layerViaCopy()).resolves.toBe(false);
      expect(discard).not.toHaveBeenCalled();
      markPaintedDocument(canvas, storeState.documentId);
      await expect(api.layerViaCopy()).resolves.toBe(false);
      expect(discard).toHaveBeenCalledTimes(1);
      expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('refuses both readers while the canvas cannot be read as the accepted presentation, and reads it again once an accepted paint covers it', async () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    const canvas = storeState.canvasRef.current as HTMLCanvasElement;
    markPaintedDocument(canvas, storeState.documentId);
    // A History command could not put its old pixels back: what the canvas holds is a paint the state does not.
    markPresentationUnavailable(canvas, {});
    expect(api.copyActiveSelection()).toBe(false);
    await expect(api.layerViaCopy()).resolves.toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    // A mark is not an acceptance.
    expect(markPaintedDocument(canvas, storeState.documentId)).toBe(false);
    expect(api.copyActiveSelection()).toBe(false);

    expect(acceptPaintedPresentation(canvas, storeState.documentId, () => true)).toBe(true);
    expect(api.copyActiveSelection()).toBe(true);
    await expect(api.layerViaCopy()).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledTimes(1);
  });

  it('refuses Layer via Copy when Gallery discard leaves the canvas unavailable', async () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    const canvas = storeState.canvasRef.current as HTMLCanvasElement;
    markPaintedDocument(canvas, storeState.documentId);
    const discard = vi.fn(() => markPresentationUnavailable(canvas, {}));
    const unregister = registerFilterGalleryDraftOwner({ discard, preview: () => null });
    try {
      await expect(api.layerViaCopy()).resolves.toBe(false);
      expect(discard).toHaveBeenCalledTimes(1);
      expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('rejects a retained Copy callback even when the canvas still matches that callback', () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    markPaintedDocument(storeState.canvasRef.current as HTMLCanvasElement, storeState.documentId);
    storeState.documentId = 'other';
    expect(api.copyActiveSelection()).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('reports failure without dispatching when the requested selection is null', () => {
    const api = renderProbe();

    expect(api.copyActiveSelection(null)).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('falls back to the active selection when the argument is omitted', () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();

    // `copyActiveSelection` has a default parameter, so an omitted argument is
    // the active selection rather than a missing selection.
    expect(api.copyActiveSelection()).toBe(true);
    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: expect.objectContaining({ sourceSelectionId: 'selection-1' }),
    });
  });

  it('reports failure without dispatching when no selection is active at all', () => {
    storeState.selections = [];
    storeState.activeSelectionId = null;
    const api = renderProbe();

    expect(api.hasActiveSelection).toBe(false);
    expect(api.copyActiveSelection()).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('reports failure without dispatching when the selection cannot be snapshotted', () => {
    // A degenerate polygon (fewer than three points) has no copyable region.
    storeState.selections = [
      polygonSelection({
        points: [
          [
            { x: 0, y: 0 },
            { x: 5, y: 5 },
          ],
        ],
      }),
    ];
    const api = renderProbe();

    expect(api.copyActiveSelection()).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('reports failure without dispatching when no canvas is mounted', () => {
    storeState.canvasRef = { current: null };
    const api = renderProbe();

    expect(api.copyActiveSelection()).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('refuses a same-id selection replacement that happens while the snapshot is drawn', () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();
    const original = selectionUtils.copySelectionToCanvas;
    const spy = vi.spyOn(selectionUtils, 'copySelectionToCanvas').mockImplementation((...args) => {
      const snapshot = original(...args);
      storeState.selections = [polygonSelection({ id: 'selection-1', pos: { x: 2, y: 3, width: 20, height: 21 } })];
      return snapshot;
    });
    try {
      expect(api.copyActiveSelection()).toBe(false);
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(storeState.selectionClipboard).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps an accepted clipboard when dispatch observers change policy and then throw', () => {
    stubPixelOffscreenCanvas();
    const ledger = new WorkspaceMemoryLedger(1_000_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    const api = renderProbe();
    const observerFailure = new Error('clipboard observer failed');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let restoreLedgerGetter: (() => void) | undefined;
    dispatchMock.mockImplementationOnce((action: { type: string; payload?: SelectionClipboard }) => {
      if (action.type === 'SET_SELECTION_CLIPBOARD' && action.payload) {
        storeState.selectionClipboard = action.payload;
        const ledgerSpy = vi.spyOn(openAdmissionGate, 'getWorkspaceLedger').mockReturnValue(null);
        restoreLedgerGetter = () => ledgerSpy.mockRestore();
        throw observerFailure;
      }
    });
    try {
      expect(api.copyActiveSelection()).toBe(true);
      const accepted = storeState.selectionClipboard;
      expect(accepted).not.toBeNull();
      expect((accepted!.bitmap as HTMLCanvasElement).width).toBeGreaterThan(0);
      expect(clipboardChargeMock.holds).toHaveLength(1);
      expect(clipboardChargeMock.holds[0]![0]).toBe(accepted!.bitmap);
      expect(logged).toHaveBeenCalledWith('Clipboard was accepted before an observer failed', observerFailure);
    } finally {
      restoreLedgerGetter?.();
      const held = clipboardChargeMock.holds.pop();
      held?.[1].release();
      setExportMemoryPolicy(null);
      if (storeState.selectionClipboard?.bitmap) {
        const bitmap = storeState.selectionClipboard.bitmap as HTMLCanvasElement;
        bitmap.width = 0;
        bitmap.height = 0;
      }
      logged.mockRestore();
    }
  });

  it('copies an explicitly passed selection even when a different one is active', () => {
    stubPixelOffscreenCanvas();
    storeState.selections = [
      polygonSelection(),
      polygonSelection({ id: 'selection-2', pos: { x: 0, y: 0, width: 10, height: 10 } }),
    ];
    storeState.activeSelectionId = 'selection-1';
    const api = renderProbe();

    expect(api.copyActiveSelection(storeState.selections[1]!)).toBe(true);
    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: expect.objectContaining({ sourceSelectionId: 'selection-2' }),
    });
    // The passed selection is the one marked as copied, not the active one.
    expect(dispatchMock).toHaveBeenCalledWith({ type: 'MARK_SELECTION_COPIED', payload: { id: 'selection-2' } });
    expect(dispatchMock).not.toHaveBeenCalledWith({ type: 'MARK_SELECTION_COPIED', payload: { id: 'selection-1' } });
  });

  it.each([
    ['inside a frame with a negative origin', { x: -4, y: -3 }, { x: -1, y: 0, width: 9, height: 9 }],
    ['cut by a cropped frame', { x: 3, y: 2 }, { x: 3, y: 2, width: 6, height: 7 }],
  ])('copies one feathered coverage for every representation %s', async (_label, origin, expectedPos) => {
    stubPathPixelCanvas();
    const source = new PathPixelCanvas(16, 16);
    source.pixels.fill(255);
    storeState.canvasRef = { current: source };
    storeState.documentFrame = { ...origin, width: 16, height: 16 };
    storeState.totalSize = { width: 16, height: 16 };

    const box = origin.x < 0 ? { x: 1, y: 2 } : { x: 2, y: 2 };
    const pos = { ...box, width: 5, height: 5 };
    const corners = [
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: 5, y: 5 },
      { x: 0, y: 5 },
    ];
    const metadata = { featherRadius: 2 };
    const lasso = polygonSelection({ pos, points: [corners], metadata });
    const mask = encodeRasterSelectionMask(new Uint8Array(25).fill(1), 5, 5, { x: 0, y: 0, width: 5, height: 5 })!;
    const selections = [
      lasso,
      { ...lasso, geometry: 'rectangle', sourceTool: 'rectangular-selection' } satisfies Selection,
      { ...lasso, points: [], rasterMask: mask, sourceTool: 'magic-wand' } satisfies Selection,
    ];

    // Alpha only: a transparent pixel's colour does not survive a canvas round trip.
    const alphaOf = (bitmap: unknown) =>
      Array.from((bitmap as PathPixelCanvas).pixels).filter((_, index) => index % 4 === 3);
    const copies: { pos: unknown; alpha: number[] }[] = [];
    for (const selection of selections) {
      storeState.selections = [selection];
      dispatchMock.mockClear();
      createLayerFromBitmapMock.mockClear();
      const api = renderProbe();
      expect(api.copyActiveSelection()).toBe(true);
      await expect(api.layerViaCopy()).resolves.toBe(true);

      const { bitmap, pos: copiedPos } = dispatchMock.mock.calls[0][0].payload;
      const [layer] = createLayerInputs();
      const alpha = alphaOf(bitmap);
      expect(layer.pos).toEqual(copiedPos);
      expect(alphaOf(layer.bitmap)).toEqual(alpha);
      copies.push({ pos: copiedPos, alpha });
    }

    expect(copies[0].pos).toEqual(expectedPos);
    expect(copies[0].alpha.some((value) => value > 0 && value < 255)).toBe(true);
    expect(copies[1]).toEqual(copies[0]);
    expect(copies[2]).toEqual(copies[0]);
  });

  it('uses logical bounds and backing scale for Copy and Layer Via Copy', async () => {
    const sourceCanvas = createMockCanvas({ width: 200, height: 200 });
    storeState.canvasRef = { current: sourceCanvas };
    storeState.documentFrame = { x: 0, y: 0, width: 100, height: 100 };
    storeState.totalSize = { width: 100, height: 100 };
    storeState.selections = [
      polygonSelection({
        geometry: 'rectangle',
        sourceTool: 'rectangular-selection',
        pos: { x: 10, y: 20, width: 10, height: 10 },
      }),
    ];
    const copy = vi.spyOn(selectionUtils, 'copySelectionToCanvas');

    try {
      const api = renderProbe();
      expect(api.copyActiveSelection()).toBe(true);
      await expect(api.layerViaCopy()).resolves.toBe(true);

      const expectedSelection = expect.objectContaining({
        geometry: 'rectangle',
        pos: { x: 10, y: 20, width: 10, height: 10 },
      });
      // Both paths use the scoped allocator; only Copy carries a composite ledger reservation.
      expect(copy).toHaveBeenNthCalledWith(
        1,
        sourceCanvas,
        expectedSelection,
        { width: 100, height: 100 },
        { x: 2, y: 2 },
        undefined,
        expect.any(Function)
      );
      expect(copy).toHaveBeenNthCalledWith(
        2,
        sourceCanvas,
        expectedSelection,
        { width: 100, height: 100 },
        { x: 2, y: 2 },
        undefined,
        expect.any(Function)
      );
    } finally {
      copy.mockRestore();
    }
  });

  it('clips antialiased copy bounds at the cropped document lower-right edge in both copy paths', async () => {
    stubPixelOffscreenCanvas();
    storeState.documentFrame = { x: 10, y: 20, width: 90, height: 80 };
    storeState.totalSize = { width: 90, height: 80 };
    storeState.selections = [
      polygonSelection({
        points: [
          [
            { x: 0, y: 0 },
            { x: 5, y: 0 },
            { x: 5, y: 5 },
            { x: 0, y: 5 },
          ],
        ],
        pos: { x: 95, y: 95, width: 5, height: 5 },
      }),
    ];
    const api = renderProbe();

    expect(api.copyActiveSelection()).toBe(true);
    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: expect.objectContaining({ pos: { x: 94, y: 94, width: 6, height: 6 } }),
    });

    dispatchMock.mockClear();
    await expect(api.layerViaCopy()).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pos: { x: 94, y: 94, width: 6, height: 6 } }),
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('does not truncate a canvas-space selection reaching the canvas backing store edge when document size is smaller', async () => {
    stubPixelOffscreenCanvas();
    // Canvas backing store: 200x200, document: 100x100, frame offset: (50, 50)
    // Selection in document space at right/bottom edge: pos { x: 90, y: 90, width: 10, height: 10 }
    // In canvas space: pos { x: 40, y: 40, width: 10, height: 10 } (subtracting frame origin)
    // But the selection extends to canvas x: 50, y: 50 which is within the 200x200 canvas
    // The old code would clamp to totalSize (100x100) in canvas space, truncating at 100
    // The fix uses canvasRef.current.width/height (200x200) as the clamp bound
    storeState.documentFrame = { x: 50, y: 50, width: 100, height: 100 };
    storeState.totalSize = { width: 100, height: 100 };
    storeState.canvasRef = { current: createMockCanvas({ width: 200, height: 200 }) };
    storeState.selections = [
      polygonSelection({
        points: [
          [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 10 },
            { x: 0, y: 10 },
          ],
        ],
        pos: { x: 90, y: 90, width: 10, height: 10 },
      }),
    ];
    const api = renderProbe();

    expect(api.copyActiveSelection()).toBe(true);
    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: expect.objectContaining({ pos: { x: 89, y: 89, width: 12, height: 12 } }),
    });

    dispatchMock.mockClear();
    await expect(api.layerViaCopy()).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pos: { x: 89, y: 89, width: 12, height: 12 } }),
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });
});

describe('useSelectionClipboard layerViaCopy', () => {
  it('reports failure without creating a layer when no selection is active', async () => {
    storeState.selections = [];
    storeState.activeSelectionId = null;
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(false);
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('reports failure without creating a layer when the active selection cannot be snapshotted', async () => {
    storeState.canvasRef = { current: null };
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(false);
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('creates one new layer from an independent clone of the snapshot, without touching the clipboard', async () => {
    stubPixelOffscreenCanvas();
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(true);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
    const input = createLayerInputs()[0]!;
    // The layer is named from the existing layer stack, and its position is the
    // snapshot bounds translated back into document space.
    expect(input.name).toBe('Layer 1');
    expect(input.pos).toEqual({ x: 9, y: 19, width: 32, height: 42 });
    expect(input.bitmap).toBeInstanceOf(OffscreenCanvas);
  });

  it('lands the copied layer on the selection in document space, unshifted by the frame origin', async () => {
    stubPixelOffscreenCanvas();
    // The copy snapshot is taken in canvas space and its clipped bitmap bounds are
    // converted back to document space. The frame translation cancels for the origin,
    // while the antialias fringe stays clipped to the document frame.
    storeState.documentFrame = { x: 10, y: 20, width: 90, height: 80 };
    storeState.totalSize = { width: 90, height: 80 };
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pos: { x: 10, y: 20, width: 31, height: 41 } }),
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('numbers the copied layer from the existing layer names', async () => {
    stubPixelOffscreenCanvas();
    storeState.layers = { a: { name: 'Background' }, b: { name: 'Layer 3' } };
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Layer 4' }),
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('does not repeat or overflow the copied layer number after an extreme rename', async () => {
    stubPixelOffscreenCanvas();
    storeState.layers = {
      a: { name: 'Layer 3' },
      b: { name: 'Layer 9007199254740992' },
      c: { name: `Layer ${'9'.repeat(309)}` },
    };
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Layer 4' }),
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('falls back to the first selection flagged active when no id points at one', async () => {
    stubPixelOffscreenCanvas();
    storeState.selections = [polygonSelection({ id: 'first', isActive: false }), polygonSelection({ id: 'second' })];
    storeState.activeSelectionId = null;
    const api = renderProbe();

    expect(api.activeSelection?.id).toBe('second');
    await expect(api.layerViaCopy()).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
  });

  it('reports failure when layer creation refuses a copied selection', async () => {
    stubPixelOffscreenCanvas();
    createLayerFromBitmapMock.mockResolvedValueOnce(false);
    const api = renderProbe();

    await expect(api.layerViaCopy()).resolves.toBe(false);
    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
  });

  it('reports failure and logs when the layer creation rejects', async () => {
    stubPixelOffscreenCanvas();
    // The restore has to run whatever the assertions do: this file has no `afterEach` and the
    // global `clearMocks` does not restore a spy, so a red assertion above would leave
    // `console.error` swallowed for every test below. Same cleanup pattern used by the lasso tests.
    const failure = new Error('layer creation failed');
    createLayerFromBitmapMock.mockRejectedValueOnce(failure);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const api = renderProbe();

      await expect(api.layerViaCopy()).resolves.toBe(false);

      expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledExactlyOnceWith(
        'Unable to create a layer from the active selection',
        failure
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('prefers the explicitly active id over an earlier selection flagged active', async () => {
    storeState.selections = [polygonSelection({ id: 'flagged' }), polygonSelection({ id: 'pointed-at' })];
    storeState.activeSelectionId = 'pointed-at';
    const api = renderProbe();

    expect(api.activeSelection?.id).toBe('pointed-at');
  });
});

describe('useSelectionClipboard clipboard presence flags', () => {
  it('reports the clipboard presence from the store and flips when it is set', () => {
    storeState.selectionClipboard = {
      bitmap: createMockImageBitmap(4, 4),
      copiedAt: 1,
      name: 'Selection copy',
      pos: { x: 0, y: 0, width: 4, height: 4 },
      sourceSelectionId: 'selection-1',
    };
    const api = renderProbe();

    expect(api.hasSelectionClipboard).toBe(true);
    expect(api.selectionClipboard?.name).toBe('Selection copy');
  });

  it('reports no clipboard for the initial empty store', () => {
    const api = renderProbe();

    expect(api.hasSelectionClipboard).toBe(false);
    expect(api.selectionClipboard).toBeNull();
  });
});
