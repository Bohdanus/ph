import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeMockCtx } from '../../../__tests__/canvas-mock.ts';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import { TextToolArea } from '../TextToolArea.tsx';
import {
  NEUTRAL_TEXT_ANGLE,
  PLACEHOLDER_TEXT,
  drawOverflowIndicator,
  layoutText,
  renderText,
} from '../../../tools/text.ts';
import { lastSavedSettings } from '../../../tools/settings.ts';
import { calculateNewRect } from '../../../util/rect.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';

type TextArgs = {
  align: 'left' | 'center' | 'right';
  bold: boolean;
  color: string;
  fontFamily: string;
  fontSize: number;
  italic: boolean;
  smallCaps?: boolean;
  allCaps?: boolean;
  angle?: number;
  kind?: 'point' | 'paragraph';
  editingLayerId?: string;
  lineHeight: number;
  text?: string;
  rect: { x1: number; y1: number; x2: number; y2: number } | null;
  toolName: 'text' | 'draw';
};

const h = vi.hoisted(() => ({
  setToolArgs: vi.fn(),
  setActiveLayer: vi.fn(),
  beginTextLayerEdit: vi.fn(),
  publishSmallCapsTextDraftPreview: vi.fn(
    (): 'rendered' | 'deferred' | 'unavailable' | 'overlay-deferred' | 'failed' => 'rendered'
  ),
  clearSmallCapsTextDraftPreview: vi.fn(),
  requestTextEditFocus: vi.fn(),
  commitDirtyTool: vi.fn(),
  dispatch: vi.fn(),
  color: '#000000',
  isDocumentBacked: false,
  redraw: vi.fn(),
  pointerDown: vi.fn(),
  pointerMove: vi.fn(),
  pointerUp: vi.fn(),
  pointerCancel: vi.fn(),
  // `useRect`'s own record of what the current press hit: `null` for a press on empty canvas, and
  // `'inside'` or an edge name for a press on an existing box. The component reads it to decide
  // whether the gesture may change what KIND of box the draft is.
  currentEdgeRef: { current: null as string | null },
  // Where a press at a point would land on an open draft's box, as `useRect` answers it before any
  // press is handed to it: `null` for empty canvas.
  edgeAtPoint: vi.fn((): string | null => null),
  isMouseDown: { current: false },
  reportCommandRefusal: vi.fn(),
  clearCommandStatus: vi.fn(),
  useRectProps: { current: null as UseRectProps | null },
  containerRef: { current: document.createElement('div') },
  toolOverlayRef: { current: document.createElement('canvas') },
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
}));

const makeTextArgs = (overrides: Partial<TextArgs> = {}): TextArgs => ({
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  italic: false,
  lineHeight: 1.2,
  rect: null,
  toolName: 'text',
  ...overrides,
});

let toolArgs: TextArgs = makeTextArgs();

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      get containerRef() {
        return h.containerRef;
      },
      get toolOverlayRef() {
        return h.toolOverlayRef;
      },
      get color() {
        return h.color;
      },
      get layers() {
        return h.layers;
      },
      get activeLayerId() {
        return h.activeLayerId;
      },
      documentFrame: documentFrameFromSize({ width: 100, height: 100 }),
      totalSize: { width: 100, height: 100 },
    },
    h.dispatch,
  ],
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    get toolArgs() {
      return toolArgs;
    },
    get setToolArgs() {
      return h.setToolArgs;
    },
    get requestTextEditFocus() {
      return h.requestTextEditFocus;
    },
    get isDocumentBacked() {
      return h.isDocumentBacked;
    },
  }),
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    get commitDirtyTool() {
      return h.commitDirtyTool;
    },
    get setActiveLayer() {
      return h.setActiveLayer;
    },
    get beginTextLayerEdit() {
      return h.beginTextLayerEdit;
    },
    get publishSmallCapsTextDraftPreview() {
      return h.publishSmallCapsTextDraftPreview;
    },
    get clearSmallCapsTextDraftPreview() {
      return h.clearSmallCapsTextDraftPreview;
    },
  }),
}));

vi.mock('../../../hooks/command-status-store.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../hooks/command-status-store.ts')>(
    '../../../hooks/command-status-store.ts'
  );
  return { ...actual, reportCommandRefusal: h.reportCommandRefusal, clearCommandStatus: h.clearCommandStatus };
});

vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: (props: UseRectProps) => {
    h.useRectProps.current = props;
    return {
      pointerHandlers: {
        onPointerDown: h.pointerDown,
        onPointerMove: h.pointerMove,
        onPointerUp: h.pointerUp,
        onPointerCancel: h.pointerCancel,
      },
      rectHandles: { redraw: h.redraw, clearSelection: vi.fn(), edgeAtPoint: h.edgeAtPoint },
      pointerState: {
        currentEdgeRef: h.currentEdgeRef,
        isMouseDown: h.isMouseDown,
        getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
      },
    };
  },
}));

vi.mock('../../../util/rect.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/rect.ts')>('../../../util/rect.ts');
  return {
    ...actual,
    calculateNewRect: vi.fn(() => null),
  };
});

/**
 * `layoutText` and `drawOverflowIndicator` are the whole of what the ordinary-text chrome repaint
 * asks this module for, and both are mocked so that the repaint is a CHOICE rather than a
 * measurement: the overflow answer is set per test, which makes both branches falsifiable.
 *
 * `renderText` is deliberately NOT mocked. Small Caps drafts use the exact Canvas renderer that
 * creates the committed layer; leaving it real makes the test prove that path paints actual glyphs.
 */
vi.mock('../../../tools/text.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../tools/text.ts')>('../../../tools/text.ts');
  return {
    ...actual,
    layoutText: vi.fn(() => ({ lines: [], overflow: false })),
    drawOverflowIndicator: vi.fn(),
    renderText: vi.fn(actual.renderText),
  };
});

const renderArea = (overlayCtxRef: { current: CanvasRenderingContext2D | null } = { current: null }) =>
  render(<TextToolArea overlayCtxRef={overlayCtxRef} />);

/** The overflow answer the repaint will be given, as if the text had been measured. */
const laysOutAsOverflowing = (overflow: boolean) =>
  vi.mocked(layoutText).mockReturnValue({ lines: ['hello'], overflow });

/**
 * A whole press-drag-release, followed by the `onChangeEnd` `useRect` would have called.
 *
 * The pointer events are fired for real rather than `onChangeEnd` being called directly, because
 * the two client positions ARE the input now: the component measures how far the POINTER travelled,
 * in CSS px, and the rect it is handed is only the box. Calling `onChangeEnd` with a rect alone
 * would test the old rule and pass for the wrong reason.
 */
