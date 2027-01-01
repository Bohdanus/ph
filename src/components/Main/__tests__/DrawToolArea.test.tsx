import { act, fireEvent, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDocumentGestureOpen, readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';
import * as drawTools from '../../../tools/draw.ts';
import { drawLine } from '../../../util/draw.ts';
import { encodeRasterSelectionMask } from '../../../util/selection-mask.ts';
import type { Selection } from '../../../contexts/general-types.ts';

const createLayerFromToolMock = vi.hoisted(() => vi.fn());
const updateLayerByToolMock = vi.hoisted(() => vi.fn(async () => true));
const getLocalCoords = vi.hoisted(() => vi.fn((event: PointerEvent) => ({ x: event.clientX, y: event.clientY })));
const pointerState = vi.hoisted(() => ({
  isMouseDown: { current: false },
  activePointer: null as number | null | undefined,
  /** The `onPointerLost` option the tool area handed the hook on its latest render. */
  onPointerLost: undefined as ((outcome: 'ended' | 'cancelled') => void) | undefined,
}));
const storeState = vi.hoisted(
  (): {
    documentFrame: { x: number; y: number; width: number; height: number } | null;
    selections: Selection[];
    activeSelectionId: string | null;
    activeLayerId: string | null;
  } => ({
    documentFrame: null,
    selections: [],
    activeSelectionId: null,
    activeLayerId: null,
  })
);
const toolArgsState = vi.hoisted(() => ({
  current: {
    toolName: 'draw',
    alpha: 1,
    color: '#000000',
    penType: 'pen',
    lineWidth: 10,
    points: [],
  } as Record<string, unknown>,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 300, height: 200 },
      get documentFrame() {
        return storeState.documentFrame;
      },
      get selections() {
        return storeState.selections;
      },
      get activeSelectionId() {
        return storeState.activeSelectionId;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    createLayerFromTool: createLayerFromToolMock,
    updateLayerByTool: updateLayerByToolMock,
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: toolArgsState.current,
  }),
}));

/**
 * The pointer capture contract, faithfully: the first press claims the pointer and only that
 * pointer's move and release are valid. A mock that accepted every event would make "a foreign
 * pointer's release must not hand the document back" unobservable, which is one of the things the
 * gate below pins.
 *
 * The `button` check on the release mirrors `usePointerPosition.isPointerUpValid`, which now
 * refuses a non-primary release exactly as `isPointerDownValid` refuses a non-primary press. The
 * check used to be stricter than the real hook, which made a suite asserting a non-primary release
 * as ignored a guard for behaviour the product did not have; the hook was made symmetric instead.
 */
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: (options: { onPointerLost?: (outcome: 'ended' | 'cancelled') => void }) => {
    pointerState.onPointerLost = options.onPointerLost;
    return {
      isPointerDownValid: vi.fn((event: PointerEvent) => {
        if (event.button !== 0) return false;
        if (pointerState.activePointer !== null) return false;
        pointerState.isMouseDown.current = true;
        pointerState.activePointer = event.pointerId;
        return true;
      }),
      isPointerMoveValid: vi.fn((event: PointerEvent) => pointerState.activePointer === event.pointerId),
      isPointerUpValid: vi.fn((event: PointerEvent) => {
        if (event.button !== 0) return false;
        if (pointerState.activePointer !== event.pointerId) return false;
        pointerState.activePointer = null;
        pointerState.isMouseDown.current = false;
        return true;
      }),
      releasePointer: vi.fn(() => {
        pointerState.activePointer = null;
        pointerState.isMouseDown.current = false;
      }),
      getLocalCoords,
      isMouseDown: pointerState.isMouseDown,
    };
  },
}));

vi.mock('../../../util/draw.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/draw.ts')>('../../../util/draw.ts');
  return {
    ...actual,
    drawLine: vi.fn(),
  };
});

const makeMockContext = () => ({
  clearRect: vi.fn(),
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  bezierCurveTo: vi.fn(),
  quadraticCurveTo: vi.fn(),
  stroke: vi.fn(),
  arc: vi.fn(),
  fill: vi.fn(),
  createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  setLineDash: vi.fn(),
  fillRect: vi.fn(),
  strokeRect: vi.fn(),
  ellipse: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  closePath: vi.fn(),
  rect: vi.fn(),
  clip: vi.fn(),
  drawImage: vi.fn(),
  setTransform: vi.fn(),
  translate: vi.fn(),
  resetTransform: vi.fn(),
  getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
  getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
    const data = new Uint8ClampedArray(width * height * 4);
    data[3] = 255;
    return { data };
  }),
  // The overlay backing store, and deliberately NOT the store's `totalSize` (300x200) below. A
  // teardown that read a render-scope size would clear 300x200 and leave the right-hand and
  // bottom strips of the real backing store painted, so the two have to be distinguishable.
  canvas: Object.assign(document.createElement('canvas'), { width: 640, height: 480 }),
  strokeStyle: '#000000',
  fillStyle: '#000000',
  lineWidth: 1,
  lineCap: 'round',
  lineJoin: 'round',
  globalAlpha: 1,
  imageSmoothingEnabled: true,
  imageSmoothingQuality: 'low',
});

