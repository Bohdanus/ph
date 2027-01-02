import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { GradientToolArea } from '../GradientToolArea.tsx';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { gradient, type GradientToolArgs, type GradientType } from '../../../tools/gradient.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';

const tempUpdateLayerMock = vi.hoisted(() => vi.fn());
const updateLayerByToolMock = vi.hoisted(() => vi.fn());
const cancelLayerPreviewMock = vi.hoisted(() => vi.fn());
/**
 * `createLayerFromTool` is present in the mock on purpose even though the component must never
 * reach it. A `useLayers` mock that simply omitted it would make a regression that committed
 * through the layer-CREATING path a `TypeError` rather than an assertion, and a test that
 * cannot fail on the defect is not a pin. `EraserToolArea.test.tsx` carries it for the same
 * reason, and for a gradient it is worse than inert: a "new layer" gradient would be a separate
 * opaque rectangle the user could move away from the document, hiding the fill rather than
 * applying it.
 */
const createLayerFromToolMock = vi.hoisted(() => vi.fn());
const pointerState = vi.hoisted(() => ({ isMouseDown: { current: false }, activePointer: null as number | null }));
const storeState = vi.hoisted(
  (): {
    documentFrame: { x: number; y: number; width: number; height: number } | null;
    layers: LayersRecord;
    activeLayerId: string | null;
    previewLayers: { current: Record<string, object> };
  } => ({
    documentFrame: null,
    layers: {},
    activeLayerId: null,
    previewLayers: { current: {} },
  })
);
const toolState = vi.hoisted((): { toolArgs: GradientToolArgs | null } => ({ toolArgs: null }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 200, height: 120 },
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentFrame() {
        return storeState.documentFrame;
      },
      previewLayers: storeState.previewLayers,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: tempUpdateLayerMock,
    updateLayerByTool: updateLayerByToolMock,
    cancelLayerPreview: cancelLayerPreviewMock,
    createLayerFromTool: createLayerFromToolMock,
  }),
}));

/**
 * `getToolArgs` is keyed by tool name, and the key is load-bearing twice over: it is how the
 * component finds its own args at all, and returning `null` for a name that is not this file's
 * is what makes a neighbouring area's args unreachable. A mock that ignored the name would let
 * a wrong key mount a working area.
 */
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: (toolName: string) => (toolName === 'gradient' ? toolState.toolArgs : null) }),
}));

/**
 * A faithful stand-in for the real `usePointerPosition` capture contract: the first `pointerDown`
 * claims the pointer, and only that pointer's move/up are valid. A mock that let every event
 * through would make "a gesture the tool never saw" unobservable — which is the state a disabled
 * `usePaintStroke` produces, and the only thing that makes the bedrock case below an assertion
 * rather than a description of intent.
 */
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0) return false;
      if (pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.isMouseDown.current = true;
      return true;
    }),
    isPointerMoveValid: vi.fn(() => pointerState.activePointer !== null && pointerState.isMouseDown.current),
    isPointerUpValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0) return false;
      if (pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
      return true;
    }),
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: pointerState.isMouseDown,
    releasePointer: vi.fn(() => {
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
    }),
  }),
}));

/** Deliberately NOT at the origin: the rebasing under test is invisible at `pos: {x:0,y:0}`. */
const LAYER_ORIGIN = { x: 20, y: 15 } as const;

const makeLayer = (id: string, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: LAYER_ORIGIN.x, y: LAYER_ORIGIN.y, width: 180, height: 105 },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

const gradientArgs = (): GradientToolArgs => ({
  toolName: 'gradient',
  type: 'linear',
  from: { x: 0, y: 0 },
  to: { x: 1, y: 1 },
  colorA: '#000000',
  colorB: '#ffffff',
  alpha: 1,
});

const renderArea = () => {
  const { container } = render(<GradientToolArea className="test-gradient-area" overlayCtxRef={{ current: null }} />);

  return container.firstElementChild as HTMLDivElement;
};

type ToolLayerCall = { id?: string; toolArgs: { from: { x: number; y: number }; to: { x: number; y: number } } };

/** Just enough canvas for the real processor to fill: a transparent raster that keeps what is put into it. */
class BlankPixelCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    return {
      drawImage: () => {},
      getImageData: () => ({ data: new Uint8ClampedArray(this.data), width: this.width, height: this.height }),
      putImageData: (image: ImageData) => this.data.set(image.data),
    };
  }
}

const fill = (args: GradientToolArgs, width: number, height: number): BlankPixelCanvas =>
  gradient({ size: { width, height }, bitmap: {} as ImageBitmap })(args)[0] as unknown as BlankPixelCanvas;

