/**
 * PEWORK-2330: the preview of retained pixels (a non-destructive crop, reopened) composes the whole layer stack onto its
 * own canvas from an effect. It asks nobody first, and closing the tool hands neither backing store back.
 *
 * The two `it.fails` cases state what should happen. Turn them into `it` with the fix. The renderer is the real one; only
 * the canvas contexts are stand-ins, so what is counted is backing-store writes and draws, not pixel colours.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { CropToolArea } from '../CropToolArea.tsx';
import { drawLayersToCanvas } from '../../../contexts/layer-renderer.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { SET_DOCUMENT_FRAME_ACTION } from '../../../util/constants.ts';
import { createPixelCanvasContext } from '../../../test/setup.ts';

const CURRENT_FRAME = { x: 80, y: 100, width: 800, height: 600 };
/** The current frame and the one before the crop, together. */
const PREVIEW_FRAME = { x: 0, y: 0, width: 880, height: 700 };

const useRectProps = vi.hoisted((): { current: UseRectProps | null } => ({ current: null }));
const toolArgs = vi.hoisted(() => ({
  current: { toolName: 'crop' as const, rect: null, preRatioRect: null, aspectRatio: null, angle: 0 },
}));
/** One object for the whole run: the component memoises on the identity of these. */
const store = vi.hoisted(() => ({
  totalSize: { width: 800, height: 600 },
  viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0 },
  documentFrame: { x: 80, y: 100, width: 800, height: 600 },
  layers: {} as Record<string, unknown>,
  history: [] as unknown[],
  historyIndex: 0,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const refs = { containerRef: { current: null }, toolOverlayRef: { current: null }, canvasRef: { current: null } };
  return { useStore: () => [{ ...refs, ...store }, vi.fn()] };
});
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolArgs.current, setToolArgs: vi.fn() }),
}));
vi.mock('../../../contexts/useLayer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useLayer.ts')>()),
  useLayers: () => ({ applyDocumentCrop: vi.fn(() => true) }),
}));
// A spy around the real renderer, so a call can be counted without replacing what it does.
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(actual.drawLayersToCanvas) };
});
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../hooks/useRect.ts', () => ({
  ROTATE_HANDLE_OFFSET: 36,
  computeOverlayColor: vi.fn(() => 'rgba(255, 255, 255, 0.8)'),
  drawCropOverlay: vi.fn(),
  useRect: (props: UseRectProps) => {
    useRectProps.current = props;
    return {
      pointerHandlers: {
        onPointerDown: vi.fn(),
        onPointerMove: vi.fn(),
        onPointerUp: vi.fn(),
        onPointerCancel: vi.fn(),
      },
      rectHandles: { redraw: vi.fn() },
      pointerState: {
        dimensionsRef: {
          current: {
            innerWidth: 800,
            innerHeight: 600,
            outerWidth: 1000,
            outerHeight: 800,
            offsetX: 100,
            offsetY: 100,
            scale: 1,
          },
        },
        isMouseDown: { current: false },
      },
    };
  },
}));

/** The accepted layer: a borrowed raster the preview reads and must never reset or close. */
const bitmap = { width: 880, height: 700, close: vi.fn() };
const layer = {
  id: 'retained',
  name: 'retained',
  isBedrock: false,
  tmpCanvas: null,
  bitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 880, height: 700 },
  operations: [],
  source: undefined,
} as unknown as Layer;

/** Every width written to a canvas, in order. */
let backingWrites: number[];
let contexts: Map<HTMLCanvasElement, CanvasRenderingContext2D>;
const widthProperty = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;

const fullSizeWrites = () => backingWrites.filter((width) => width >= CURRENT_FRAME.width);
const layerDraws = () =>
  [...contexts.values()].flatMap((context) =>
    vi.mocked(context.drawImage).mock.calls.filter((call) => (call[0] as unknown) === bitmap)
  );
const composedSource = (): HTMLCanvasElement => vi.mocked(drawLayersToCanvas).mock.calls[0][0];

function mountAndPaint() {
  const view = render(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
  act(() => useRectProps.current!.onRepaint?.({ x1: 0, y1: 0, x2: 800, y2: 600 }));
  const preview = () => view.container.querySelector<HTMLCanvasElement>('[data-testid="crop-retained-pixels-preview"]');
  return { ...view, preview };
}

beforeEach(() => {
  useRectProps.current = null;
  toolArgs.current = { toolName: 'crop', rect: null, preRatioRect: null, aspectRatio: null, angle: 0 };
  store.layers = { retained: layer };
  store.history = [
    {
      actionName: SET_DOCUMENT_FRAME_ACTION,
      args: { previousFrame: { x: 0, y: 0, width: 800, height: 600 }, nextFrame: CURRENT_FRAME },
    },
  ];
  store.historyIndex = 0;
  vi.mocked(drawLayersToCanvas).mockClear();
  bitmap.close.mockClear();
  contexts = new Map();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const context = contexts.get(this) ?? createPixelCanvasContext(this);
    contexts.set(this, context);
    return context as never;
  });
  backingWrites = [];
  Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
    ...widthProperty,
    set(this: HTMLCanvasElement, width: number) {
      backingWrites.push(width);
      widthProperty.set!.call(this, width);
    },
  });
});

afterEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'width', widthProperty);
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('Crop retained-pixel preview custody (PEWORK-2330)', () => {
  it('control: composes the retained pixels once, outside the current frame, from the borrowed layer', () => {
    const { preview } = mountAndPaint();

    expect(drawLayersToCanvas).toHaveBeenCalledTimes(1);
    expect(vi.mocked(drawLayersToCanvas).mock.results[0].value).toBe(true);
    expect(vi.mocked(drawLayersToCanvas).mock.calls[0][2]).toEqual(PREVIEW_FRAME);
    const source = composedSource();
    expect([source.width, source.height]).toEqual([880, 700]);
    expect(layerDraws()).toHaveLength(1);
    const shown = contexts.get(preview()!)!;
    expect(vi.mocked(shown.drawImage).mock.calls.map((call) => call[0])).toEqual([source]);
    // Only the part the main canvas already shows is cleared, so what is left is what lies outside the frame.
    expect(vi.mocked(shown.clearRect).mock.calls.at(-1)).toEqual([80, 100, 800, 600]);
    expect([bitmap.width, bitmap.height, bitmap.close.mock.calls.length]).toEqual([880, 700, 0]);
    expect([store.history.length, store.historyIndex]).toEqual([1, 0]);
  });

  it('control: rotating away drops the composed source to one pixel', () => {
    const view = mountAndPaint();
    const source = composedSource();

    toolArgs.current = { ...toolArgs.current, angle: 5 };
    view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);

    expect([source.width, source.height]).toEqual([1, 1]);
  });

  it.fails('allocates and draws nothing while other heavy work holds the page, then renders once', () => {
    const release = openPhysicalScope().holdHeavy('independent decode')!;
    mountAndPaint();

    // Fails today: a staging surface, the source and the visible preview are all sized and drawn while the page is held.
    expect(fullSizeWrites()).toEqual([]);
    expect(layerDraws()).toHaveLength(0);

    act(() => release());
    expect(layerDraws()).toHaveLength(1);
  });

  it.fails('hands back both backing stores when the Crop tool is closed', () => {
    const view = mountAndPaint();
    const source = composedSource();
    const preview = view.preview()!;

    view.unmount();

    // Fails today: both keep their full size until the garbage collector reaches them.
    expect([source.width * source.height <= 1, preview.width * preview.height <= 1]).toEqual([true, true]);
  });
});
