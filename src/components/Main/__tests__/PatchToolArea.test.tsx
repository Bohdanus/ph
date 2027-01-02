import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PatchToolArea } from '../PatchToolArea.tsx';
import type { Selection, Point, Size } from '../../../contexts/general-types.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  readDocumentGesture,
  resetDocumentGestures,
  holdsDocumentGesture,
} from '../../../hooks/document-gesture.ts';

const state = vi.hoisted(() => ({
  containerRef: { current: null as HTMLDivElement | null },
  activeLayerId: 'layer-1' as string | null,
  activeSelectionId: 'sel-1' as string | null,
  layers: {
    'layer-1': {
      id: 'layer-1',
      isBedrock: false,
      pos: { x: 0, y: 0, width: 200, height: 200 },
    },
  } as Record<string, { id: string; isBedrock: boolean; pos: Point & Size }>,
  presentationBounds: null as (Point & Size) | null,
  selections: [
    {
      id: 'sel-1',
      isActive: true,
      points: [
        [
          { x: 50, y: 50 },
          { x: 150, y: 50 },
          { x: 150, y: 150 },
          { x: 50, y: 150 },
        ],
      ],
      pos: { x: 50, y: 50, width: 100, height: 100 },
    },
  ] as Selection[],
  totalSize: { width: 200, height: 200 },
  documentId: 'patch-document' as string,
  documentRevision: 0,
  historyIndex: 0,
  branchRevision: 0,
  documentFrame: { x: 0, y: 0, width: 200, height: 200 },
  tempUpdateLayer: vi.fn(),
  updateLayerByTool: vi.fn(),
  cancelLayerPreview: vi.fn(),
  previewLayers: { current: {} as Record<string, object> },
  toolArgs: {
    toolName: 'patch',
    diffusion: 4,
    customProp: 'test',
  },
  getLocalCoords: vi.fn((event: PointerEvent) => ({ x: event.clientX, y: event.clientY })),
  setPointerCapture: vi.fn(),
  releasePointerCapture: vi.fn(),
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: state.containerRef,
      getCurrentState: () => ({
        documentId: state.documentId,
        documentRevision: state.documentRevision,
        historyIndex: state.historyIndex,
        branchRevision: state.branchRevision,
        activeLayerId: state.activeLayerId,
        activeSelectionId: state.activeSelectionId,
        selections: state.selections,
        documentFrame: state.documentFrame,
        totalSize: state.totalSize,
        layers: state.layers,
      }),
      documentId: state.documentId,
      documentRevision: state.documentRevision,
      historyIndex: state.historyIndex,
      branchRevision: state.branchRevision,
      documentFrame: state.documentFrame,
      activeLayerId: state.activeLayerId,
      activeSelectionId: state.activeSelectionId,
      layers: state.layers,
      selections: state.selections,
      totalSize: state.totalSize,
      previewLayers: state.previewLayers,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: state.tempUpdateLayer,
    updateLayerByTool: state.updateLayerByTool,
    cancelLayerPreview: state.cancelLayerPreview,
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: state.toolArgs,
    patchToolArgs: vi.fn(),
  }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: state.getLocalCoords,
  }),
}));

vi.mock('../../../contexts/presentation-evaluator.ts', () => ({
  processorPresentationBounds: vi.fn((layer) => state.presentationBounds ?? layer?.pos ?? null),
}));

const renderArea = () => {
  const container = document.createElement('div');
  container.style.width = '200px';
  container.style.height = '200px';
  container.style.position = 'relative';
  state.containerRef.current = container;
  const view = render(<PatchToolArea className="test-patch" overlayCtxRef={{ current: null }} />, { container });
  const area = container.firstElementChild as HTMLDivElement;
  area.setPointerCapture = state.setPointerCapture;
  area.releasePointerCapture = state.releasePointerCapture;
  return { ...view, container, area };
};