const gesture = (
  rendered: { container: HTMLElement },
  from: { x: number; y: number },
  to: { x: number; y: number },
  rect: { x1: number; y1: number; x2: number; y2: number }
) => {
  // The tool area's own element, not RTL's wrapper: the handlers are spread onto the div the
  // component renders, and firing at the wrapper would never reach them.
  const area = rendered.container.firstElementChild as HTMLElement;
  fireEvent.pointerDown(area, { button: 0, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(area, { clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(area, { button: 0, clientX: to.x, clientY: to.y });
  act(() => h.useRectProps.current!.onChangeEnd(rect));
};

describe('TextToolArea', () => {
  beforeEach(() => {
    h.setToolArgs.mockReset();
    h.setActiveLayer.mockReset();
    h.beginTextLayerEdit.mockReset();
    h.publishSmallCapsTextDraftPreview.mockReset();
    h.publishSmallCapsTextDraftPreview.mockReturnValue('rendered');
    h.clearSmallCapsTextDraftPreview.mockReset();
    h.requestTextEditFocus.mockReset();
    h.commitDirtyTool.mockReset();
    h.dispatch.mockReset();
    h.redraw.mockReset();
    h.pointerDown.mockReset();
    h.pointerMove.mockReset();
    h.pointerUp.mockReset();
    h.pointerCancel.mockReset();
    h.currentEdgeRef.current = null;
    h.edgeAtPoint.mockReset();
    h.edgeAtPoint.mockReturnValue(null);
    h.isMouseDown.current = false;
    h.reportCommandRefusal.mockReset();
    h.clearCommandStatus.mockReset();
    h.useRectProps.current = null;
    h.color = '#000000';
    h.isDocumentBacked = false;
    h.layers = {};
    h.activeLayerId = null;
    toolArgs = makeTextArgs();
    vi.mocked(calculateNewRect).mockReset();
    vi.mocked(calculateNewRect).mockReturnValue(null);
    vi.mocked(layoutText).mockReset();
    vi.mocked(renderText).mockClear();
    laysOutAsOverflowing(false);
    vi.mocked(drawOverflowIndicator).mockReset();
  });

  it('renders without the removed options-bar textarea', () => {
    expect(() => renderArea()).not.toThrow();
  });

  it('does not render an options-bar textarea when the text tool becomes active', () => {
    toolArgs = makeTextArgs({ toolName: 'draw' });
    const { container, rerender } = renderArea();

    act(() => {
      toolArgs = makeTextArgs({ toolName: 'text' });
      rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
    });

    expect(container.querySelector('textarea')).toBeNull();
  });

  it('does not crash when a rectangle finishes while the textarea is unavailable', () => {
    renderArea();

    expect(() => act(() => h.useRectProps.current?.onChangeEnd?.({ x1: 0, y1: 0, x2: 10, y2: 10 }))).not.toThrow();
  });

  it('renders a div carrying the supplied className and the text cursor', () => {
    const { container } = render(<TextToolArea className="my-text" overlayCtxRef={{ current: null }} />);
    const el = container.firstElementChild as HTMLElement;

    expect(el).toBeInTheDocument();
    expect(el.className).toBe('my-text cursor-text');
  });

  it('refuses the browser’s own drag, which would cancel the pointer in the middle of a handle drag', () => {
    const { container } = renderArea();

    // `false` is a cancelled event.
    expect(fireEvent.dragStart(container.firstElementChild as HTMLElement)).toBe(false);
  });

  describe('useRect wiring', () => {
    it('passes the document size, container, tool overlay and text rect to useRect', () => {
      toolArgs = makeTextArgs({ rect: { x1: 10, y1: 20, x2: 90, y2: 60 } });

      renderArea();

      expect(h.useRectProps.current).toMatchObject({
        imageSize: { width: 100, height: 100 },
        containerRef: h.containerRef,
        overlayRef: h.toolOverlayRef,
        initialRect: { x1: 10, y1: 20, x2: 90, y2: 60 },
      });
    });

    /**
     * THE PIN, and it is about a prop's ABSENCE — which is why the assertion is an exact `true` and
     * not a truthiness test. `hideBlend` is optional, so a consumer that forgets it passes `undefined`,
     * and that is precisely the shape the defect had.
     *
     * `useRect`'s `drawMask` lays `rgba(0, 0, 0, 0.7)` over the WHOLE document and then `clearRect`s
     * a hole at the frame. That dim is the crop tool's "everything outside the crop is not part of
     * the result", and it is the DEFAULT because most of `useRect`'s consumers are crop-shaped — so
     * the Type tool, which was not opting out, dimmed every COMMITTED layer to 30% for as long as a
     * draft was open.
     *
     * MEASURED, live headless Chromium, on a committed red glyph: `maxRed` 76 with a draft open and
     * 255 with none. 255 × (1 − 0.7) = 76.5, which is the arithmetic of that fill and nothing else.
     */
    it("asks useRect for NO dim, because the 0.7 blend is the crop frame's and dims every committed layer", () => {
      renderArea();

      expect(h.useRectProps.current!.hideBlend).toBe(true);
    });

    it('hands useRect the chrome-only draft repaint', () => {
      renderArea();

      expect(h.useRectProps.current!.onRepaint).toEqual(expect.any(Function));
    });

    it('spreads the useRect pointer handlers onto the surface', () => {
      const { container } = renderArea();
      const el = container.firstElementChild as HTMLDivElement;

      fireEvent.pointerDown(el, { button: 0, clientX: 5, clientY: 5 });
      fireEvent.pointerMove(el, { clientX: 6, clientY: 6 });
      fireEvent.pointerUp(el, { clientX: 6, clientY: 6 });

      expect(h.pointerDown).toHaveBeenCalledTimes(1);
      expect(h.pointerMove).toHaveBeenCalledTimes(1);
      expect(h.pointerUp).toHaveBeenCalledTimes(1);
    });

    it.each(['pointerCancel', 'lostPointerCapture'] as const)(
      'routes %s through rectangle rollback without committing the open text draft',
      (end) => {
        toolArgs = makeTextArgs({ kind: 'paragraph', text: 'Keep this draft', rect: { x1: 5, y1: 5, x2: 60, y2: 40 } });
        const { container } = renderArea();
        const area = container.firstElementChild as HTMLDivElement;

        fireEvent[end](area, { pointerId: 17 });

        expect(h.pointerCancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pointerId: 17 }));
        expect(h.pointerUp).not.toHaveBeenCalled();
        expect(h.commitDirtyTool).not.toHaveBeenCalled();
        expect(h.setToolArgs).not.toHaveBeenCalled();
      }
    );
  });

  describe('re-entering an existing text layer from the canvas', () => {
    const existingTextLayer = (visible: boolean) => ({
      id: 'text-1',
      name: 'Text 1',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 1,
      pos: { x: 0, y: 0, width: 40, height: 20 },
      presentationBounds: null,
      source: {
        kind: 'tool',
        args: makeTextArgs({ text: 'existing text', rect: { x1: 0, y1: 0, x2: 40, y2: 20 } }),
      },
      operations: [],
    });

    it('passes the canvas press point to the newly opened DOM editor', () => {
      h.layers = { 'text-1': existingTextLayer(true) };
      h.activeLayerId = 'text-1';
      const rendered = renderArea();
      const area = rendered.container.firstElementChild as HTMLElement;

      expect(fireEvent.pointerDown(area, { button: 0, clientX: 12, clientY: 8 })).toBe(false);

      expect(h.setActiveLayer).toHaveBeenCalledWith('text-1');
      expect(h.beginTextLayerEdit).toHaveBeenCalledWith('text-1');
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ editingLayerId: 'text-1' }), {
        persistSettings: false,
        isDocumentBacked: true,
        documentBackedLayerId: 'text-1',
      });
      expect(h.requestTextEditFocus).toHaveBeenCalledWith({
        kind: 'point',
        layerId: 'text-1',
        clientX: 12,
        clientY: 8,
      });
      expect(h.pointerDown).not.toHaveBeenCalled();
    });

    it('does not let a hidden active text layer intercept a canvas press', () => {
      h.layers = { 'text-1': existingTextLayer(false) };
      h.activeLayerId = 'text-1';
      const rendered = renderArea();
      const area = rendered.container.firstElementChild as HTMLElement;

      expect(fireEvent.pointerDown(area, { button: 0, clientX: 12, clientY: 8 })).toBe(true);

      expect(h.setToolArgs).not.toHaveBeenCalled();
      expect(h.requestTextEditFocus).not.toHaveBeenCalled();
      expect(h.pointerDown).toHaveBeenCalledOnce();
    });
  });

  /**
   * What a press is aimed at. Photoshop is documented to edit the topmost visible type layer under
   * the pointer, to refuse on a locked one rather than start a new layer, to ignore hidden ones, and
   * to start new type on Shift+click. Nothing here was measured in Photoshop.
   */
  describe('type targeting', () => {
    // Every layer here covers (0, 0) to (40, 20); the press point is inside it.
    const at = { clientX: 12, clientY: 8 };
    const outside = { clientX: 80, clientY: 60 };
    const box = { x: 0, y: 0, width: 40, height: 20 };
    const textLayer = (id: string, order: number, overrides: Record<string, unknown> = {}) => ({
      id,
      name: id,
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order,
      pos: box,
      presentationBounds: null,
      source: {
        kind: 'tool',
        args: makeTextArgs({ text: `${id} words`, rect: { x1: 0, y1: 0, x2: 40, y2: 20 } }),
      },
      operations: [],
      ...overrides,
    });
    const rasterLayer = (id: string, order: number) =>
      textLayer(id, order, { source: { kind: 'blank', color: '#fff', opacity: 1, pos: box } });
    const filter = { id: 'blur-1', kind: 'filter', args: { toolName: 'blur', radius: 4 }, enabled: true };

    const areaOf = (rendered: { container: HTMLElement }) => rendered.container.firstElementChild as HTMLElement;
    /** A primary press; `false` when the component claimed it with `preventDefault`. */
    const press = (area: HTMLElement, init: Record<string, unknown> = at) =>
      fireEvent.pointerDown(area, { button: 0, ...init });

    const expectNothingChanged = () => {
      expect(h.pointerDown, 'the press reached the box gesture').not.toHaveBeenCalled();
      expect(h.setToolArgs).not.toHaveBeenCalled();
      expect(h.setActiveLayer).not.toHaveBeenCalled();
      expect(h.beginTextLayerEdit).not.toHaveBeenCalled();
      expect(h.requestTextEditFocus).not.toHaveBeenCalled();
      expect(h.commitDirtyTool).not.toHaveBeenCalled();
      expect(h.dispatch).not.toHaveBeenCalled();
    };

    const expectEdits = (layerId: string) => {
      expect(h.beginTextLayerEdit).toHaveBeenCalledExactlyOnceWith(layerId);
      expect(h.setActiveLayer).toHaveBeenCalledExactlyOnceWith(layerId);
      expect(h.reportCommandRefusal).not.toHaveBeenCalled();
      expect(h.pointerDown).not.toHaveBeenCalled();
    };

    it.each([
      ['a locked text layer', { locked: true }, 'locked'],
      ['a text layer with an enabled filter', { operations: [filter] }, 'filtered-text'],
      ['a text layer with unusable geometry', { source: undefinedRect() }, 'text-not-editable'],
    ] as const)('refuses a press on %s without placing new text', (_name, overrides, code) => {
      h.layers = { text: textLayer('text', 2, overrides) };
      const area = areaOf(renderArea());

      expect(press(area)).toBe(false);
      fireEvent.pointerUp(area, { button: 0, ...at });

      expectNothingChanged();
      expect(h.reportCommandRefusal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code }),
        expect.any(String)
      );
      expect(area.style.cursor).toBe('not-allowed');
    });

    function undefinedRect() {
      return { kind: 'tool', args: makeTextArgs({ text: 'broken', rect: null }) };
    }

    it('edits a text layer whose filter is disabled', () => {
      h.layers = { text: textLayer('text', 2, { operations: [{ ...filter, enabled: false }] }) };

      press(areaOf(renderArea()));

      expectEdits('text');
    });

    it.each([false, true])('does not target a hidden text layer (locked: %s), so the press places text', (locked) => {
      h.layers = { text: textLayer('text', 2, { visible: false, locked }) };

      expect(press(areaOf(renderArea()))).toBe(true);

      expect(h.pointerDown).toHaveBeenCalledOnce();
      expect(h.beginTextLayerEdit).not.toHaveBeenCalled();
      expect(h.reportCommandRefusal).not.toHaveBeenCalled();
    });

    it('edits the topmost of two overlapping text layers, not the active one underneath', () => {
      h.layers = { under: textLayer('under', 2), over: textLayer('over', 3) };
      h.activeLayerId = 'under';

      press(areaOf(renderArea()));

      expectEdits('over');
    });

    it('refuses a locked text layer on top instead of editing the one underneath', () => {
      h.layers = { under: textLayer('under', 2), over: textLayer('over', 3, { locked: true }) };
      h.activeLayerId = 'under';

      press(areaOf(renderArea()));

      expectNothingChanged();
      expect(h.reportCommandRefusal).toHaveBeenCalledOnce();
    });

    it('edits text that a raster layer covers', () => {
      h.layers = { text: textLayer('text', 2), paint: rasterLayer('paint', 3) };
      h.activeLayerId = 'paint';

      press(areaOf(renderArea()));

      expectEdits('text');
    });

    it('refuses locked text that a raster layer covers', () => {
      h.layers = { text: textLayer('text', 2, { locked: true }), paint: rasterLayer('paint', 3) };

      press(areaOf(renderArea()));

      expectNothingChanged();
      expect(h.reportCommandRefusal).toHaveBeenCalledOnce();
    });

    it.each([false, true])('places new text on Shift+press over existing text (locked: %s)', (locked) => {
      h.layers = { text: textLayer('text', 2, { locked }) };

      expect(press(areaOf(renderArea()), { ...at, shiftKey: true })).toBe(true);

      expect(h.pointerDown).toHaveBeenCalledOnce();
      expect(h.beginTextLayerEdit).not.toHaveBeenCalled();
      expect(h.setActiveLayer).not.toHaveBeenCalled();
      expect(h.reportCommandRefusal).not.toHaveBeenCalled();
    });

    it('retires an earlier refusal when a press is accepted', () => {
      h.layers = { text: textLayer('text', 2) };
      const area = areaOf(renderArea());

      press(area, outside);

      expect(h.clearCommandStatus).toHaveBeenCalledOnce();
    });

    it('ignores a secondary button on locked text', () => {
      h.layers = { text: textLayer('text', 2, { locked: true }) };

      press(areaOf(renderArea()), { ...at, button: 2 });

      expect(h.reportCommandRefusal).not.toHaveBeenCalled();
    });

    describe('with a draft open', () => {
      const openDraft = (overrides: Partial<TextArgs> = {}) =>
        makeTextArgs({ text: 'typed so far', rect: { x1: 60, y1: 40, x2: 99, y2: 70 }, ...overrides });

      it('refuses a press on locked text and leaves the draft exactly as it was', () => {
        toolArgs = openDraft();
        h.layers = { text: textLayer('text', 2, { locked: true }) };
        const area = areaOf(renderArea());

        expect(press(area), 'the editor would lose focus').toBe(false);
        fireEvent.pointerMove(area, { clientX: 30, clientY: 18 });
        fireEvent.pointerUp(area, { button: 0, clientX: 30, clientY: 18 });

        expectNothingChanged();
        expect(h.reportCommandRefusal).toHaveBeenCalledOnce();
      });

      it('asks the box gesture first: a press on the draft box or a handle is not a refusal', () => {
        toolArgs = openDraft();
        h.layers = { text: textLayer('text', 2, { locked: true }) };
        h.edgeAtPoint.mockReturnValue('top-left');

        press(areaOf(renderArea()));

        expect(h.edgeAtPoint).toHaveBeenCalledWith({ x: at.clientX, y: at.clientY });
        expect(h.pointerDown).toHaveBeenCalledOnce();
        expect(h.reportCommandRefusal).not.toHaveBeenCalled();
      });

      it('does not count the layer being edited, which the draft stands in for', () => {
        toolArgs = openDraft({ editingLayerId: 'edited' });
        h.layers = { under: textLayer('under', 2, { locked: true }), edited: textLayer('edited', 3) };

        press(areaOf(renderArea()));

        expectNothingChanged();
        expect(h.reportCommandRefusal).toHaveBeenCalledOnce();
      });

      it('lets Shift+press over locked text place new text', () => {
        toolArgs = openDraft();
        h.layers = { text: textLayer('text', 2, { locked: true }) };

        press(areaOf(renderArea()), { ...at, shiftKey: true });

        expect(h.pointerDown).toHaveBeenCalledOnce();
        expect(h.reportCommandRefusal).not.toHaveBeenCalled();
      });
    });

    describe('hover', () => {
      it('shows not-allowed over text that would refuse, and only there', () => {
        h.layers = { text: textLayer('text', 2, { locked: true }) };
        const area = areaOf(renderArea());

        fireEvent.pointerMove(area, at);
        expect(area.style.cursor).toBe('not-allowed');
        fireEvent.pointerMove(area, outside);
        expect(area.style.cursor).toBe('');
        fireEvent.pointerMove(area, { ...at, shiftKey: true });
        expect(area.style.cursor).toBe('');
        expect(h.reportCommandRefusal, 'hovering reports nothing').not.toHaveBeenCalled();
      });

      it('leaves editable text with the text cursor', () => {
        h.layers = { text: textLayer('text', 2) };
        const area = areaOf(renderArea());

        fireEvent.pointerMove(area, at);

        expect(area.style.cursor).toBe('');
        expect(area).toHaveClass('cursor-text');
      });

      it('leaves the cursor of a draft box handle alone', () => {
        h.layers = { text: textLayer('text', 2, { locked: true }) };
        h.pointerMove.mockImplementation((event: { currentTarget: HTMLElement }) => {
          event.currentTarget.style.cursor = 'move';
          return true;
        });
        const area = areaOf(renderArea());

        fireEvent.pointerMove(area, at);

        expect(area.style.cursor).toBe('move');
      });

      it('leaves the cursor to the box gesture while a button is held', () => {
        h.layers = { text: textLayer('text', 2, { locked: true }) };
        h.isMouseDown.current = true;
        const area = areaOf(renderArea());

        fireEvent.pointerMove(area, at);

        expect(area.style.cursor).toBe('');
      });
    });
  });

  describe('onChangeEnd', () => {
    it('commits the recalculated rect and leaves the tool its own colour', () => {
      h.color = '#ff0000';
      toolArgs = makeTextArgs({ text: 'hi', rect: { x1: 0, y1: 0, x2: 40, y2: 20 }, color: '#0000ff' });
      const newRect = { x1: 0, y1: 0, x2: 55, y2: 20 };
      vi.mocked(calculateNewRect).mockReturnValue(newRect);

      const rendered = renderArea();
      // A real 40x20 drag rather than a bare `onChangeEnd`, because the classification reads the
      // pointer's travel and a rect alone no longer decides it.
      gesture(rendered, { x: 0, y: 0 }, { x: 40, y: 20 }, { x1: 0, y1: 0, x2: 40, y2: 20 });

      // The box is measured from the SEEDED text, not from whatever the args happened to hold: a
      // placement arrives holding Adobe's placeholder, and a box sized from the previous string
      // would be sized from a string the layer will never have.
      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ text: PLACEHOLDER_TEXT, rect: { x1: 0, y1: 0, x2: 40, y2: 20 } }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      // The type colour belongs to the tool and is edited on the options bar. The store's
      // foreground used to be written over it here, which is what made the swatch unwritable: a
      // drag republished the foreground, not the colour the user had chosen.
      // A 40x20 press is a drag, so the committed record also says which of Adobe's two kinds of
      // type layer the gesture placed.
      expect(h.setToolArgs).toHaveBeenCalledWith({
        ...toolArgs,
        text: PLACEHOLDER_TEXT,
        color: '#0000ff',
        rect: newRect,
        kind: 'paragraph',
        placeholderUntouched: true,
        angle: 0,
      });
    });

    it('uses saved Text preferences after committing an existing layer into a new placement', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      const placed = { x1: 60, y1: 60, x2: 100, y2: 80 };
      const savedText = { ...lastSavedSettings.text };
      toolArgs = makeTextArgs({
        text: 'Layer style',
        fontFamily: savedText.fontFamily === 'Georgia' ? 'Arial' : 'Georgia',
        fontSize: savedText.fontSize + 12,
        color: savedText.color === '#ff0000' ? '#00ff00' : '#ff0000',
        angle: 73,
        rect: open,
        editingLayerId: 'text-1',
      });
      h.isDocumentBacked = true;
      h.commitDirtyTool.mockReturnValue({});
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 60 }, { x: 60, y: 60 }, placed);

      expect(h.commitDirtyTool).toHaveBeenCalledOnce();
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({
          text: PLACEHOLDER_TEXT,
          fontFamily: savedText.fontFamily,
          fontSize: savedText.fontSize,
          color: savedText.color,
          angle: NEUTRAL_TEXT_ANGLE,
          rect: placed,
        }),
        { persistSettings: false, isDocumentBacked: false }
      );
      expect(h.setToolArgs.mock.calls[0]?.[0]).not.toHaveProperty('editingLayerId');
    });

    it('uses saved Text preferences after document-backed navigation without an open editor', () => {
      const placed = { x1: 60, y1: 60, x2: 100, y2: 80 };
      const savedText = { ...lastSavedSettings.text };
      toolArgs = makeTextArgs({
        fontFamily: savedText.fontFamily === 'Georgia' ? 'Arial' : 'Georgia',
        fontSize: savedText.fontSize + 12,
        color: savedText.color === '#ff0000' ? '#00ff00' : '#ff0000',
      });
      h.isDocumentBacked = true;
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 60 }, { x: 60, y: 60 }, placed);

      expect(h.commitDirtyTool).not.toHaveBeenCalled();
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({
          text: PLACEHOLDER_TEXT,
          fontFamily: savedText.fontFamily,
          fontSize: savedText.fontSize,
          color: savedText.color,
          rect: placed,
        }),
        { persistSettings: false, isDocumentBacked: false }
      );
      expect(h.setToolArgs.mock.calls[0]?.[0]).not.toHaveProperty('editingLayerId');
    });

    it('commits an empty existing text edit before starting a new placement', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      const placed = { x1: 60, y1: 60, x2: 100, y2: 80 };
      toolArgs = makeTextArgs({ text: '', rect: open, editingLayerId: 'text-1' });
      h.isDocumentBacked = true;
      h.commitDirtyTool.mockReturnValue({});
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 60 }, { x: 60, y: 60 }, placed);

      expect(h.commitDirtyTool).toHaveBeenCalledOnce();
      expect(h.commitDirtyTool.mock.invocationCallOrder[0]).toBeLessThan(h.setToolArgs.mock.invocationCallOrder[0]);
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ text: PLACEHOLDER_TEXT, rect: placed }), {
        persistSettings: false,
        isDocumentBacked: false,
      });
      expect(h.setToolArgs.mock.calls[0]?.[0]).not.toHaveProperty('editingLayerId');
    });

    it('resets the previous layer angle when a canvas placement implicitly commits its draft', () => {
      toolArgs = makeTextArgs({ text: 'Rotation source', angle: 73, rect: { x1: 0, y1: 0, x2: 40, y2: 20 } });
      h.commitDirtyTool.mockReturnValue({} as never);
      vi.mocked(calculateNewRect).mockReturnValue({ x1: 60, y1: 60, x2: 100, y2: 80 });

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 60 }, { x: 60, y: 60 }, { x1: 60, y1: 60, x2: 60, y2: 60 });

      expect(h.commitDirtyTool).toHaveBeenCalledOnce();
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ text: PLACEHOLDER_TEXT, angle: 0, rect: { x1: 60, y1: 60, x2: 100, y2: 80 } })
      );
    });

    it('does not republish the args when only the store foreground changed', () => {
      h.color = '#ff0000';
      toolArgs = makeTextArgs({ text: 'hi', rect: { x1: 0, y1: 0, x2: 40, y2: 20 }, color: '#0000ff' });
      vi.mocked(calculateNewRect).mockReturnValue({ x1: 0, y1: 0, x2: 55, y2: 20 });
      const { rerender } = renderArea();

      h.color = '#00ff00';
      act(() => {
        rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
      });

      expect(h.setToolArgs).not.toHaveBeenCalled();
    });

    it('publishes the placement exactly once when a rect can be calculated', () => {
      renderArea();
      vi.mocked(calculateNewRect).mockReturnValue({ x1: 0, y1: 0, x2: 10, y2: 10 });

      act(() => h.useRectProps.current!.onChangeEnd({ x1: 0, y1: 0, x2: 10, y2: 10 }));

      expect(h.setToolArgs).toHaveBeenCalledTimes(1);
    });

    it('drops the publish when no rect can be calculated', () => {
      renderArea();
      vi.mocked(calculateNewRect).mockReturnValue(null);

      act(() => h.useRectProps.current!.onChangeEnd({ x1: 0, y1: 0, x2: 10, y2: 10 }));

      expect(h.setToolArgs).not.toHaveBeenCalled();
    });

    it('commits a drag as a paragraph box, with the dragged rect handed over unchanged', () => {
      const dragged = { x1: 10, y1: 20, x2: 90, y2: 60 };
      toolArgs = makeTextArgs({ text: 'hi', rect: dragged });
      vi.mocked(calculateNewRect).mockReturnValue(dragged);

      const rendered = renderArea();
      gesture(rendered, { x: 100, y: 100 }, { x: 260, y: 200 }, dragged);

      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', rect: dragged }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', rect: dragged, text: PLACEHOLDER_TEXT })
      );
    });

    it('commits a click as a point box, collapsing the rect onto the press origin', () => {
      const clicked = { x1: 12, y1: 34, x2: 12, y2: 34 };
      toolArgs = makeTextArgs({ text: 'hi', rect: clicked });
      vi.mocked(calculateNewRect).mockReturnValue(clicked);

      const rendered = renderArea();
      gesture(rendered, { x: 12, y: 34 }, { x: 14, y: 35 }, clicked);

      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'point', rect: { x1: 12, y1: 34, x2: 12, y2: 34 } }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'point', text: PLACEHOLDER_TEXT }));
    });

    it('treats a 4px-wide, 1px-tall press as a drag: crossing the threshold on ONE axis is enough', () => {
      const dragged = { x1: 5, y1: 5, x2: 9, y2: 6 };
      toolArgs = makeTextArgs({ text: 'hi', rect: dragged });
      vi.mocked(calculateNewRect).mockReturnValue(dragged);

      const rendered = renderArea();
      gesture(rendered, { x: 20, y: 20 }, { x: 24, y: 21 }, dragged);

      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', rect: dragged }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', text: PLACEHOLDER_TEXT })
      );
    });

    it('treats a 200px-wide, 3px-tall press as a drag too: a height inside the threshold decides nothing alone', () => {
      const dragged = { x1: 0, y1: 10, x2: 200, y2: 13 };
      toolArgs = makeTextArgs({ text: 'hi', rect: dragged });
      vi.mocked(calculateNewRect).mockReturnValue(dragged);

      const rendered = renderArea();
      gesture(rendered, { x: 0, y: 10 }, { x: 200, y: 13 }, dragged);

      // The click test is the AND of two per-axis verdicts, so the negation is their OR: 3px of
      // travel on y is not a click, and the 200px on x carries the drag on its own. The rect is
      // handed over as dragged, which is what a collapsed point box would not be.
      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', rect: dragged }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', text: PLACEHOLDER_TEXT })
      );
    });

    it('treats a press exactly at the threshold, 3px by 3px, as a click', () => {
      const rect = { x1: 7, y1: 8, x2: 10, y2: 11 };
      toolArgs = makeTextArgs({ text: 'hi', rect });
      vi.mocked(calculateNewRect).mockReturnValue({ x1: 7, y1: 8, x2: 7, y2: 8 });

      const rendered = renderArea();
      gesture(rendered, { x: 30, y: 40 }, { x: 33, y: 43 }, rect);

      // `<=` and not `<`: the threshold is the largest press still counted as a click on BOTH
      // axes, so a 4px travel is the first that is not.
      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'point', rect: { x1: 7, y1: 8, x2: 7, y2: 8 }, text: PLACEHOLDER_TEXT }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'point' }));
    });

    // THE REGRESSION. The threshold was read off the rect `useRect` handed back, and for a press
    // inside an existing draft that rect is the DRAFT — so a box holding any text was always wider
    // and taller than 3px and every such press was classified as a drag. Placing a point draft,
    // typing into it, and clicking inside it "to say where the box is" silently turned it into a
    // paragraph box, and `calculateNewRect` re-wrapped the text at the new width inside a frame
    // that never moved. No threshold value fixes this: the quantity being measured was the box,
    // not the gesture.
    it('does NOT reclassify a draft when the press lands inside it', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      // A PARAGRAPH draft, and a press that travelled 1px. The two rules now DISAGREE: travel alone
      // says point, and the guard says leave a paragraph box alone. A point-type fixture would make
      // them agree, which is what made this test pass with the guard deleted — a regression test
      // whose two answers are the same is not a regression test.
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'paragraph' } as Partial<TextArgs>);
      // `useRect` reports `'inside'` for a press strictly within an existing rect — this is the fact
      // the component reads to know the press was not a placement.
      h.currentEdgeRef.current = 'inside';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 25 }, { x: 61, y: 25 }, existing);

      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'paragraph', rect: existing }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'paragraph' }));
    });

    it('keeps the angle a rotation release has just published instead of writing back the angle it rendered with', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      // The rendered args hold 84.8, the angle of the last move that had been rendered. `useRect` applies
      // the final move and the release in one event turn, so it publishes 90 through `onRotationChange`
      // and calls `onChangeEnd` before React has rendered 90. Writing `args.angle` back (84.8) over it lost
      // the last step of the rotation; the e2e text-rotation tests read exactly 84.80453716911904 when the
      // release beat the render.
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 84.8 } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'rotate';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      renderArea();
      act(() => {
        h.useRectProps.current!.onRotationChange?.(90);
        h.useRectProps.current!.onChangeEnd(existing);
      });

      expect(h.setToolArgs.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ angle: 90 }));
    });

    it('prefers the rendered angle once a render has followed the published rotation', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 84.8 } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'inside';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      const rendered = renderArea();
      act(() => h.useRectProps.current!.onRotationChange?.(90));
      // Something else (an undo, another control) moved the angle, and the component rendered it.
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 120 } as Partial<TextArgs>);
      rendered.rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
      act(() => h.useRectProps.current!.onChangeEnd(existing));

      expect(h.setToolArgs.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ angle: 120 }));
    });

    it('uses a published rotation once: the next release without a new rotation takes the rendered angle', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 84.8 } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'rotate';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      renderArea();
      act(() => {
        h.useRectProps.current!.onRotationChange?.(90);
        h.useRectProps.current!.onChangeEnd(existing);
      });
      h.currentEdgeRef.current = 'inside';
      act(() => h.useRectProps.current!.onChangeEnd(existing));

      expect(h.setToolArgs.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ angle: 84.8 }));
    });

    it('a placement after a rotation release starts at the neutral angle and takes nothing from the published rotation', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      const placed = { x1: 60, y1: 60, x2: 100, y2: 80 };
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 84.8 } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'rotate';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      const rendered = renderArea();
      act(() => {
        h.useRectProps.current!.onRotationChange?.(90);
        h.useRectProps.current!.onChangeEnd(existing);
      });
      // The next press lands on empty canvas: a placement, not a gesture on the rotated draft.
      h.currentEdgeRef.current = null;
      h.commitDirtyTool.mockReturnValue({});
      vi.mocked(calculateNewRect).mockReturnValue(placed);
      gesture(rendered, { x: 60, y: 60 }, { x: 60, y: 60 }, placed);

      expect(h.setToolArgs.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ angle: NEUTRAL_TEXT_ANGLE, rect: placed })
      );
    });

    it('still takes the angle from the rendered args when no rotation was published since the last render', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point', angle: 30 } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'inside';
      vi.mocked(calculateNewRect).mockReturnValue(existing);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 25 }, { x: 61, y: 25 }, existing);

      expect(h.setToolArgs.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ angle: 30 }));
    });

    it('leaves the origin of a scaled text layer to the handle drag alone (PEWORK-2212)', () => {
      const resized = { x1: 10, y1: 10, x2: 200, y2: 40 };
      h.layers = {
        'text-1': {
          id: 'text-1',
          pos: { x: 10, y: 10, width: 110, height: 30 },
          operations: [
            { id: 'a', kind: 'affine-transform', transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }, enabled: true },
          ],
          source: { kind: 'tool', args: { toolName: 'text' } },
        },
      };
      toolArgs = makeTextArgs({ text: 'hello', rect: resized, editingLayerId: 'text-1' } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'right';
      vi.mocked(calculateNewRect).mockReturnValue(resized);

      const rendered = renderArea();
      expect(h.useRectProps.current!.holdTurnedSides).toBe(false);
      gesture(rendered, { x: 120, y: 25 }, { x: 200, y: 25 }, resized);

      expect(vi.mocked(calculateNewRect).mock.calls.at(-1)![3]).toBe(true);
    });

    it('does not reclassify a PARAGRAPH draft when a handle is dragged, and hands the rect through', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      const resized = { x1: 10, y1: 10, x2: 200, y2: 40 };
      // A POINT draft, and a handle drag that travelled 80px — far past the threshold. Again the two
      // rules disagree: travel alone says paragraph, and the guard says leave point type alone. This
      // fixture also passes with the ENTIRE production change reverted, because the old extent rule
      // read a 190x30 rect as a drag too; that is the second half of why it is worth pinning.
      toolArgs = makeTextArgs({ text: 'hello', rect: existing, kind: 'point' } as Partial<TextArgs>);
      h.currentEdgeRef.current = 'right';
      vi.mocked(calculateNewRect).mockReturnValue(resized);

      const rendered = renderArea();
      gesture(rendered, { x: 120, y: 25 }, { x: 200, y: 25 }, resized);

      expect(calculateNewRect).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'point', rect: resized }),
        h.toolOverlayRef,
        { width: 100, height: 100 },
        false
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'point' }));
    });

    it.each([
      ['move', 'inside', { x1: 20, y1: 20, x2: 130, y2: 50 }],
      ['resize', 'right', { x1: 10, y1: 10, x2: 200, y2: 40 }],
    ] as const)('preserves the existing Text layer target during a %s', (_gesture, edge, updated) => {
      const original = { x1: 10, y1: 10, x2: 120, y2: 40 };
      toolArgs = makeTextArgs({
        text: 'Existing text',
        rect: original,
        kind: 'paragraph',
        editingLayerId: 'text-1',
      });
      h.isDocumentBacked = true;
      h.currentEdgeRef.current = edge;
      vi.mocked(calculateNewRect).mockReturnValue(updated);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 25 }, { x: 80, y: 35 }, updated);

      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ editingLayerId: 'text-1', text: 'Existing text', rect: updated }),
        { persistSettings: false, isDocumentBacked: true, documentBackedLayerId: 'text-1' }
      );
    });
  });

  /**
   * The two halves of Adobe's arrival: "A layer is created immediately, containing placeholder text
   * that previews font, size and colour" (the text, here) and the commit of whatever was already
   * being typed (the history entry, here). The SELECTION half is `TextEditOverlay`'s.
   */
  describe('placing a box', () => {
    it('a placement seeds the box with the Adobe placeholder text', () => {
      const placed = { x1: 12, y1: 34, x2: 12, y2: 34 };
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 12, y: 34 }, { x: 14, y: 35 }, placed);

      // Spelled out twice on purpose: the literal is the contract as Adobe states it, and the
      // imported constant is the same string, so a change to `PLACEHOLDER_TEXT` is a visible
      // failure here rather than a silent one in a screenshot.
      expect(PLACEHOLDER_TEXT).toBe('Lorem ipsum');
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Lorem ipsum', placeholderUntouched: true })
      );
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ text: PLACEHOLDER_TEXT }));
    });

    it('a placement with no draft open commits nothing', () => {
      const placed = { x1: 12, y1: 34, x2: 12, y2: 34 };
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      // The default args: no text and no box, which is what "no draft is open" is.
      const rendered = renderArea();
      gesture(rendered, { x: 12, y: 34 }, { x: 14, y: 35 }, placed);

      // A commit here would create a layer out of nothing. There is no draft rectangle or existing
      // editing-layer target to commit, so the placement starts directly.
      expect(h.commitDirtyTool).not.toHaveBeenCalled();
      expect(h.setToolArgs).toHaveBeenCalledTimes(1);
    });

    it('a placement while a draft is open commits that draft exactly once and publishes the new box', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      const placed = { x1: 100, y1: 100, x2: 100, y2: 100 };
      toolArgs = makeTextArgs({ text: 'typed so far', rect: open, kind: 'point' });
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 100, y: 100 }, { x: 102, y: 101 }, placed);

      // It used to do neither: a second click overwrote `args` with a fresh box and the typed text
      // was gone with no history entry, because a draft is not yet a layer and nothing had recorded
      // it. Exactly once, because a commit creates a layer and a second one would create a second.
      expect(h.commitDirtyTool).toHaveBeenCalledTimes(1);
      // And the published box is the NEW one, at the second click's coordinates.
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ rect: placed }));
      expect(h.setToolArgs).toHaveBeenCalledWith(expect.objectContaining({ text: PLACEHOLDER_TEXT }));
    });

    it('commits the open draft before publishing the new box', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      const placed = { x1: 100, y1: 100, x2: 100, y2: 100 };
      toolArgs = makeTextArgs({ text: 'typed so far', rect: open, kind: 'point' });
      vi.mocked(calculateNewRect).mockReturnValue(placed);

      const rendered = renderArea();
      gesture(rendered, { x: 100, y: 100 }, { x: 102, y: 101 }, placed);

      // The order IS the behaviour. `commitDirtyTool` creates the layer and clears `text`/`rect` by
      // writing the tool args back, so publishing first would commit the NEW box with the OLD text
      // — a text layer at the second click's coordinates holding the first click's words. Call
      // order is the only thing that distinguishes the two, so it is asserted rather than assumed.
      expect(h.commitDirtyTool.mock.invocationCallOrder[0]).toBeLessThan(h.setToolArgs.mock.invocationCallOrder[0]);
    });

    it('keeps the current draft when commit fails instead of placing another box', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      const placed = { x1: 100, y1: 100, x2: 100, y2: 100 };
      toolArgs = makeTextArgs({ text: 'typed so far', rect: open, kind: 'point' });
      vi.mocked(calculateNewRect).mockReturnValue(placed);
      h.commitDirtyTool.mockReturnValueOnce(null);

      const rendered = renderArea();
      gesture(rendered, { x: 100, y: 100 }, { x: 102, y: 101 }, placed);

      expect(h.commitDirtyTool).toHaveBeenCalledOnce();
      expect(h.setToolArgs).not.toHaveBeenCalled();
    });

    // PEWORK-1878: the hook only keeps the open draft's box if the refusal reaches it.
    it('tells the hook it did not take the new box when the commit is refused', () => {
      const open = { x1: 10, y1: 10, x2: 40, y2: 30 };
      toolArgs = makeTextArgs({ text: 'typed so far', rect: open, kind: 'point' });
      h.commitDirtyTool.mockReturnValueOnce(null);
      renderArea();

      let answer: unknown;
      act(() => void (answer = h.useRectProps.current!.onChangeEnd({ x1: 100, y1: 100, x2: 100, y2: 100 })));

      expect(answer).toBe(false);
    });

    it('a press inside an existing box moves it without committing or re-seeding the text', () => {
      const existing = { x1: 10, y1: 10, x2: 120, y2: 40 };
      const moved = { x1: 12, y1: 12, x2: 122, y2: 42 };
      toolArgs = makeTextArgs({ text: 'hello world', rect: existing, kind: 'point' });
      // `'inside'`: the press landed in a box that was already there, so the gesture is a move. Only
      // `useRect` can answer this, because only `useRect` ran `getEdgeAtPoint`.
      h.currentEdgeRef.current = 'inside';
      vi.mocked(calculateNewRect).mockReturnValue(moved);

      const rendered = renderArea();
      gesture(rendered, { x: 60, y: 25 }, { x: 61, y: 25 }, moved);

      // Not committed — a move of a draft is not an exit from it — and NOT re-seeded: the placeholder
      // belongs to the ARRIVAL of a box, and a move is not an arrival. Re-seeding here would throw
      // away whatever the user has typed the moment they nudge the box they are typing into, which
      // is the same class of defect as the reclassification above it.
      expect(h.commitDirtyTool).not.toHaveBeenCalled();
      expect(h.setToolArgs).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'hello world', rect: moved, kind: 'point' })
      );
      expect(h.setToolArgs).not.toHaveBeenCalledWith(expect.objectContaining({ text: PLACEHOLDER_TEXT }));
    });
  });

  /**
   * Ordinary drafts use the DOM for visible ink. Small Caps drafts use the Canvas renderer shared
   * with commit so the browser's platform-specific DOM synthesis cannot change their preview.
   */
  describe('text preview', () => {
    it('repaints once the text becomes non-empty', () => {
      const { rerender } = renderArea();
      h.redraw.mockClear();

      // The box arrives WITH the text — a placement seeds it — so the repaint is gated on both and
      // a rerender carrying only one of them paints nothing.
      toolArgs = makeTextArgs({ text: 'hi', rect: { x1: 5, y1: 6, x2: 50, y2: 30 } });
      act(() => {
        rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
      });

      expect(h.redraw).toHaveBeenCalledTimes(1);
    });

    it('repaints when the box moves under an unchanged text', () => {
      toolArgs = makeTextArgs({ text: 'hi', rect: { x1: 5, y1: 6, x2: 50, y2: 30 } });
      const { rerender } = renderArea();
      h.redraw.mockClear();

      // Point type grows and shrinks with its content, so the box is recomputed from the text on
      // every keystroke and `args.rect` changes while `args.text` may not. The boundary has to
      // follow it or the ink leaves the box, which is why the rect is a dependency of its own.
      toolArgs = makeTextArgs({ text: 'hi', rect: { x1: 5, y1: 6, x2: 90, y2: 44 } });
      act(() => {
        rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
      });

      expect(h.redraw).toHaveBeenCalledTimes(1);
    });

    it('repaints when Small Caps changes under unchanged text and bounds', () => {
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'Wave', rect });
      const { rerender } = renderArea();
      h.redraw.mockClear();

      toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
      act(() => {
        rerender(<TextToolArea overlayCtxRef={{ current: null }} />);
      });

      expect(h.redraw).toHaveBeenCalledTimes(1);
    });

    it('does not repaint while the text is still empty', () => {
      renderArea();

      expect(h.redraw).not.toHaveBeenCalled();
    });

    it('does not repaint while the box is still missing', () => {
      toolArgs = makeTextArgs({ text: 'hi', rect: null });

      renderArea();

      // The other half of the gate, and the reason the repaint effect lists both: there is no
      // boundary to follow, and `redrawText` was the only consumer of a box that did not have one.
      expect(h.redraw).not.toHaveBeenCalled();
    });

    it('leaves ordinary text ink to the DOM preview', () => {
      const ctx = makeMockCtx();
      toolArgs = makeTextArgs({ text: 'hello', rect: { x1: 5, y1: 6, x2: 50, y2: 30 }, color: '#0000ff' });
      // OVERFLOWING on purpose. The overflow branch is the only one that reaches a drawing call, so
      // a test that laid the text out as fitting would pass against a component that painted the ink
      // wherever overflow happened to be true, and would say nothing about the normal case.
      laysOutAsOverflowing(true);

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!({ x1: 5, y1: 6, x2: 50, y2: 30 }));

      // The DOM overlay owns ordinary-text ink. `renderText` is real here, so this assertion fails
      // if a normal draft accidentally starts painting a second copy into the overlay canvas.
      expect(ctx.fillText).not.toHaveBeenCalled();
      expect(ctx.fill).not.toHaveBeenCalled();
    });

    it('publishes Small Caps drafts through the document layer compositor', () => {
      const ctx = makeMockCtx();
      const modelRect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      const previewRect = { x1: 10, y1: 12, x2: 60, y2: 42 };
      toolArgs = makeTextArgs({ text: 'Wave', rect: modelRect, color: '#0000ff', smallCaps: true });
      vi.mocked(layoutText).mockReturnValue({ lines: ['Wave'], overflow: true });

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!({ ...previewRect }));

      expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledWith(toolArgs, previewRect);
      expect(renderText).not.toHaveBeenCalled();
      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(drawOverflowIndicator).toHaveBeenCalledWith(ctx, previewRect, '#0000ff');
    });

    it.each(['unavailable', 'failed'] as const)(
      'keeps a new Small Caps draft visible on the overlay when compositor publication is %s',
      (publication) => {
        const ctx = makeMockCtx();
        const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
        toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
        h.publishSmallCapsTextDraftPreview.mockReturnValue(publication);

        renderArea({ current: ctx });
        act(() => h.useRectProps.current!.onRepaint!(rect));

        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledWith(toolArgs, rect);
        expect(renderText).toHaveBeenCalledWith(ctx, expect.objectContaining({ smallCaps: true }), {
          overflowIndicator: true,
        });
      }
    );

    it('keeps a deferred Small Caps draft compositor-owned when publication later succeeds', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
      h.publishSmallCapsTextDraftPreview.mockReturnValueOnce('deferred').mockReturnValueOnce('rendered');

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!(rect));
      act(() => h.useRectProps.current!.onRepaint!(rect));

      expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledWith(toolArgs, rect);
      expect(renderText).not.toHaveBeenCalled();
      expect(ctx.fillText).not.toHaveBeenCalled();
    });

    it.each([
      ['a new draft', {}],
      ['an edit of a layer', { editingLayerId: 'text-1' }],
    ] as const)(
      'reads the answer of a held page as nothing to do for %s: no fallback layout, no retry, no cleanup and no chrome',
      (_name, extra) => {
        const ctx = makeMockCtx();
        const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
        toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true, ...extra });
        h.publishSmallCapsTextDraftPreview.mockReturnValue('deferred');
        vi.useFakeTimers();

        const rendered = renderArea({ current: ctx });
        try {
          act(() => h.useRectProps.current!.onRepaint!(rect));
          act(() => vi.advanceTimersByTime(60_000));

          expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledTimes(1);
          expect(renderText).not.toHaveBeenCalled();
          expect(ctx.fillText).not.toHaveBeenCalled();
          expect(drawOverflowIndicator).not.toHaveBeenCalled();
          expect(h.clearSmallCapsTextDraftPreview).not.toHaveBeenCalled();

          h.publishSmallCapsTextDraftPreview.mockReturnValue('rendered');
          act(() => h.useRectProps.current!.onRepaint!(rect));
          expect(h.publishSmallCapsTextDraftPreview, 'the next ordinary repaint asks again').toHaveBeenCalledTimes(2);
        } finally {
          rendered.unmount();
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      }
    );

    it('drops a retry that fires while a command holds the page, and does not arm another', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
      h.publishSmallCapsTextDraftPreview.mockReturnValueOnce('overlay-deferred').mockReturnValue('deferred');
      vi.useFakeTimers();

      const rendered = renderArea({ current: ctx });
      try {
        act(() => h.useRectProps.current!.onRepaint!(rect));
        act(() => vi.advanceTimersByTime(250));
        expect(h.publishSmallCapsTextDraftPreview, 'the armed retry fired once').toHaveBeenCalledTimes(2);

        act(() => vi.advanceTimersByTime(60_000));

        expect(h.publishSmallCapsTextDraftPreview, 'and nothing re-armed it').toHaveBeenCalledTimes(2);
        expect(renderText).not.toHaveBeenCalled();
        expect(h.clearSmallCapsTextDraftPreview).not.toHaveBeenCalled();
      } finally {
        rendered.unmount();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it('repaints the overlay fallback after a deferred cleanup clears stale compositor ink', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
      h.publishSmallCapsTextDraftPreview.mockReturnValueOnce('overlay-deferred').mockReturnValueOnce('unavailable');
      vi.useFakeTimers();

      const rendered = renderArea({ current: ctx });
      try {
        act(() => h.useRectProps.current!.onRepaint!(rect));
        expect(renderText).not.toHaveBeenCalled();

        act(() => vi.advanceTimersByTime(250));
        expect(renderText).toHaveBeenCalledWith(ctx, expect.objectContaining({ smallCaps: true }), {
          overflowIndicator: true,
        });
      } finally {
        rendered.unmount();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it('keeps compositor ownership when a deferred overlay retry later succeeds', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'Wave', rect, smallCaps: true });
      h.publishSmallCapsTextDraftPreview.mockReturnValueOnce('overlay-deferred').mockReturnValueOnce('rendered');
      vi.useFakeTimers();

      const rendered = renderArea({ current: ctx });
      try {
        act(() => h.useRectProps.current!.onRepaint!(rect));
        expect(renderText).not.toHaveBeenCalled();

        act(() => vi.advanceTimersByTime(250));
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledTimes(2);
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenNthCalledWith(2, toolArgs, rect);
        expect(renderText).not.toHaveBeenCalled();
        expect(ctx.fillText).not.toHaveBeenCalled();
      } finally {
        rendered.unmount();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it('retries a failed Small Caps edit with the latest text and rectangle', () => {
      const ctx = makeMockCtx();
      const firstRect = { x1: 105, y1: 206, x2: 150, y2: 230 };
      const latestRect = { x1: 112, y1: 208, x2: 194, y2: 232 };
      toolArgs = makeTextArgs({ text: 'Wave', rect: firstRect, smallCaps: true, editingLayerId: 'text-1' });
      h.publishSmallCapsTextDraftPreview
        .mockReturnValueOnce('failed')
        .mockReturnValueOnce('failed')
        .mockReturnValueOnce('rendered');
      vi.useFakeTimers();

      const rendered = renderArea({ current: ctx });
      try {
        act(() => h.useRectProps.current!.onRepaint!(firstRect));
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledTimes(1);
        expect(renderText).not.toHaveBeenCalled();

        toolArgs = makeTextArgs({
          text: 'Updated Small Caps',
          rect: latestRect,
          smallCaps: true,
          editingLayerId: 'text-1',
        });
        rendered.rerender(<TextToolArea overlayCtxRef={{ current: ctx }} />);
        act(() => h.useRectProps.current!.onRepaint!(latestRect));
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledTimes(2);
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenNthCalledWith(2, toolArgs, latestRect);

        act(() => vi.advanceTimersByTime(250));
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenCalledTimes(3);
        expect(h.publishSmallCapsTextDraftPreview).toHaveBeenNthCalledWith(3, toolArgs, latestRect);
        expect(renderText).not.toHaveBeenCalled();
        expect(ctx.fillText).not.toHaveBeenCalled();
      } finally {
        rendered.unmount();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    it('keeps the committed source hidden when a failed Small Caps edit returns to DOM text', () => {
      const ctx = makeMockCtx();
      const overlayCtxRef = { current: ctx };
      const rect = { x1: 105, y1: 206, x2: 150, y2: 230 };
      toolArgs = makeTextArgs({ text: 'Updated', rect, smallCaps: true, editingLayerId: 'text-1' });
      h.publishSmallCapsTextDraftPreview.mockReturnValue('failed');

      const rendered = renderArea(overlayCtxRef);
      act(() => h.useRectProps.current!.onRepaint!(rect));
      expect(renderText).not.toHaveBeenCalled();

      toolArgs = { ...toolArgs, smallCaps: false };
      rendered.rerender(<TextToolArea overlayCtxRef={overlayCtxRef} />);
      expect(h.clearSmallCapsTextDraftPreview).toHaveBeenLastCalledWith('text-1', 'hide-committed');

      act(() => h.useRectProps.current!.onRepaint!(rect));
      expect(h.clearSmallCapsTextDraftPreview).toHaveBeenLastCalledWith('text-1', 'hide-committed');
    });

    it.each(['unavailable', 'failed'] as const)(
      'does not paint an existing Small Caps draft above its layer composite when publication is %s',
      (publication) => {
        const ctx = makeMockCtx();
        const rect = { x1: 105, y1: 206, x2: 150, y2: 230 };
        toolArgs = makeTextArgs({
          text: 'i',
          rect,
          smallCaps: true,
          angle: 30,
          kind: 'point',
          editingLayerId: 'text-1',
        });
        h.layers = {
          'text-1': {
            visible: true,
            opacity: 0.5,
            blendMode: 'multiply',
            order: 1,
            pos: { x: 100, y: 200, width: 50, height: 30 },
            operations: [{ id: 'filter-1', kind: 'filter', enabled: true }],
          },
          above: { visible: true, order: 2, pos: { x: 0, y: 0, width: 100, height: 100 } },
        };
        h.publishSmallCapsTextDraftPreview.mockReturnValue(publication);

        renderArea({ current: ctx });
        act(() => h.useRectProps.current!.onRepaint!(rect));

        expect(renderText).not.toHaveBeenCalled();
        expect(ctx.translate).not.toHaveBeenCalled();
        expect(ctx.transform).not.toHaveBeenCalled();
        expect(ctx.rotate).not.toHaveBeenCalled();
        expect(ctx.drawImage).not.toHaveBeenCalled();
      }
    );

    it('draws the overflow indicator in the tool colour when layoutText reports overflow', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      h.color = '#00ff00';
      toolArgs = makeTextArgs({ text: 'hello', rect, color: '#0000ff' });
      laysOutAsOverflowing(true);

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!(rect));

      // The indicator is the exception that survives the ink removal: it is box CHROME, and Adobe
      // draws "a small box or circle containing a plus symbol (+) appears in place of a handle in
      // the corner of the boundary". The colour is the tool's own swatch and not the store's
      // foreground, which is a different colour on purpose.
      expect(drawOverflowIndicator).toHaveBeenCalledWith(ctx, rect, '#0000ff');
      // The overflow is ASKED for, not drawn on the way to an answer: the box height is the last
      // argument, so a layout asked without it is asked a question it cannot answer.
      expect(layoutText).toHaveBeenCalledWith(
        ctx,
        expect.objectContaining({ color: '#0000ff' }),
        'hello',
        Infinity,
        24
      );
    });

    it('draws no overflow indicator when the text fits inside the box', () => {
      const ctx = makeMockCtx();
      const rect = { x1: 5, y1: 6, x2: 50, y2: 30 };
      toolArgs = makeTextArgs({ text: 'hello', rect, color: '#0000ff' });
      laysOutAsOverflowing(false);

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!(rect));

      expect(drawOverflowIndicator).not.toHaveBeenCalled();
    });

    it('asks nothing when there is no text to lay out', () => {
      const ctx = makeMockCtx();
      toolArgs = makeTextArgs({ text: undefined, rect: { x1: 0, y1: 0, x2: 10, y2: 10 } });

      renderArea({ current: ctx });
      act(() => h.useRectProps.current!.onRepaint!({ x1: 0, y1: 0, x2: 10, y2: 10 }));

      // Not even the question is worth asking with nothing to lay out, and a measurement against an
      // empty string is the one call `layoutText` documents as skippable.
      expect(layoutText).not.toHaveBeenCalled();
      expect(drawOverflowIndicator).not.toHaveBeenCalled();
      expect(ctx.fillText).not.toHaveBeenCalled();
    });

    it('skips the repaint when the overlay context is unavailable', () => {
      toolArgs = makeTextArgs({ text: 'hello', rect: { x1: 0, y1: 0, x2: 10, y2: 10 } });

      renderArea({ current: null });
      act(() => h.useRectProps.current!.onRepaint!({ x1: 0, y1: 0, x2: 10, y2: 10 }));

      expect(layoutText).not.toHaveBeenCalled();
      expect(drawOverflowIndicator).not.toHaveBeenCalled();
    });
  });
});