describe('GradientToolArea', () => {
  beforeEach(() => {
    resetDocumentGestures();
    tempUpdateLayerMock.mockClear();
    updateLayerByToolMock.mockClear();
    cancelLayerPreviewMock.mockClear();
    createLayerFromToolMock.mockClear();
    // As the real writers: an accepted draft fills the layer's preview slot, and cancelling empties it.
    storeState.previewLayers.current = {};
    tempUpdateLayerMock.mockImplementation(({ id }: { id: string }) => {
      storeState.previewLayers.current[id] = {};
      return true;
    });
    cancelLayerPreviewMock.mockImplementation((id: string) => {
      delete storeState.previewLayers.current[id];
    });
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.layers = { base: makeLayer('base') };
    storeState.activeLayerId = 'base';
    toolState.toolArgs = gradientArgs();
  });

  it('writes no commit call at all for a click that never moved', () => {
    // A click produces a zero-length axis. `isZeroLength` (`GradientToolArea.tsx:116-117`)
    // refuses it, and the refusal has to be BEFORE the write rather than a no-op write: a
    // `TOOL_ACTION` for a fill that changed nothing would put an entry on the timeline whose
    // undo appears to do nothing, and it would mark the document dirty for a gesture the user
    // would not recognise as an edit.
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 45 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 45 });

    // Zero calls, not one call with a degenerate axis. The distinction is the whole rule.
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
  });

  it('refuses the preview as well, for a drag whose two ends coincide', () => {
    // The drag ends where it started, which is a real gesture — the pointer moved and came
    // back — and it has to be refused at the PREVIEW end too, not only at the commit. A preview
    // of a zero-length axis would be `tempUpdateLayer` re-running the processor over the whole
    // layer, and `gradient.ts`'s own `readAxis` treats a zero-length axis as degenerate.
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 45 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 45 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 45 });

    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('cancels an existing preview when the drag returns to its start before release', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 70 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });

    expect(tempUpdateLayerMock).toHaveBeenCalledOnce();
    expect(cancelLayerPreviewMock).toHaveBeenCalledExactlyOnceWith('base');
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('cancels a preview when release returns to the zero-length axis', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 70 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });

    expect(tempUpdateLayerMock).toHaveBeenCalledOnce();
    expect(cancelLayerPreviewMock).toHaveBeenCalledExactlyOnceWith('base');
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  const down = { button: 0, pointerId: 1, clientX: 60, clientY: 40 };
  const across = { button: 0, pointerId: 1, clientX: 100, clientY: 70 };
  const release = { button: 0, pointerId: 1, clientX: 140, clientY: 90 };

  // No pixel changes at these opacities, so the drag may neither preview nor add a History entry.
  it.each([0, -1, Number.NaN])('writes nothing for a drag with the opacity at %s', (alpha) => {
    toolState.toolArgs = { ...gradientArgs(), alpha };
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, down);
    fireEvent.pointerMove(toolArea, across);
    fireEvent.pointerUp(toolArea, release);

    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(cancelLayerPreviewMock).not.toHaveBeenCalled();
  });

  it('still previews and commits a drag at one percent opacity', () => {
    toolState.toolArgs = { ...gradientArgs(), alpha: 0.01 };
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, down);
    fireEvent.pointerMove(toolArea, across);
    fireEvent.pointerUp(toolArea, release);

    expect(tempUpdateLayerMock).toHaveBeenCalledOnce();
    expect(updateLayerByToolMock).toHaveBeenCalledOnce();
  });

  it.each(['a further move', 'release'])(
    'drops its own preview when the opacity reaches 0, seen at %s, and the next drag still works',
    (seenAt) => {
      const area = () => <GradientToolArea className="test-gradient-area" overlayCtxRef={{ current: null }} />;
      const { container, rerender } = render(area());
      const toolArea = container.firstElementChild as HTMLDivElement;

      fireEvent.pointerDown(toolArea, down);
      fireEvent.pointerMove(toolArea, across);
      toolState.toolArgs = { ...gradientArgs(), alpha: 0 };
      rerender(area());
      if (seenAt === 'a further move') {
        fireEvent.pointerMove(toolArea, release);
        // At the move itself: the stroke stays in flight and drops the draft without waiting for the release.
        expect(cancelLayerPreviewMock).toHaveBeenCalledExactlyOnceWith('base');
      }
      fireEvent.pointerUp(toolArea, release);

      expect(tempUpdateLayerMock).toHaveBeenCalledOnce();
      expect(cancelLayerPreviewMock).toHaveBeenCalledExactlyOnceWith('base');
      expect(updateLayerByToolMock).not.toHaveBeenCalled();

      toolState.toolArgs = gradientArgs();
      rerender(area());
      fireEvent.pointerDown(toolArea, down);
      fireEvent.pointerUp(toolArea, release);
      expect(updateLayerByToolMock).toHaveBeenCalledOnce();
    }
  );

  it('writes nothing at all for a stroke over the bedrock layer', () => {
    // Bedrock is the document's own backing image — the floor every other layer composites over,
    // and the surface whose pixels are the judge of every transparent region above it. There is
    // no layer beneath it to composite a fill back onto and nothing to restore from.
    // `MoveToolArea.tsx:35` and `EraserToolArea.tsx:56-63` read the same flag for the same
    // reason, and so do `DodgeToolArea`, `BurnToolArea`, `SmudgeToolArea` and
    // `CloneStampToolArea`.
    storeState.layers = { base: makeLayer('base', { isBedrock: true }) };
    storeState.activeLayerId = 'base';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });

    // BOTH writers: asserting only the commit would pass on a regression that let the preview
    // run, and `tempUpdateLayer` is the only writer of `previewLayersRef`
    // (`src/contexts/useLayer.ts:473`), so a preview there is pixels no gesture committed.
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(pointerState.activePointer).toBeNull();
  });

  it('commits the drag once, with from and to rebased onto the layer origin', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 70 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });

    // The store carries `documentFrame: null` and a 200x120 document, so `usePaintStroke`
    // resolves the frame to `{x:0,y:0}` (`document-frame.ts:5`) and `canvasToDocumentPoint`
    // adds that origin — canvas and document are the same numbers here, by the arithmetic
    // rather than by luck. The layer is the only offset in play, at `pos: {x:20, y:15}`, and
    // the processor addresses the LAYER's own raster in that layer's space
    // (`src/contexts/useLayer.ts:730-734`), which carries no document origin at all. So a document
    // point has to become `point - activeLayer.pos` at this callback boundary
    // (`src/util/layer-space.ts:74-77`) or the gradient lands 20px right and 15px below where
    // the user dragged it.
    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(1);
    const [preview] = tempUpdateLayerMock.mock.calls[0] as [ToolLayerCall];
    expect(preview.id).toBe('base');
    // The preview's drag so far is press-to-move: 60,40 and 100,70 in document space.
    expect(preview.toolArgs.from).toEqual({ x: 40, y: 25 });
    expect(preview.toolArgs.to).toEqual({ x: 80, y: 55 });

    // Once per gesture, and only once: `onCommit` is the undo boundary, so a commit per
    // pointer event would put three `TOOL_ACTION` entries on the timeline for one drag.
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    const [commit] = updateLayerByToolMock.mock.calls[0] as [ToolLayerCall];
    expect(commit.id).toBe('base');
    // First and last of the whole gesture: 60,40 and 140,90 in document space.
    expect(commit.toolArgs.from).toEqual({ x: 40, y: 25 });
    expect(commit.toolArgs.to).toEqual({ x: 120, y: 75 });
  });

  describe('every gradient type on a layer offset from the frame', () => {
    beforeEach(() => vi.stubGlobal('OffscreenCanvas', BlankPixelCanvas));
    afterEach(() => vi.unstubAllGlobals());

    const drag = () => {
      const toolArea = renderArea();
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
      fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });
      const [preview] = tempUpdateLayerMock.mock.lastCall as [{ toolArgs: GradientToolArgs }];
      const [commit] = updateLayerByToolMock.mock.lastCall as [{ toolArgs: GradientToolArgs }];
      return { preview: preview.toolArgs, commit: commit.toolArgs };
    };

    it.each(['linear', 'radial', 'angle', 'reflected', 'diamond'] satisfies GradientType[])(
      '%s: the layer shows the document-space fill through its own window, previewed as committed',
      (type) => {
        toolState.toolArgs = { ...gradientArgs(), type, reverse: true };
        const { preview, commit } = drag();

        expect(preview).toEqual(commit);
        expect(commit).toMatchObject({ type, reverse: true, from: { x: 40, y: 25 }, to: { x: 120, y: 75 } });
        const layer = fill(commit, 180, 105);
        const document = fill({ ...commit, from: { x: 60, y: 40 }, to: { x: 140, y: 90 } }, 200, 120);
        for (let y = 0; y < layer.height; y++) {
          const row = ((y + LAYER_ORIGIN.y) * document.width + LAYER_ORIGIN.x) * 4;
          expect(layer.data.subarray(y * layer.width * 4, (y + 1) * layer.width * 4), `row ${y}`).toEqual(
            document.data.subarray(row, row + layer.width * 4)
          );
        }
      }
    );

    it('records no reverse key at all once Reverse has been turned off', () => {
      // Unchecking the box leaves the key in the tool args with no value.
      toolState.toolArgs = { ...gradientArgs(), reverse: undefined };
      const { preview, commit } = drag();

      expect(Object.keys(commit)).not.toContain('reverse');
      expect(Object.keys(preview)).not.toContain('reverse');
    });
  });
});