describe('PatchToolArea', () => {
  beforeEach(() => {
    resetDocumentGestures();
    state.activeLayerId = 'layer-1';
    state.activeSelectionId = 'sel-1';
    state.layers = {
      'layer-1': {
        id: 'layer-1',
        isBedrock: false,
        pos: { x: 0, y: 0, width: 200, height: 200 },
      },
    };
    state.presentationBounds = null;
    state.documentId = 'patch-document';
    state.documentRevision = 0;
    state.historyIndex = 0;
    state.branchRevision = 0;
    state.documentFrame = { x: 0, y: 0, width: 200, height: 200 };
    state.selections = [
      {
        id: 'sel-1',
        isActive: true,
        points: [
          [
            { x: 50, y: 50 },
            { x: 150, y: 50 },
            { x: 150, y: 150 },
            { x: 50, y: 150 },
          ],
        ],
        pos: { x: 50, y: 50, width: 100, height: 100 },
      },
    ];
    state.toolArgs = { toolName: 'patch', diffusion: 4, customProp: 'test' };
    state.getLocalCoords.mockImplementation((event: PointerEvent) => ({ x: event.clientX, y: event.clientY }));
    state.setPointerCapture.mockClear();
    state.releasePointerCapture.mockClear();
    state.previewLayers.current = {};
    state.cancelLayerPreview.mockReset();
    // As the real one: the layer's slot is emptied.
    state.cancelLayerPreview.mockImplementation((id: string) => {
      delete state.previewLayers.current[id];
    });
    state.tempUpdateLayer.mockReset();
    state.tempUpdateLayer.mockImplementation(({ id }: { id: string }) => {
      state.previewLayers.current[id] = {};
      return true;
    });
    state.updateLayerByTool.mockClear();
    state.cancelLayerPreview.mockClear();
  });

  afterEach(() => {
    resetDocumentGestures();
    vi.clearAllMocks();
  });

  describe('enabled state', () => {
    it('shows cursor-move when enabled (active layer, selection, non-bedrock)', () => {
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-move');
      expect(area).not.toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when no active layer', () => {
      state.activeLayerId = null;
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when active layer is bedrock', () => {
      state.layers['layer-1'].isBedrock = true;
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when no active selection', () => {
      state.activeSelectionId = null;
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when selection is not active', () => {
      state.selections[0].isActive = false;
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when selection does not exist', () => {
      state.activeSelectionId = 'missing';
      const { area } = renderArea();
      expect(area).toHaveClass('cursor-not-allowed');
    });
  });

  describe('pointer down', () => {
    it('captures pointer and starts drag on valid pointer down', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).toHaveBeenCalledWith(1);
      expect(readDocumentGesture()).toEqual({ kind: 'patch-tool', pointerId: 1 });
    });

    it('does not start while another document gesture owns the input', () => {
      expect(claimDocumentGesture('color-replacement', 2)).toBe(true);
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
      expect(readDocumentGesture()).toEqual({ kind: 'color-replacement', pointerId: 2 });
    });

    it('does not start from a stale active layer or selection render', () => {
      const { area } = renderArea();
      state.activeLayerId = 'layer-2';
      state.activeSelectionId = 'selection-2';

      fireEvent.pointerDown(area, { button: 0, pointerId: 3, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('does not start from stale selection geometry before React rerenders', () => {
      const { area } = renderArea();
      state.selections = state.selections.map((selection) =>
        selection.id === 'sel-1' ? { ...selection, pos: { ...selection.pos, x: 90 } } : selection
      );

      fireEvent.pointerDown(area, { button: 0, pointerId: 4, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('ignores non-primary mouse button', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 1, pointerId: 1, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
    });

    it('ignores pointer down when drag already in progress', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      state.setPointerCapture.mockClear();

      fireEvent.pointerDown(area, { button: 0, pointerId: 2, clientX: 70, clientY: 70 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
    });

    it('does nothing when disabled', () => {
      state.activeLayerId = null;
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });

      expect(state.setPointerCapture).not.toHaveBeenCalled();
    });
  });

  describe('pointer move', () => {
    it.each([
      [60.25, 60],
      [60, 59.6],
      [60.4, 60.4],
    ])('applies nothing when the donor rounds to the selection itself (%f, %f)', async (clientX, clientY) => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX, clientY });
      await act(async () => {
        fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX, clientY });
      });

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
    });

    it.each([
      [61, 60],
      [60, 59],
      [60.5, 60],
    ])('still patches once the donor may be another pixel (%f, %f)', async (clientX, clientY) => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      await act(async () => {
        fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX, clientY });
      });

      expect(state.updateLayerByTool).toHaveBeenCalledTimes(1);
    });

    it('updates temp layer with donor point during drag', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          toolName: 'patch',
          diffusion: 4,
          sourceRect: expect.objectContaining({ x: 50, y: 50, width: 100, height: 100 }),
          donorPoint: expect.objectContaining({ x: 60, y: 60 }),
        }),
      });
    });

    it('does nothing when no drag in progress', () => {
      const { area } = renderArea();

      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
    });

    it('does nothing when drag pointer id does not match', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 2, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
    });

    it('does nothing when no active layer', () => {
      state.activeLayerId = null;
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
    });

    it('keeps the original layer target when activeLayerId changes during move', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      state.activeLayerId = null;
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({ donorPoint: { x: 60, y: 60 } }),
      });
    });

    it('calculates donor point relative to selection origin', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 75, clientY: 80 });

      // donor point = selection.pos + (current - start)
      // = { x: 50, y: 50 } + { x: 15, y: 20 } = { x: 65, y: 70 }
      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          donorPoint: { x: 65, y: 70 },
        }),
      });
    });

    it('keeps the layer, origin, selection and tool args captured at pointer down', () => {
      const { area, rerender } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      const originalLayer = state.layers['layer-1']!;
      state.layers = {
        ...state.layers,
        'layer-1': { ...originalLayer, pos: { ...originalLayer.pos } },
        'layer-2': { id: 'layer-2', isBedrock: false, pos: { x: 120, y: 130, width: 200, height: 200 } },
      };
      state.activeLayerId = 'layer-2';
      state.presentationBounds = { x: 120, y: 130, width: 200, height: 200 };
      state.toolArgs = { ...state.toolArgs, diffusion: 9, customProp: 'replacement' };
      state.selections = [{ ...state.selections[0]!, pos: { x: 100, y: 100, width: 40, height: 40 } }];
      rerender(<PatchToolArea className="test-patch" overlayCtxRef={{ current: null }} />);
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 80 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 80 });

      expect(state.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          diffusion: 4,
          customProp: 'test',
          sourceRect: { x: 50, y: 50, width: 100, height: 100 },
          donorPoint: { x: 60, y: 70 },
        }),
      });
    });

    it('cancels a drag when the captured layer geometry changes immutably', () => {
      const { area, rerender } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 65, clientY: 70 });
      const originalLayer = state.layers['layer-1']!;
      state.layers = {
        ...state.layers,
        'layer-1': { ...originalLayer, pos: { ...originalLayer.pos, x: 10 } },
      };
      rerender(<PatchToolArea className="test-patch" overlayCtxRef={{ current: null }} />);
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 80 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 80 });

      expect(state.tempUpdateLayer).toHaveBeenCalledTimes(1);
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });
  });

  describe('document gesture lifecycle', () => {
    it('holds the document claim until asynchronous patch commit settles', async () => {
      let resolveUpdate!: () => void;
      const update = new Promise<void>((resolve) => {
        resolveUpdate = resolve;
      });
      state.updateLayerByTool.mockReturnValueOnce(update);
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.updateLayerByTool).toHaveBeenCalledOnce();
      expect(isDocumentGestureOpen()).toBe(true);

      await act(async () => {
        resolveUpdate();
        await update;
      });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim and cancels preview on pointer cancel', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerCancel(area, { pointerId: 1 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('still cancels the preview when pointer capture was already lost', () => {
      state.releasePointerCapture.mockImplementationOnce(() => {
        throw new Error('pointer capture already released');
      });
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerCancel(area, { pointerId: 1 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim and cancels preview on unexpected lost pointer capture', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.lostPointerCapture(area, { pointerId: 1 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the outgoing gesture and cancels its preview on document replacement', () => {
      const { area, rerender } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      state.documentId = 'replacement-document';
      state.documentRevision += 1;
      rerender(<PatchToolArea className="test-patch" overlayCtxRef={{ current: null }} />);

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(state.releasePointerCapture).toHaveBeenCalledWith(1);
      expect(isDocumentGestureOpen()).toBe(false);

      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('clears a staged preview when the final tool commit is refused', async () => {
      state.updateLayerByTool.mockResolvedValueOnce(false);
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      await act(async () => {
        await Promise.resolve();
      });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it.each([
      ['measuring the release point', () => state.getLocalCoords],
      ['releasing the pointer capture', () => state.releasePointerCapture],
    ])('writes nothing when the claim is taken while %s, and drops its preview', async (_, during) => {
      const { area } = renderArea();
      const down = { button: 0, pointerId: 1, clientX: 60, clientY: 60 };
      const moved = { button: 0, pointerId: 1, clientX: 90, clientY: 90 };
      fireEvent.pointerDown(area, down);
      fireEvent.pointerMove(area, moved);
      during().mockImplementationOnce((event: PointerEvent) => {
        resetDocumentGestures();
        return { x: event?.clientX, y: event?.clientY };
      });

      fireEvent.pointerUp(area, moved);

      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('layer-1');
    });

    it('drops the preview a commit staged for itself and then did not publish', async () => {
      state.updateLayerByTool.mockImplementationOnce(() => {
        state.previewLayers.current['layer-1'] = {};
        return Promise.resolve(false);
      });
      const { area } = renderArea();
      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });
      await act(async () => {
        await Promise.resolve();
      });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
    });

    it('releases the claim even when refused-preview cleanup throws', async () => {
      const error = new Error('injected preview cleanup failure');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      state.updateLayerByTool.mockResolvedValueOnce(false);
      state.cancelLayerPreview.mockImplementationOnce(() => {
        throw error;
      });
      const { area } = renderArea();
      try {
        fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
        fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
        fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });
        await act(async () => {
          await Promise.resolve();
        });
        expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
        expect(log).toHaveBeenCalledWith(error);
        expect(isDocumentGestureOpen()).toBe(false);
      } finally {
        log.mockRestore();
      }
    });

    it('uses the final pointer position after a burst of preview moves', async () => {
      const { area } = renderArea();
      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      for (let i = 0; i < 1000; i += 1) {
        fireEvent.pointerMove(area, { pointerId: 1, clientX: 61 + i, clientY: 62 });
      }
      expect(state.tempUpdateLayer).toHaveBeenCalledTimes(1000);
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 93, clientY: 89 });
      await act(async () => {
        await Promise.resolve();
      });
      expect(state.updateLayerByTool).toHaveBeenCalledOnce();
      expect(state.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({ donorPoint: { x: 83, y: 79 } }),
      });
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('still commits the patch when pointer capture was already lost', async () => {
      state.releasePointerCapture.mockImplementationOnce(() => {
        throw new Error('pointer capture already released');
      });
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.updateLayerByTool).toHaveBeenCalledOnce();
      await act(async () => {
        await Promise.resolve();
      });
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim and cancels preview on unmount', () => {
      const { area, unmount } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      unmount();

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
    });
  });

  describe('buildArgs function', () => {
    it('spreads args and calculates sourceRect with origin', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      // Verify the full toolArgs including spread of diffusion
      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          toolName: 'patch',
          diffusion: 4,
          sourceRect: { x: 50, y: 50, width: 100, height: 100 },
          donorPoint: { x: 60, y: 60 },
        }),
      });
    });

    it('subtracts layer origin from sourceRect when layer has pos', () => {
      state.layers['layer-1'].pos = { x: 5, y: 10, width: 200, height: 200 };
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          sourceRect: { x: 45, y: 40, width: 100, height: 100 },
        }),
      });
    });

    it('rebases source and donor coordinates against evaluated presentation bounds', () => {
      state.layers['layer-1'].pos = { x: 5, y: 10, width: 200, height: 200 };
      state.presentationBounds = { x: 20, y: 30, width: 200, height: 200 };
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 80 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 80 });

      expect(state.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          sourceRect: { x: 30, y: 20, width: 100, height: 100 },
          donorPoint: { x: 40, y: 40 },
        }),
      });
    });
  });

  describe('pointer up (finish)', () => {
    it('commits the patch and releases pointer capture', async () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      await Promise.resolve(); // allow async finish to run

      // donor point = selection.pos + (current - start) = {50,50} + {10,10} = {60,60}
      expect(state.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          toolName: 'patch',
          diffusion: 4,
          sourceRect: { x: 50, y: 50, width: 100, height: 100 },
          donorPoint: { x: 60, y: 60 },
        }),
      });
      expect(state.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('does nothing when no drag in progress', () => {
      const { area } = renderArea();

      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).not.toHaveBeenCalled();
    });

    it('does nothing when drag pointer id does not match', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 2, clientX: 70, clientY: 70 });

      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).not.toHaveBeenCalled();
    });

    it('does nothing when no active layer', async () => {
      state.activeLayerId = null;
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 70, clientY: 70 });

      await Promise.resolve();

      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).not.toHaveBeenCalled();
    });
  });

  // PEWORK-2237
  describe('a release where the pointer started', () => {
    const at = (x: number, y: number) => ({ button: 0, pointerId: 1, clientX: x, clientY: y });

    it('applies nothing on a plain click', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, at(60, 60));
      fireEvent.pointerMove(area, at(60, 60));
      fireEvent.pointerUp(area, at(60, 60));

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it.each([
      ['on the release alone', [at(90, 90)]],
      ['after a move back', [at(90, 90), at(60, 60)]],
    ])('takes back its own preview when dragged out and back %s', (_, moves) => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, at(60, 60));
      moves.forEach((point) => fireEvent.pointerMove(area, point));
      fireEvent.pointerUp(area, at(60, 60));

      expect(state.tempUpdateLayer).toHaveBeenCalledOnce();
      expect(state.cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('layer-1');
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    });

    // The processor rounds the donor with Math.round, which takes an exact half back up onto the selection.
    it.each([
      ['left', -0.5, 0],
      ['up', 0, -0.5],
    ])('applies nothing for a drag of exactly half a pixel %s', (_, dx, dy) => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, at(60, 60));
      fireEvent.pointerMove(area, at(60 + dx, 60 + dy));
      fireEvent.pointerUp(area, at(60 + dx, 60 + dy));

      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
      expect(state.updateLayerByTool).not.toHaveBeenCalled();
    });

    // A hair under half a pixel above the selection: adding a pixel offset can carry it over to the neighbour, so it is
    // left to the processor.
    it.each([
      ['right', 0.4999999, 0],
      ['down', 0, 0.4999999],
    ])('still applies a drag just under half a pixel %s', (_, dx, dy) => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, at(60, 60));
      fireEvent.pointerMove(area, at(60 + dx, 60 + dy));
      fireEvent.pointerUp(area, at(60 + dx, 60 + dy));

      expect(state.updateLayerByTool).toHaveBeenCalledTimes(1);
    });

    it('still commits a move along one axis only', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, at(60, 60));
      fireEvent.pointerUp(area, at(60, 61));

      expect(state.updateLayerByTool).toHaveBeenCalledOnce();
    });
  });

  describe('pointer cancel', () => {
    it('cancels preview and releases pointer capture', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });
      fireEvent.pointerCancel(area, { pointerId: 1 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(state.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('does nothing when no drag in progress', () => {
      const { area } = renderArea();

      fireEvent.pointerCancel(area, { pointerId: 1 });

      expect(state.cancelLayerPreview).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).not.toHaveBeenCalled();
    });

    it('does nothing when drag pointer id does not match', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerCancel(area, { pointerId: 2 });

      expect(state.cancelLayerPreview).not.toHaveBeenCalled();
      expect(state.releasePointerCapture).not.toHaveBeenCalled();
    });
  });

  describe('donor point calculation', () => {
    it('calculates donor point relative to selection origin', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 75, clientY: 80 });

      // donor point = selection.pos + (current - start)
      // = { x: 50, y: 50 } + { x: 15, y: 20 } = { x: 65, y: 70 }
      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          donorPoint: { x: 65, y: 70 },
        }),
      });
    });

    it('uses layer origin when present', () => {
      state.layers['layer-1'].pos = { x: 10, y: 5, width: 200, height: 200 };
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({ donorPoint: { x: 50, y: 55 } }),
      });
    });
  });

  describe('sourceRect calculation', () => {
    it('calculates sourceRect relative to layer origin', () => {
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          sourceRect: { x: 50, y: 50, width: 100, height: 100 },
        }),
      });
    });

    it('subtracts layer origin from sourceRect', () => {
      state.layers['layer-1'].pos = { x: 5, y: 10, width: 200, height: 200 };
      const { area } = renderArea();

      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 70, clientY: 70 });

      expect(state.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: expect.objectContaining({
          sourceRect: { x: 45, y: 40, width: 100, height: 100 },
        }),
      });
    });
  });

  describe('rendering', () => {
    it('renders div with data-testid', () => {
      const { area } = renderArea();
      expect(area).toHaveAttribute('data-testid', 'patch-tool-area');
    });

    it('applies userSelect: none style', () => {
      const { area } = renderArea();
      expect(area).toHaveStyle({ userSelect: 'none' });
    });

    it('binds pointer event handlers', () => {
      const { area } = renderArea();
      // Event handlers are bound as onPointerDown, onPointerMove, etc. props
      // In React Testing Library, these are not exposed as DOM attributes
      // but we can verify they're called by firing events
      fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
      expect(state.setPointerCapture).toHaveBeenCalled();
    });
  });
});

describe('PatchToolArea with its claim taken from it', () => {
  beforeEach(() => {
    resetDocumentGestures();
    vi.clearAllMocks();
  });
  afterEach(() => resetDocumentGestures());

  it.each([
    ['a move', true],
    ['the release', false],
  ])('drops the drag at %s and leaves the successor alone', async (_name, moves) => {
    const { area } = renderArea();
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 60 });
    expect(isDocumentGestureOpen()).toBe(true);
    resetDocumentGestures();
    const successor = { current: null };
    claimDocumentGesture('patch-tool', 1, successor);

    if (moves) {
      fireEvent.pointerMove(area, { pointerId: 1, clientX: 90, clientY: 90 });
      expect(state.releasePointerCapture).toHaveBeenCalledWith(1);
    }
    fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 90, clientY: 90 });
    await act(async () => {});

    expect(state.tempUpdateLayer).not.toHaveBeenCalled();
    expect(state.updateLayerByTool).not.toHaveBeenCalled();
    expect(holdsDocumentGesture(successor.current)).toBe(true);
  });
});