describe('DrawToolArea', () => {
  beforeEach(() => {
    createLayerFromToolMock.mockClear();
    vi.mocked(drawLine).mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.selections = [];
    storeState.activeSelectionId = null;
    toolArgsState.current = {
      toolName: 'draw',
      alpha: 1,
      color: '#000000',
      penType: 'pen',
      lineWidth: 10,
      points: [],
    };
  });

  it('normalizes a finished stroke to its bounding box instead of snapping it to the origin', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 120, clientY: 80 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 200, clientY: 110 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 200, clientY: 110 });

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(createLayerFromToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pos: { x: 30, y: 40, width: 180, height: 80 },
        args: expect.objectContaining({
          points: [
            { x: 10, y: 10 },
            { x: 90, y: 40 },
            { x: 170, y: 70 },
          ],
        }),
      })
    );
  });

  // PEWORK-1068: at the largest Size every delivered sample and the moved release point reach both the
  // final preview and the commit, in order; none is thinned or dropped because the brush is large.
  it('keeps every move and the release point of a Size 500 stroke in the preview and the commit', () => {
    toolArgsState.current = { ...toolArgsState.current, lineWidth: 500 };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    const samples = [
      { x: 40, y: 50 },
      { x: 60, y: 50 },
      { x: 80, y: 60 },
      { x: 100, y: 60 },
      { x: 120, y: 70 },
    ];
    const release = { x: 140, y: 70 };

    fireEvent.pointerDown(toolArea, { button: 0, clientX: samples[0].x, clientY: samples[0].y });
    for (const p of samples.slice(1)) fireEvent.pointerMove(toolArea, { button: 0, clientX: p.x, clientY: p.y });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: release.x, clientY: release.y });

    // The crop is padded by the full width: floor(40 - 500) and floor(50 - 500).
    const local = [...samples, release].map((p) => ({ x: p.x + 460, y: p.y + 450 }));
    expect(createLayerFromToolMock).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ points: local }) })
    );
    const finalPreview = vi.mocked(drawLine).mock.calls.at(-1)![0];
    expect(finalPreview.args.points).toEqual(local);
  });

  it('keeps a release that moved only in y at Size 500: the final preview and the commit end on it', () => {
    toolArgsState.current = { ...toolArgsState.current, lineWidth: 500 };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    const samples = [
      { x: 40, y: 50 },
      { x: 80, y: 60 },
      { x: 120, y: 70 },
    ];
    // Same x as the last move, different y: a release test that compared only x would drop this tail.
    const release = { x: 120, y: 95 };

    fireEvent.pointerDown(toolArea, { button: 0, clientX: samples[0].x, clientY: samples[0].y });
    for (const p of samples.slice(1)) fireEvent.pointerMove(toolArea, { button: 0, clientX: p.x, clientY: p.y });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: release.x, clientY: release.y });

    // The crop is padded by the full width: floor(40 - 500) and floor(50 - 500).
    const local = [...samples, release].map((p) => ({ x: p.x + 460, y: p.y + 450 }));
    expect(createLayerFromToolMock).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ points: local }) })
    );
    expect(vi.mocked(drawLine).mock.calls.at(-1)![0].args.points).toEqual(local);
  });

  it('paints the live preview with the stroke settings, not with whatever the shared overlay context held', () => {
    toolArgsState.current = { ...toolArgsState.current, lineWidth: 500, alpha: 0.5 };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const seen: Array<{ lineWidth: number; lineCap: string; lineJoin: string; globalAlpha: number }> = [];
    vi.mocked(drawLine).mockImplementation(({ ctx }) => {
      seen.push({
        lineWidth: ctx.lineWidth,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        globalAlpha: ctx.globalAlpha,
      });
    });
    try {
      const { container } = render(<DrawToolArea overlayCtxRef={{ current: overlayCtx }} />);
      const toolArea = container.firstElementChild as HTMLDivElement;
      fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
      fireEvent.pointerMove(toolArea, { button: 0, clientX: 80, clientY: 60 });
      fireEvent.pointerUp(toolArea, { button: 0, clientX: 120, clientY: 70 });
    } finally {
      // Back to the file's own `vi.fn()` default, so later tests see an inert `drawLine`.
      vi.mocked(drawLine).mockReset();
    }

    // The mock context starts at lineWidth 1 and alpha 1; only `setupDrawCtx` can have made these values.
    expect(seen.length).toBeGreaterThan(0);
    for (const state of seen) {
      expect(state).toEqual({ lineWidth: 500, lineCap: 'round', lineJoin: 'round', globalAlpha: 0.5 });
    }
  });

  // PEWORK-2270: exactly zero opacity draws nothing, so it must add no layer and hold nothing.
  it.each([
    ['brush', 'pen'],
    ['pencil', 'pen'],
    ['draw', 'pen'],
    ['draw', 'pen-dashed'],
    ['draw', 'spray'],
  ])('ignores a %s %s press at zero opacity', (toolName, penType) => {
    toolArgsState.current = { ...toolArgsState.current, toolName, penType, alpha: 0 };
    const frame = vi.spyOn(window, 'requestAnimationFrame');
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(pointerState.activePointer).toBeNull();
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 120, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 120, clientY: 80 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(drawLine).not.toHaveBeenCalled();
    expect(frame).not.toHaveBeenCalled();
    frame.mockRestore();
  });

  it.each([
    ['a block stamp, which ignores opacity', { alpha: 0, blockStamp: true }],
    ['a tiny opacity', { alpha: 0.001 }],
  ])('still commits %s', (_, overrides) => {
    toolArgsState.current = { ...toolArgsState.current, ...overrides };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 40, clientY: 50 });

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
  });

  it('adds no layer when the opacity reaches zero during a stroke, and lets go of the document', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const ref = { current: overlayCtx };
    const { container, rerender } = render(<DrawToolArea overlayCtxRef={ref} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    toolArgsState.current = { ...toolArgsState.current, alpha: 0 };
    rerender(<DrawToolArea overlayCtxRef={ref} />);
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 120, clientY: 80 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('does not create a layer when a paint stroke falls inside a sparse selection hole', () => {
    const pixels = new Uint8Array(100 * 100);
    pixels[0] = 1;
    pixels[pixels.length - 1] = 1;
    const rasterMask = encodeRasterSelectionMask(pixels, 100, 100, {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    })!;
    storeState.selections = [
      {
        id: 'sparse-selection',
        points: [],
        rasterMask,
        isActive: true,
        pos: { x: 0, y: 0, width: 100, height: 100 },
        metadata: { antiAlias: false, featherRadius: 0 },
      },
    ];
    storeState.activeSelectionId = 'sparse-selection';
    toolArgsState.current = {
      toolName: 'brush',
      alpha: 1,
      color: '#000000',
      penType: 'pen',
      lineWidth: 4,
      points: [],
    };

    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 50, clientY: 50 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
  });

  it('does not create a layer when a diagonal stroke misses a selection inside its bounds', () => {
    storeState.selections = [
      {
        id: 'off-path-selection',
        points: [
          [
            { x: 0, y: 0 },
            { x: 20, y: 0 },
            { x: 20, y: 20 },
            { x: 0, y: 20 },
          ],
        ],
        isActive: true,
        pos: { x: 70, y: 140, width: 20, height: 20 },
        metadata: { antiAlias: false, featherRadius: 0 },
      },
    ];
    storeState.activeSelectionId = 'off-path-selection';
    toolArgsState.current = {
      toolName: 'brush',
      alpha: 1,
      color: '#000000',
      penType: 'pen',
      lineWidth: 4,
      points: [],
    };

    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    vi.mocked(overlayCtx.getImageData).mockImplementation(
      (_x, _y, width, height) =>
        ({
          data: new Uint8ClampedArray(width * height * 4),
        }) as ImageData
    );
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 50, clientY: 30 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 250, clientY: 170 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 250, clientY: 170 });

    expect(overlayCtx.getImageData).toHaveBeenCalled();
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
  });

  describe('private selection preview tiles', () => {
    beforeEach(() => {
      vi.useRealTimers();
      resetDocumentGestures();
      const bounds = { x: 0, y: 0, width: 300, height: 200 };
      storeState.selections = [
        {
          id: 'preview-tiles',
          points: [
            [
              { x: 0, y: 0 },
              { x: 300, y: 0 },
              { x: 300, y: 200 },
              { x: 0, y: 200 },
            ],
          ],
          isActive: true,
          pos: bounds,
          metadata: { antiAlias: false, featherRadius: 0 },
        },
      ];
      storeState.activeSelectionId = 'preview-tiles';
      toolArgsState.current = { ...toolArgsState.current, toolName: 'brush' };
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const mount = () => {
      const overlay = makeMockContext() as unknown as CanvasRenderingContext2D;
      const view = render(<DrawToolArea overlayCtxRef={{ current: overlay }} />);
      const area = view.container.firstElementChild as HTMLDivElement;
      const event = { pointerId: 7, button: 0, clientX: 250, clientY: 40 };
      const tiles = () => [
        ...new Set(vi.mocked(overlay.drawImage).mock.calls.map(([tile]) => tile as OffscreenCanvas)),
      ];
      return {
        ...view,
        area,
        overlay,
        tiles,
        press: () => fireEvent.pointerDown(area, event),
        move: () => fireEvent.pointerMove(area, { ...event, clientX: 270 }),
        release: () => fireEvent.pointerUp(area, { ...event, clientX: 272 }),
      };
    };

    it('clips each backing pixel once when a tile edge falls between pixels', () => {
      const { overlay, press } = mount();
      vi.mocked(overlay.getTransform).mockReturnValue({ a: 1.1, b: 0, c: 0, d: 1.1, e: 0, f: 0 } as DOMMatrix);
      Object.assign(overlay.canvas, { width: 330, height: 220 });
      press();

      // The seam is at backing x 281.6: pixel 281 goes whole to the left tile, from its last mask column.
      const runs = vi.mocked(overlay.rect).mock.calls.map(([x, , width]) => [Math.round(x) + 0, Math.round(width)]);
      expect(runs).toEqual([
        [0, 281],
        [281, 1],
        [282, 48],
      ]);
      expect(vi.mocked(overlay.drawImage).mock.calls[1]).toEqual([expect.anything(), 255, 0, 1, 200, 281, 0, 1, 200]);
    });

    /** The backing pixel runs clipped along x, for a preview of one press at `x` under `ratio`. */
    const clippedColumns = (ratio: number, x: number, backingWidth: number) => {
      const { area, overlay } = mount();
      // The transform comes back in single precision, while the backing was sized with the double.
      const a = Math.fround(ratio);
      vi.mocked(overlay.getTransform).mockReturnValue({ a, b: 0, c: 0, d: a, e: 0, f: 0 } as DOMMatrix);
      overlay.canvas.width = backingWidth;
      fireEvent.pointerDown(area, { pointerId: 7, button: 0, clientX: x, clientY: 40 });
      return vi.mocked(overlay.rect).mock.calls.map(([left, , width]) => {
        const start = Math.round(left) + 0;
        return [start, start + Math.round(width)];
      });
    };
    const covers = (runs: number[][], column: number) => runs.some(([start, end]) => column >= start && column < end);

    it('clips the last backing column when the transform rounds the width down', () => {
      // 300 x 1.175 is 352.5, so the backing has 353 columns; in single precision it rounds to 352.
      expect(covers(clippedColumns(1.175, 290, Math.round(300 * 1.175)), 352)).toBe(true);
    });

    it('clips a pixel the neighboring tile owns when only the next tile holds the stroke', () => {
      toolArgsState.current = { ...toolArgsState.current, lineWidth: 1 };
      // At 0.67 the seam is at backing x 171.52, so pixel 171 is the left tile's while the stroke starts at 256.
      expect(covers(clippedColumns(0.67, 257.5, 201), 171)).toBe(true);
    });

    it.each(['pen', 'spray'])(
      'reuses live tiles across a %s stroke and retires them after its final paint',
      (penType) => {
        toolArgsState.current = { ...toolArgsState.current, penType };
        const { area, overlay, tiles, press, move, release } = mount();
        press();
        const [left, right] = tiles();
        expect([left?.width, right?.width]).toEqual([256, 44]);
        move();
        fireEvent.pointerCancel(area, { pointerId: 99 });
        expect([left.width, right.width]).toEqual([256, 44]);

        release();
        expect(tiles()).toEqual([left, right]);
        expect([left.width, left.height, right.width, right.height]).toEqual([0, 0, 0, 0]);
        expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
        expect(overlay.canvas).toMatchObject({ width: 640, height: 480 });

        press();
        expect(
          tiles()
            .slice(2)
            .map((tile) => tile.width)
        ).toEqual([256, 44]);
      }
    );

    it.each(['no overlap', 'invisible', 'refusal', 'lost release', 'owner cancel', 'unmount'] as const)(
      'retires the exact tiles at %s',
      (outcome) => {
        if (outcome === 'no overlap') {
          storeState.selections[0].pos = { x: 0, y: 0, width: 2, height: 2 };
          // A second speck in the far corner, so the selection's bounds reach both tiles of the
          // stroke while neither speck reaches the stroke itself.
          storeState.selections[0].points = [
            [
              { x: 0, y: 0 },
              { x: 2, y: 0 },
              { x: 2, y: 2 },
              { x: 0, y: 2 },
            ],
            [
              { x: 297, y: 197 },
              { x: 299, y: 197 },
              { x: 299, y: 199 },
              { x: 297, y: 199 },
            ],
          ];
        }
        const { area, overlay, tiles, press, move, release, unmount } = mount();
        if (outcome === 'invisible') {
          vi.mocked(overlay.getImageData).mockImplementation(
            (_x, _y, width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }) as ImageData
          );
        }
        if (outcome === 'refusal') createLayerFromToolMock.mockReturnValueOnce(null);
        press();
        move();
        const allocated = tiles();
        expect(allocated).toHaveLength(2);

        if (outcome === 'owner cancel') fireEvent.pointerCancel(area, { pointerId: 7 });
        else if (outcome === 'unmount') unmount();
        else if (outcome === 'lost release') act(() => pointerState.onPointerLost?.('ended'));
        else release();

        expect(allocated.map(({ width, height }) => [width, height])).toEqual([
          [0, 0],
          [0, 0],
        ]);
        expect(createLayerFromToolMock).toHaveBeenCalledTimes(
          outcome === 'refusal' || outcome === 'lost release' ? 1 : 0
        );
        expect(isDocumentGestureOpen()).toBe(false);
      }
    );

    it.each(['alias', 'different tile'] as const)('continues a release after a resize refuses: %s', (which) => {
      const badWidth = vi.fn(() => {
        throw new Error('resize refused');
      });
      const badHeight = vi.fn();
      const bad = Object.defineProperties(new OffscreenCanvas(256, 200), {
        width: { get: () => 256, set: badWidth },
        height: { get: () => 200, set: badHeight },
      });
      const other = new OffscreenCanvas(44, 200);
      const makeTile = vi
        .spyOn(drawTools, 'createSelectionMaskCanvas')
        .mockReturnValueOnce(bad)
        .mockReturnValueOnce(which === 'alias' ? bad : other);
      const { press, release } = mount();
      press();
      release();
      expect(makeTile).toHaveBeenCalledTimes(2);
      expect(badWidth).toHaveBeenCalledExactlyOnceWith(0);
      expect(badHeight).toHaveBeenCalledExactlyOnceWith(0);
      expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
      if (which === 'different tile') expect(other).toMatchObject({ width: 0, height: 0 });
    });

    it.each(['preview', 'commit'] as const)('cleans up a thrown %s and accepts another stroke', (stage) => {
      const { overlay, press, move, release, tiles } = mount();
      const fault = new Error(`${stage} refused`);
      const reported: unknown[] = [];
      const recordError = (event: ErrorEvent) => {
        reported.push(event.error);
        event.preventDefault();
      };
      window.addEventListener('error', recordError);
      try {
        press();
        move();
        const allocated = tiles();
        if (stage === 'preview') {
          vi.mocked(overlay.drawImage).mockImplementationOnce(() => {
            throw fault;
          });
        } else {
          createLayerFromToolMock.mockImplementationOnce(() => {
            expect(allocated.map((tile) => tile.width)).toEqual([0, 0]);
            throw fault;
          });
        }
        release();

        expect(reported).toEqual([fault]);
        expect(allocated.map((tile) => tile.width)).toEqual([0, 0]);
        expect(isDocumentGestureOpen()).toBe(false);

        press();
        expect(
          tiles()
            .slice(2)
            .map((tile) => tile.width)
        ).toEqual([256, 44]);
        release();
      } finally {
        window.removeEventListener('error', recordError);
      }
    });

    it.each(['accepted', 'refused', 'commit throws', 'preview throws'] as const)(
      'preserves the %s outcome even when the overlay also fails to clean up',
      (outcome) => {
        const { overlay, press, release, tiles } = mount();
        const primary = new Error('primary draw failure');
        const secondary = new Error('overlay cleanup failure');
        const report = vi.spyOn(console, 'error').mockImplementation(() => {});
        const reported: unknown[] = [];
        const recordError = (event: ErrorEvent) => {
          reported.push(event.error);
          event.preventDefault();
        };
        window.addEventListener('error', recordError);
        try {
          press();
          const allocated = tiles();
          if (outcome === 'preview throws') {
            vi.mocked(overlay.drawImage).mockImplementationOnce(() => {
              vi.mocked(overlay.restore).mockImplementationOnce(() => {
                throw secondary;
              });
              throw primary;
            });
          } else {
            createLayerFromToolMock.mockImplementationOnce(() => {
              vi.mocked(overlay.clearRect).mockImplementationOnce(() => {
                throw secondary;
              });
              if (outcome === 'commit throws') throw primary;
              return outcome === 'refused' ? null : undefined;
            });
          }

          release();

          expect(reported).toEqual(outcome.endsWith('throws') ? [primary] : []);
          expect(report).toHaveBeenCalledExactlyOnceWith('Unable to clean up the Draw preview', secondary);
          expect(allocated.map((tile) => tile.width)).toEqual([0, 0]);
          expect(readDocumentGesture()).toBeNull();
          expect(createLayerFromToolMock).toHaveBeenCalledTimes(outcome === 'preview throws' ? 0 : 1);
          press();
          release();
          expect(createLayerFromToolMock).toHaveBeenCalledTimes(outcome === 'preview throws' ? 1 : 2);
        } finally {
          window.removeEventListener('error', recordError);
        }
      }
    );

    it.each(['move coordinates', 'move scheduling', 'release coordinates'] as const)(
      'cleans up an accepted pointer when %s throws and accepts the next stroke',
      (phase) => {
        const { area, tiles, press, move, release } = mount();
        const fault = new Error('input processing failed');
        const errors: unknown[] = [];
        const record = (event: ErrorEvent) => {
          errors.push(event.error);
          event.preventDefault();
        };
        window.addEventListener('error', record);
        try {
          press();
          const abandoned = tiles();
          expect(abandoned).toHaveLength(2);
          const moves = getLocalCoords.mock.calls.length;
          fireEvent.pointerMove(area, { pointerId: 99, clientX: 265, clientY: 40 });
          fireEvent.pointerUp(area, { pointerId: 99, button: 0 });
          expect(getLocalCoords).toHaveBeenCalledTimes(moves);
          expect(readDocumentGesture()).toEqual({ kind: 'brush-stroke', pointerId: 7 });

          const throwFault = () => {
            throw fault;
          };
          if (phase === 'move scheduling') {
            vi.spyOn(window, 'requestAnimationFrame').mockImplementationOnce(throwFault);
          } else {
            getLocalCoords.mockImplementationOnce(throwFault);
          }
          if (phase === 'release coordinates') release();
          else move();

          expect(errors).toEqual([fault]);
          expect(readDocumentGesture()).toBeNull();
          expect(pointerState.activePointer).toBeNull();
          expect(abandoned.map(({ width, height }) => [width, height])).toEqual([
            [0, 0],
            [0, 0],
          ]);
          expect(createLayerFromToolMock).not.toHaveBeenCalled();
          press();
          release();
          expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
        } finally {
          window.removeEventListener('error', record);
        }
      }
    );

    it('releases the pointer and the tiles when a scheduled preview throws', () => {
      const queued: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        queued.push(callback);
        return queued.length;
      });
      const { overlay, press, move, release, tiles } = mount();
      press();
      move();
      const old = tiles();
      const fault = new Error('tile could not be drawn');
      vi.mocked(overlay.drawImage).mockImplementationOnce(() => {
        throw fault;
      });

      expect(() => act(() => queued[0](20))).toThrow(fault);
      expect(old.map((tile) => tile.width)).toEqual([0, 0]);
      expect(readDocumentGesture()).toBeNull();
      expect(createLayerFromToolMock).not.toHaveBeenCalled();

      press();
      release();
      expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    });

    it('rejects a cancelled queued frame even after a new stroke has queued work', () => {
      const queued: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        queued.push(callback);
        return queued.length;
      });
      const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
      const { area, tiles, press, move } = mount();
      press();
      move();
      const old = tiles();
      fireEvent.pointerCancel(area, { pointerId: 7 });
      expect(cancel).toHaveBeenCalledWith(1);

      press();
      move();
      const next = tiles().slice(2);
      vi.mocked(drawLine).mockClear();
      act(() => queued[0](20));
      expect(drawLine).not.toHaveBeenCalled();
      expect(old.map((tile) => tile.width)).toEqual([0, 0]);
      expect(next.map((tile) => tile.width)).toEqual([256, 44]);
      act(() => queued[1](30));
      expect(drawLine).toHaveBeenCalledTimes(1);
    });
  });

  it('draws the preview while the pointer is dragging', () => {
    vi.useFakeTimers();
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(drawLine).toHaveBeenCalled();
  });

  it('paints the single-point stroke on pointer down, before any frame has fired', () => {
    // The pointerdown repaint is deliberately synchronous: batch it and a click with no movement
    // leaves no visible mark at all, because nothing else would ever flush it.
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });

    expect(drawLine).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ points: [{ x: 10, y: 10 }] }) })
    );
    expect(overlayCtx.translate).toHaveBeenLastCalledWith(0, 10);
  });

  it('keeps a fractional-frame preview on the same crop-local path and canvas origin as commit', () => {
    const documentFrame = { x: 5.25, y: -3.5, width: 300, height: 200 };
    storeState.documentFrame = documentFrame;
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    const inputPoints = [
      { x: 40, y: 50 },
      { x: 70, y: 72 },
      { x: 85, y: 95 },
    ];

    fireEvent.pointerDown(toolArea, { button: 0, clientX: inputPoints[0]!.x, clientY: inputPoints[0]!.y });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: inputPoints[1]!.x, clientY: inputPoints[1]!.y });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: inputPoints[2]!.x, clientY: inputPoints[2]!.y });

    const committed = createLayerFromToolMock.mock.calls[0]?.[0];
    const finalPreview = vi.mocked(drawLine).mock.calls.at(-1)?.[0];
    expect(committed, 'pointer-up commits the fractional-frame stroke').toBeDefined();
    expect(finalPreview, 'the committed stroke has a final live preview').toBeDefined();
    if (!committed || !finalPreview) throw new Error('Draw did not produce both a preview and a commit');
    const previewPoints = finalPreview.args.points;
    if (!previewPoints) throw new Error('Draw preview did not contain stroke points');

    // Both renderers must use the exact same crop-local path. The preview places that path at
    // the frame-local raster origin; commit places it at the document raster origin. Rebuilding
    // each output coordinate must land on the same canvas point, including fractional frame
    // origins, or fractional transforms can shift antialiased edge pixels.
    expect(previewPoints).toEqual(committed.args.points);
    const previewOrigin = {
      x: committed.pos.x - documentFrame.x,
      y: committed.pos.y - documentFrame.y,
    };
    expect(overlayCtx.translate).toHaveBeenLastCalledWith(previewOrigin.x, previewOrigin.y);
    const previewCanvasPoints = previewPoints.map((point: { x: number; y: number }) => ({
      x: point.x + previewOrigin.x,
      y: point.y + previewOrigin.y,
    }));
    const committedCanvasPoints = committed.args.points.map((point: { x: number; y: number }) => ({
      x: point.x + committed.pos.x - documentFrame.x,
      y: point.y + committed.pos.y - documentFrame.y,
    }));
    expect(previewCanvasPoints).toEqual(inputPoints);
    expect(committedCanvasPoints).toEqual(inputPoints);
  });

  it('keeps a stationary Spray stroke building and records its elapsed samples', () => {
    vi.useFakeTimers();
    toolArgsState.current = {
      toolName: 'draw',
      alpha: 0.5,
      color: '#000000',
      penType: 'spray',
      lineWidth: 10,
      flow: 50,
      points: [],
    };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    act(() => {
      vi.advanceTimersByTime(40);
    });

    const previewArgs = vi.mocked(drawLine).mock.lastCall?.[0].args;
    expect(previewArgs?.points).toEqual([
      { x: 10, y: 10 },
      { x: 10, y: 10 },
    ]);
    expect(previewArgs?.pointTimes?.[1]).toBeGreaterThan(0);

    fireEvent.pointerUp(toolArea, { button: 0, clientX: 10, clientY: 20 });

    const committedArgs = createLayerFromToolMock.mock.calls[0][0].args;
    expect(committedArgs.points).toHaveLength(2);
    expect(committedArgs.points[1]).toEqual(committedArgs.points[0]);
    expect(committedArgs.pointTimes).toEqual([0, expect.any(Number)]);
    expect(committedArgs.pointTimes[1]).toBeGreaterThan(0);
  });

  it('coalesces a burst of pointer moves into exactly one overlay repaint', () => {
    // `drawLine` re-strokes the WHOLE accumulated path, so a repaint per pointer event costs more
    // the longer the stroke gets, and a pointer that carries several moves per display frame was
    // repainting several times for one visible frame.
    vi.useFakeTimers();
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    expect(vi.mocked(drawLine)).toHaveBeenCalledTimes(1);

    act(() => {
      for (let step = 1; step <= 8; step += 1) {
        fireEvent.pointerMove(toolArea, { button: 0, clientX: 10 + step * 10, clientY: 20 + step * 5 });
      }
    });

    // Still one: the repaint is a frame, not an event.
    expect(vi.mocked(drawLine)).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(vi.mocked(drawLine)).toHaveBeenCalledTimes(2);
    // And the single repaint carried every accumulated point, not just the last one.
    expect(vi.mocked(drawLine).mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        args: expect.objectContaining({
          points: [
            { x: 10, y: 10 },
            { x: 20, y: 15 },
            { x: 30, y: 20 },
            { x: 40, y: 25 },
            { x: 50, y: 30 },
            { x: 60, y: 35 },
            { x: 70, y: 40 },
            { x: 80, y: 45 },
            { x: 90, y: 50 },
          ],
        }),
      })
    );
  });

  it('flushes the pending preview on pointer up instead of dropping it', () => {
    // The frame that would have painted the final point is the one pointer up cancels, so it has
    // to be painted synchronously before the commit. Cancelling without flushing loses the tail of
    // every stroke.
    vi.useFakeTimers();
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 60, clientY: 40 });
    vi.mocked(drawLine).mockClear();

    fireEvent.pointerUp(toolArea, { button: 0, clientX: 60, clientY: 40 });

    expect(drawLine).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          points: [
            { x: 10, y: 10 },
            { x: 60, y: 30 },
          ],
        }),
      })
    );
  });

  it('previews a second stroke after the first one was committed', () => {
    // The frame slot has to be released on pointer up. A ref that is cancelled but never nulled
    // stays non-null for the component's lifetime, and every later move then short-circuits: the
    // second stroke shows nothing until it is released.
    vi.useFakeTimers();
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 60, clientY: 40 });

    vi.mocked(drawLine).mockClear();
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 140, clientY: 130 });
    vi.mocked(drawLine).mockClear();
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(drawLine).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          points: [
            { x: 10, y: 10 },
            { x: 50, y: 40 },
          ],
        }),
      })
    );
  });

  describe('a frame pending across an unmount', () => {
    // The overlay is ONE 2D context for the whole session, handed to whichever tool is active, and
    // it stays mounted while only its `display` is toggled. So a repaint that survives this
    // component's unmount does not draw into a dead canvas — it draws into the one the NEXT tool is
    // about to paint into, with a stroke this component has not finished.
    it('cancels the pending frame on unmount, so no stroke is painted afterwards', () => {
      vi.useFakeTimers();
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      const { container, unmount } = render(
        <DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />
      );
      const toolArea = container.firstElementChild as HTMLDivElement;

      fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { button: 0, clientX: 60, clientY: 40 });
      vi.mocked(drawLine).mockClear();
      // The restore has to run whatever the assertions do: a red assertion above the `finally`
      // would otherwise skip `mockRestore()` entirely, and that is the shape that matters — it is
      // exactly what a future edit to these assertions would do. This is the right shape on its
      // own terms, not because this file leaks without it.
      //
      // An earlier version of this comment claimed the opposite: that this file has no `afterEach`,
      // so the leak would persist for every following test. That was wrong, and it was worth
      // checking rather than restating. The global `afterEach` in `src/test/setup.ts:6` calls
      // `vi.useRealTimers()`, which re-installs a real `cancelAnimationFrame` and drops the spy.
      // Measured with a probe pair of tests here — install the spy, do not restore it, then observe
      // from the next test — `vi.isMockFunction(globalThis.cancelAnimationFrame)` is `false` and
      // the function is not the pre-spy reference either. So the leak IS currently masked here,
      // which is exactly why a comment asserting it was worth correcting: a false rationale is
      // worse than no rationale, because the next reader trusts it and stops checking.
      //
      // Same shape as `FreehandLasso.test.tsx:226-239`.
      const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');

      try {
        unmount();
        act(() => {
          vi.advanceTimersByTime(20);
        });

        expect(cancelSpy).toHaveBeenCalled();
        expect(drawLine).not.toHaveBeenCalled();
      } finally {
        cancelSpy.mockRestore();
      }
    });

    it('leaves the frame slot released, so a later mount previews on the shared overlay again', () => {
      // The same shape as the "frozen for the component's lifetime" bug this file already pins for
      // pointer up: a slot that is left non-null makes every later move short-circuit. Here the
      // consequence is visible on the OTHER side of the unmount, because the queue is shared.
      vi.useFakeTimers();
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      const overlayCtxRef = { current: overlayCtx };
      const first = render(<DrawToolArea className="test-draw-area" overlayCtxRef={overlayCtxRef} />);
      const firstArea = first.container.firstElementChild as HTMLDivElement;

      fireEvent.pointerDown(firstArea, { button: 0, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(firstArea, { button: 0, clientX: 60, clientY: 40 });
      first.unmount();
      // The pointer double is module-level and only a release the validator accepts clears it,
      // which an unmount is not: switching tools mid-drag aborts the gesture, and the next press has
      // to be a first press or the second area's stroke is never started.
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;

      // A fresh area over the same context: what switching tools mid-drag actually is.
      const second = render(<DrawToolArea className="test-draw-area" overlayCtxRef={overlayCtxRef} />);
      const secondArea = second.container.firstElementChild as HTMLDivElement;
      fireEvent.pointerDown(secondArea, { button: 0, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(secondArea, { button: 0, clientX: 140, clientY: 130 });
      vi.mocked(drawLine).mockClear();
      act(() => {
        vi.advanceTimersByTime(20);
      });

      // One paint, and it is the new stroke's. A repaint carried over from the unmounted area
      // lands on the same context and reads here as a second, wrong repaint.
      expect(vi.mocked(drawLine)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(drawLine).mock.lastCall?.[0]).toEqual(
        expect.objectContaining({
          args: expect.objectContaining({
            points: [
              { x: 10, y: 10 },
              { x: 50, y: 40 },
            ],
          }),
        })
      );
      second.unmount();
    });
  });

  it('brackets the stroke so setupDrawCtx cannot leave its alpha on the shared overlay', () => {
    // The overlay is ONE 2D context for the whole session and every tool area is handed the same
    // object, so a writer that leaves `globalAlpha` behind dictates the alpha of the next tool. The
    // bracket is the fix; a `ctx.globalAlpha = 1` at the top of the writer is not, and would also
    // flatten the committed layer.
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });

    const saves = vi.mocked(overlayCtx.save).mock.invocationCallOrder;
    const restores = vi.mocked(overlayCtx.restore).mock.invocationCallOrder;
    expect(saves).toHaveLength(2);
    expect(restores).toHaveLength(2);
    expect(saves[0]).toBeLessThan(restores[0]);
    expect(restores[0]).toBeLessThan(saves[1]);
    expect(saves[1]).toBeLessThan(vi.mocked(drawLine).mock.invocationCallOrder[0]);
    expect(vi.mocked(drawLine).mock.invocationCallOrder[0]).toBeLessThan(restores[1]);
  });

  it('does not grow the save stack across a long stroke', () => {
    // Bracketing per paint is what makes the bracket leak-proof: a thousand frames leave the
    // context exactly where the session started, and no pending save level can outlive the
    // gesture whatever the pointer does.
    vi.useFakeTimers();
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    for (let step = 1; step <= 20; step += 1) {
      act(() => {
        fireEvent.pointerMove(toolArea, { button: 0, clientX: 10 + step, clientY: 20 + step });
        vi.advanceTimersByTime(20);
      });
    }

    // Each of 21 paints has one helper scope for its backing-store clear and one for the stroke.
    expect(vi.mocked(overlayCtx.save)).toHaveBeenCalledTimes(42);
    expect(vi.mocked(overlayCtx.restore)).toHaveBeenCalledTimes(42);
  });

  it('ignores a stroke that starts with a non-primary mouse button', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 2, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 2, clientX: 30, clientY: 50 });

    expect(drawLine).not.toHaveBeenCalled();
  });

  it('ignores pointer movement before the button goes down', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });

    expect(drawLine).not.toHaveBeenCalled();
  });

  it('shifts the committed bounding box by the document frame origin', () => {
    storeState.documentFrame = { x: 12, y: 8, width: 300, height: 200 };
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 200, clientY: 110 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 200, clientY: 110 });

    expect(createLayerFromToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pos: { x: 42, y: 48, width: 180, height: 80 },
        args: expect.objectContaining({
          points: [
            { x: 10, y: 10 },
            { x: 170, y: 70 },
          ],
        }),
      })
    );
  });

  it('clears the overlay once the stroke has been committed', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
    vi.mocked(overlayCtx.clearRect).mockClear();

    fireEvent.pointerUp(toolArea, { button: 0, clientX: 30, clientY: 50 });

    expect(vi.mocked(overlayCtx.clearRect)).toHaveBeenCalledWith(0, 0, 640, 480);
  });

  it('starts a fresh preview after a stroke was committed', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 30, clientY: 50 });

    vi.mocked(drawLine).mockClear();
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 100, clientY: 100 });

    expect(drawLine).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ points: [{ x: 10, y: 10 }] }) })
    );
  });

  it('renders a div carrying the supplied className and the draw cursor', () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const { container } = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);

    expect(container.firstElementChild).toHaveClass('test-draw-area', 'cursor-draw');
  });

  describe('document gesture gate', () => {
    beforeEach(() => {
      // The slot is module-level, so a leaked claim would refuse every later claim in this file
      // and read as a dozen unrelated failures.
      resetDocumentGestures();
    });

    const renderArea = () => {
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      const view = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
      return { view, overlayCtx, toolArea: view.container.firstElementChild as HTMLDivElement };
    };

    it('claims the document for a brush stroke and releases it on the release', () => {
      // A stroke commits from `createLayerFromTool` on release, so a document-mutating shortcut
      // pressed mid-stroke mutates the document behind the gesture's back: an undo replaces
      // `selections` from the SAME history array, so the pending commit then truncates the redo
      // tail with no other symptom.
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });

      expect(isDocumentGestureOpen()).toBe(true);
      expect(readDocumentGesture()).toEqual({ kind: 'brush-stroke', pointerId: 7 });

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 60, clientY: 40 });

      // Released before the commit, so the keyboard is open again for the very next keystroke and
      // this gesture's own entry is the one an undo would target.
      expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim before the commit path, so a release that commits nothing still frees the keyboard', () => {
      // The release is the first statement inside the `isPointerUpValid` branch, which is what
      // covers the early returns in the commit path.
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      expect(isDocumentGestureOpen()).toBe(true);

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('does not let a foreign pointer release the claim it never took', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      expect(isDocumentGestureOpen()).toBe(true);

      // A second surface's release arriving here, or a second pointer on the same one. The claim is
      // released inside the `isPointerUpValid` branch, so a release the validator refuses cannot hand
      // the document back on the first pointer's behalf.
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 99, clientX: 60, clientY: 40 });

      expect(createLayerFromToolMock).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(true);
    });

    it('ignores a foreign pointer cancel while preserving the owner stroke', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { button: 0, pointerId: 7, clientX: 40, clientY: 50 });
      fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 99 });

      expect(readDocumentGesture()).toEqual({ kind: 'brush-stroke', pointerId: 7 });
      expect(createLayerFromToolMock).not.toHaveBeenCalled();

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 60, clientY: 40 });

      expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim and clears the preview on an owning pointer cancel', () => {
      const { overlayCtx, toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { button: 0, pointerId: 7, clientX: 40, clientY: 50 });
      vi.mocked(overlayCtx.clearRect).mockClear();

      fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 7 });

      expect(isDocumentGestureOpen()).toBe(false);
      expect(createLayerFromToolMock).not.toHaveBeenCalled();
      expect(overlayCtx.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);
    });

    it('releases the claim on unmount, so a gesture that dies mid-stroke cannot leave the keyboard dead', () => {
      const { view, toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      expect(isDocumentGestureOpen()).toBe(true);

      view.unmount();

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('does nothing when the hook reports a lost pointer and no stroke of its own is open', () => {
      const { overlayCtx } = renderArea();
      vi.mocked(overlayCtx.clearRect).mockClear();

      pointerState.onPointerLost?.('ended');
      pointerState.onPointerLost?.('cancelled');

      expect(createLayerFromToolMock).not.toHaveBeenCalled();
      expect(overlayCtx.clearRect).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('claims nothing for a press the pointer validator refuses', () => {
      // `isPointerDownValid` has already refused a non-primary button and a second pointer, and the
      // claim is taken after it, so a refused press starts no gesture to wait on.
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 2, pointerId: 7, clientX: 10, clientY: 20 });

      expect(isDocumentGestureOpen()).toBe(false);
    });
  });

  /**
   * The overlay canvas is shared, long-lived and only ever `display`-toggled
   * (`Main.tsx:239-284`), and toggling `display` never touches a backing store. The pointer-up clear
   * in `handlePointerUp` covers a committed stroke, so what it cannot cover is the ordinary way a
   * stroke ends: the user switching tools with the button still down. Nothing else in the gesture
   * clears the overlay, so the last previewed stroke stayed painted over the next tool's document.
   */
  describe('overlay teardown', () => {
    it('clears the whole backing store on unmount, so an abandoned stroke cannot survive a tool switch', () => {
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      const { container, unmount } = render(
        <DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />
      );
      const toolArea = container.firstElementChild as HTMLDivElement;

      // The gesture is abandoned mid-drag: the pointer-up clear never runs for it.
      fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
      expect(drawLine).toHaveBeenCalled();

      vi.mocked(overlayCtx.clearRect).mockClear();
      unmount();

      // 640x480 is the mock CANVAS, and the store's `totalSize` is 300x200: this asserts the
      // backing store was read at call time rather than a render-scope size captured earlier, which
      // would have frozen the first render's value and under-cleared after a document resize.
      expect(overlayCtx.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 640, 480);
    });

    it('drops a queued preview frame so it cannot repaint over the teardown clear', () => {
      vi.useFakeTimers();
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      const { container, unmount } = render(
        <DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />
      );
      const toolArea = container.firstElementChild as HTMLDivElement;

      fireEvent.pointerDown(toolArea, { button: 0, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
      // A frame is queued and NOT fired, so the preview is still pending.
      vi.mocked(drawLine).mockClear();
      vi.mocked(overlayCtx.clearRect).mockClear();
      const teardownOrder: string[] = [];
      const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
      const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((handle) => {
        teardownOrder.push('cancel-frame');
        return originalCancelAnimationFrame(handle);
      });
      vi.mocked(overlayCtx.clearRect).mockImplementation(() => {
        teardownOrder.push('clear-overlay');
      });

      try {
        unmount();
        act(() => {
          vi.advanceTimersByTime(32);
        });

        // Cancel FIRST, then clear: a frame that survived would have repainted after the clear.
        expect(drawLine).not.toHaveBeenCalled();
        expect(overlayCtx.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 640, 480);
        expect(teardownOrder).toEqual(['cancel-frame', 'clear-overlay']);
      } finally {
        cancelSpy.mockRestore();
      }
    });

    it('clears nothing on mount, so the clear is unambiguously a teardown', () => {
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);

      expect(overlayCtx.clearRect).not.toHaveBeenCalled();
    });

    it("does not wipe the incoming area's mount paint, because destroys run before creates", () => {
      // The safety argument for clearing a SHARED canvas on unmount is an ordering claim, so it is
      // pinned rather than asserted in prose: exactly one tool area is mounted at a time
      // (`Main.tsx:220-288` picks a single `EventHandler`), and React runs every passive destroy
      // before every passive create. A tool area that paints in a mount effect —
      // `MagicWandToolArea`, `EllipticalSelectionToolArea`, `QuickSelectionToolArea` — therefore
      // paints AFTER this area's teardown clear, not before it. Flip the order in React and this
      // test fails, which is the signal that the clear is no longer safe.
      const order: string[] = [];
      const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
      vi.mocked(overlayCtx.clearRect).mockImplementation(() => {
        order.push('teardown-clear');
      });
      vi.mocked(overlayCtx.fillRect).mockImplementation(() => {
        order.push('incoming-mount-paint');
      });

      function IncomingArea() {
        const ctx = overlayCtx;
        useEffect(() => {
          ctx.fillRect(0, 0, 640, 480);
        }, [ctx]);
        return <div data-testid="incoming-area" />;
      }

      function Host({ phase }: { phase: 'outgoing' | 'incoming' }) {
        return phase === 'outgoing' ? (
          <DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />
        ) : (
          <IncomingArea />
        );
      }

      const { rerender } = render(<Host phase="outgoing" />);
      rerender(<Host phase="incoming" />);

      expect(overlayCtx.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 640, 480);
      expect(order).toEqual(['teardown-clear', 'incoming-mount-paint']);
    });
  });
});

