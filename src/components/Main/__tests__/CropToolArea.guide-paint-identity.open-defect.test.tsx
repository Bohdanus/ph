import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import { forgetPaintedDocument, markPaintedDocument } from '../../../contexts/painted-document.ts';
import { CropToolArea } from '../CropToolArea.tsx';

/**
 * PEWORK-2331, open: the composition guide takes its colour from a sample of the shared document canvas. That canvas is
 * reused from photo to photo and can still hold the previous photo's pixels, and the sampler reads it without asking
 * whose they are. Only the guide's colour is affected; no pixel or history entry changes. Each `it.fails` states the
 * wanted behaviour and becomes an ordinary test with the fix.
 */

const NEUTRAL = 'rgba(255, 255, 255, 0.8)';
const LIGHT = 200;
const DARK = 20;
const guideOver = (value: number) => `rgba(${255 - value}, ${255 - value}, ${255 - value}, 0.8)`;

const h = vi.hoisted(() => ({
  documentId: 'photo-a',
  canvas: { current: null as HTMLCanvasElement | null },
  layers: {},
  rect: { x1: 100, y1: 100, x2: 400, y2: 300 },
  rectProps: null as UseRectProps | null,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      documentId: h.documentId,
      canvasRef: h.canvas,
      containerRef: { current: null },
      toolOverlayRef: { current: null },
      layers: h.layers,
      totalSize: { width: 800, height: 600 },
      documentFrame: { x: 0, y: 0, width: 800, height: 600 },
      viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0 },
      history: [],
      historyIndex: 0,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'crop', rect: h.rect, preRatioRect: null, aspectRatio: null },
    setToolArgs: vi.fn(),
  }),
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  MAX_DOCUMENT_FRAME_AREA: 16_777_216,
  MAX_DOCUMENT_FRAME_SIDE: 4096,
  useLayers: () => ({ applyDocumentCrop: vi.fn() }),
}));

vi.mock('../../../hooks/useRect.ts', () => ({
  ROTATE_HANDLE_OFFSET: 36,
  computeOverlayColor: vi.fn(),
  drawCropOverlay: vi.fn(),
  useRect: (props: UseRectProps) => {
    h.rectProps = props;
    return {
      pointerHandlers: {},
      rectHandles: { redraw: vi.fn() },
      pointerState: {
        dimensionsRef: {
          current: {
            innerWidth: 800,
            innerHeight: 600,
            outerWidth: 800,
            outerHeight: 600,
            offsetX: 0,
            offsetY: 0,
            scale: 1,
          },
        },
        isMouseDown: { current: false },
      },
    };
  },
}));

describe('CropToolArea composition guide sample (PEWORK-2331)', () => {
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame = 0;
  /** The grey the document canvas holds right now. */
  let pixels = LIGHT;
  let read = 0;
  let sampled: unknown[];

  beforeEach(() => {
    frames = new Map();
    pixels = LIGHT;
    sampled = [];
    h.documentId = 'photo-a';
    h.canvas.current = document.createElement('canvas');
    markPaintedDocument(h.canvas.current, 'photo-a');
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: (source: unknown) => {
        sampled.push(source);
        read = pixels;
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4).fill(read),
        width,
        height,
      }),
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const runFrames = () =>
    act(() => {
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback(0);
    });

  const mount = () => {
    const view = render(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
    act(() => void h.rectProps!.onRepaint!(h.rect));
    const repaint = () => view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
    const stroke = () =>
      view.container.querySelector('[data-testid="crop-composition-guide"] path')!.getAttribute('stroke');
    return { ...view, repaint, stroke };
  };

  it('control: colours the guide against the pixels of the photo that is painted', () => {
    const area = mount();
    runFrames();

    expect(sampled).toEqual([h.canvas.current]);
    expect(area.stroke()).toBe(guideOver(LIGHT));
  });

  it('control: still samples a canvas that no paint has marked', () => {
    forgetPaintedDocument(h.canvas.current!);
    const area = mount();
    runFrames();

    expect(area.stroke()).toBe(guideOver(LIGHT));
  });

  it('control: reads nothing once it has unmounted', () => {
    const area = mount();
    area.unmount();
    runFrames();

    expect(sampled).toEqual([]);
  });

  it.fails('does not read a canvas that holds another photo', () => {
    h.documentId = 'photo-b';
    const area = mount();
    runFrames();

    expect(sampled).toEqual([]);
    expect(area.stroke()).toBe(NEUTRAL);
  });

  it.fails('drops the sample of the photo that was switched away from', () => {
    const area = mount();
    runFrames();

    // Same size and the same layers object, and the canvas has not been repainted yet.
    h.documentId = 'photo-b';
    area.repaint();
    runFrames();

    expect(area.stroke()).toBe(NEUTRAL);
  });

  it.fails('samples the next photo when its paint arrives with the same size and layers', () => {
    const area = mount();
    runFrames();

    h.documentId = 'photo-b';
    pixels = DARK;
    markPaintedDocument(h.canvas.current!, 'photo-b');
    area.repaint();
    runFrames();

    expect(area.stroke()).toBe(guideOver(DARK));
  });

  it.fails('never shows the last photo once the next one is painted after the sample frame', () => {
    const area = mount();
    runFrames();

    h.documentId = 'photo-b';
    area.repaint();
    runFrames();
    pixels = DARK;
    markPaintedDocument(h.canvas.current!, 'photo-b');
    area.repaint();
    runFrames();

    // Nothing here asks the sampler to run again, so neutral is as good as the new photo's colour.
    expect([NEUTRAL, guideOver(DARK)]).toContain(area.stroke());
  });
});