/**
 * PEWORK-1770 / PEWORK-1920: successive strokes should paint into the selected raster layer. Today each stroke makes its
 * own layer. The `it.fails` cases say what the routing must become; each shares its setup with a case that passes today,
 * so it fails on the routing and not on the harness. Turn them into ordinary tests with the implementation.
 */
describe('a stroke with a raster layer selected', () => {
  beforeEach(() => {
    createLayerFromToolMock.mockClear();
    updateLayerByToolMock.mockClear();
    vi.mocked(drawLine).mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.activeLayerId = 'raster-a';
    toolArgsState.current = { toolName: 'draw', alpha: 1, color: '#ff0000', penType: 'pen', lineWidth: 10, points: [] };
  });
  afterEach(() => {
    storeState.activeLayerId = null;
    vi.useRealTimers();
  });

  const mount = () => {
    const overlayCtx = makeMockContext() as unknown as CanvasRenderingContext2D;
    const ref = { current: overlayCtx };
    const view = render(<DrawToolArea overlayCtxRef={ref} />);
    return {
      area: () => view.container.firstElementChild as HTMLDivElement,
      rerender: () => view.rerender(<DrawToolArea className="again" overlayCtxRef={ref} />),
    };
  };
  const stroke = (area: HTMLDivElement, at: number) => {
    fireEvent.pointerDown(area, { button: 0, clientX: 10 + at, clientY: 20 });
    fireEvent.pointerMove(area, { button: 0, clientX: 60 + at, clientY: 40 });
    fireEvent.pointerUp(area, { button: 0, clientX: 60 + at, clientY: 40 });
  };
  const painted = () => updateLayerByToolMock.mock.calls.map((call) => (call as unknown as [{ id: string }])[0].id);

  it('makes one new layer and edits none when nothing is selected', () => {
    storeState.activeLayerId = null;
    stroke(mount().area(), 0);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('previews the four points of the stroke across a rerender', () => {
    vi.useFakeTimers();
    const view = mount();
    fireEvent.pointerDown(view.area(), { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(view.area(), { button: 0, clientX: 40, clientY: 30 });
    view.rerender();
    fireEvent.pointerMove(view.area(), { button: 0, clientX: 70, clientY: 60 });
    fireEvent.pointerMove(view.area(), { button: 0, clientX: 90, clientY: 80 });
    act(() => {
      vi.advanceTimersByTime(20);
    });

    // The preview draws in the stroke's own box, which starts a Size (10) before its first point.
    expect(vi.mocked(drawLine).mock.calls.at(-1)![0].args.points).toEqual([
      { x: 10, y: 10 },
      { x: 40, y: 20 },
      { x: 70, y: 50 },
      { x: 90, y: 70 },
    ]);
  });

  it('today gives each of ten strokes its own layer', () => {
    const view = mount();
    for (let index = 0; index < 10; index++) stroke(view.area(), index);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(10);
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it.fails('paints ten strokes into the selected layer and makes none', () => {
    const view = mount();
    for (let index = 0; index < 10; index++) stroke(view.area(), index);

    expect(painted()).toEqual(Array(10).fill('raster-a'));
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
  });

  it.fails('keeps painting into the same layer after a rerender', () => {
    const view = mount();
    stroke(view.area(), 0);
    view.rerender();
    stroke(view.area(), 1);

    expect(painted()).toEqual(['raster-a', 'raster-a']);
  });

  it.fails('paints into the newly selected layer after a switch', () => {
    const view = mount();
    stroke(view.area(), 0);
    storeState.activeLayerId = 'raster-b';
    view.rerender();
    stroke(view.area(), 1);

    expect(painted()).toEqual(['raster-a', 'raster-b']);
  });
});
