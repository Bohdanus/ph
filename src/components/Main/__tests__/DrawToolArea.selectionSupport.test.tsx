import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { Point, Selection } from '../../../contexts/general-types.ts';
import * as drawTools from '../../../tools/draw.ts';
import { encodeRasterSelectionMask } from '../../../util/selection-mask.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';

const SIZE = { width: 1024, height: 768 };
const TILE_COUNT = 12;

/** `support: false` turns culling off, which is the all-tiles preview the culled one is compared with. */
const state = vi.hoisted(() => ({
  support: true,
  selections: [] as unknown[],
  frame: null as { x: number; y: number; width: number; height: number } | null,
}));

vi.mock('../selection-tile-support.ts', async () => {
  const actual = await vi.importActual<typeof import('../selection-tile-support.ts')>('../selection-tile-support.ts');
  return {
    ...actual,
    paintSelectionSupport: (...args: Parameters<typeof actual.paintSelectionSupport>) =>
      state.support ? actual.paintSelectionSupport(...args) : null,
  };
});

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: null },
      totalSize: { width: 1024, height: 768 },
      documentFrame: state.frame,
      selections: state.selections,
      activeSelectionId: 's',
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ createLayerFromTool: vi.fn() }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'brush', alpha: 1, color: '#000000', penType: 'pen', lineWidth: 10, points: [] },
  }),
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerMoveValid: () => true,
    isPointerUpValid: () => true,
    releasePointer: () => {},
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: { current: true },
  }),
}));
// The worst stroke there can be: paint on every pixel, so only the selection clip can remove any.
vi.mock('../../../util/draw.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/draw.ts')>('../../../util/draw.ts');
  return { ...actual, drawLine: ({ ctx }: { ctx: unknown }) => (ctx as AlphaOverlay).paintAll() };
});

/** A tile canvas that keeps the alpha written to it. No path API, so polygons take the CPU rasterizer. */
class AlphaCanvas {
  data: Uint8ClampedArray | null = null;
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (image: { data: Uint8ClampedArray }) => {
        this.data = image.data;
      },
    };
  }
}

type Rect = [left: number, top: number, right: number, bottom: number];

/** The preview surface as one alpha plane, with the few operations the clip uses, over whole pixels. */
class AlphaOverlay {
  canvas = { ...SIZE };
  alpha = new Uint8Array(SIZE.width * SIZE.height);
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  private path: Rect = [0, 0, 0, 0];
  private clipRect: Rect = [0, 0, SIZE.width, SIZE.height];
  private stack: Rect[] = [];

  private each(rect: Rect, apply: (index: number, x: number, y: number) => void) {
    const [left, top] = [Math.max(rect[0], this.clipRect[0]), Math.max(rect[1], this.clipRect[1])];
    const [right, bottom] = [Math.min(rect[2], this.clipRect[2]), Math.min(rect[3], this.clipRect[3])];
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) apply(y * SIZE.width + x, x, y);
    }
  }
  paintAll() {
    this.alpha.fill(255);
  }
  save() {
    this.stack.push(this.clipRect);
  }
  restore() {
    this.clipRect = this.stack.pop()!;
    this.globalCompositeOperation = 'source-over';
  }
  beginPath() {}
  rect(x: number, y: number, width: number, height: number) {
    this.path = [x, y, x + width, y + height];
  }
  clip() {
    this.clipRect = this.path;
  }
  clearRect(x: number, y: number, width: number, height: number) {
    this.each([x, y, x + width, y + height], (index) => {
      this.alpha[index] = 0;
    });
  }
  drawImage(tile: AlphaCanvas, x: number, y: number) {
    expect(this.globalCompositeOperation).toBe('destination-in');
    this.each(this.clipRect, (index, px, py) => {
      const inside = px >= x && py >= y && px < x + tile.width && py < y + tile.height;
      const mask = inside ? tile.data![((py - y) * tile.width + (px - x)) * 4 + 3] : 0;
      this.alpha[index] = Math.round((this.alpha[index] * mask) / 255);
    });
  }
  setTransform() {}
  translate() {}
  setLineDash() {}
  getTransform() {
    return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  }
  getImageData(x: number, y: number, width: number, height: number) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        data[(row * width + column) * 4 + 3] = this.alpha[(y + row) * SIZE.width + x + column];
      }
    }
    return { data };
  }
}

const rectangle = (x: number, y: number, width: number, height: number): Point[] => [
  { x, y },
  { x: x + width, y },
  { x: x + width, y: y + height },
  { x, y: y + height },
];

function select(
  contours: Point[][],
  { pos = { x: 0, y: 0 }, featherRadius = 0, antiAlias = true, rasterMask = undefined as Selection['rasterMask'] } = {}
): Selection {
  return {
    id: 's',
    isActive: true,
    points: contours,
    pos: { ...pos, width: 1, height: 1 },
    metadata: { featherRadius, antiAlias },
    ...(rasterMask ? { rasterMask } : {}),
  };
}

const pattern = () => {
  const bits = Uint8Array.from({ length: 40 * 30 }, (_, index) => ((index * 7) % 11 < 5 ? 1 : 0));
  return encodeRasterSelectionMask(bits, 40, 30, { x: 0, y: 0, width: 40, height: 30 })!;
};

/** One long diagonal, previewed with and without culling. */
function preview(support: boolean) {
  state.support = support;
  resetDocumentGestures();
  const masks = vi.spyOn(drawTools, 'createSelectionMaskCanvas');
  const overlay = new AlphaOverlay();
  const view = render(<DrawToolArea overlayCtxRef={{ current: overlay as unknown as CanvasRenderingContext2D }} />);
  const area = view.container.firstElementChild!;
  // The press is a single point; the queued frame then paints the whole diagonal.
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  fireEvent.pointerDown(area, { pointerId: 1, clientX: 10.5, clientY: 10.25 });
  fireEvent.pointerMove(area, { pointerId: 1, clientX: 1010.75, clientY: 750.5 });
  frames[0](0);
  const result = { alpha: overlay.alpha.slice(), masks: masks.mock.calls.length };
  view.unmount();
  masks.mockRestore();
  return result;
}

describe('DrawToolArea selection support culling', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', AlphaCanvas);
    state.frame = null;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // `tiles` is how many of the twelve the selection's coverage can reach.
  const cases: [string, number, Selection, { x: number; y: number }?][] = [
    ['a small square inside one tile', 1, select([rectangle(576, 576, 128, 128)])],
    // Each of these two reaches its second column of tiles by only a few pixels.
    ['an edge a few pixels past a tile seam', 2, select([rectangle(200, 40, 60, 60)])],
    ['a feather that alone crosses a seam', 2, select([rectangle(200, 40, 54, 60)], { featherRadius: 6 })],
    [
      'feather 3 with antialiasing at a fractional position',
      1,
      select([rectangle(300.4, 300.6, 90, 70)], { featherRadius: 3 }),
    ],
    ['feather 250', 6, select([rectangle(512, 512, 128, 128)], { featherRadius: 250 })],
    [
      'a polygon with a hole',
      4,
      select([rectangle(100, 100, 400, 400), rectangle(270, 270, 200, 200)], { antiAlias: false }),
    ],
    ['a moved packed pattern', 4, select([], { pos: { x: 493.5, y: 240.25 }, rasterMask: pattern() })],
    ['a fractional, cropped document frame', 2, select([rectangle(100, 90, 180, 60)]), { x: -37.5, y: 20.25 }],
  ];

  it.each(cases)('matches the all-tiles preview exactly: %s', (_name, tiles, source, origin) => {
    state.selections = [source];
    state.frame = origin ? { ...origin, ...SIZE } : null;
    const full = preview(false);
    const culled = preview(true);

    expect(full.masks).toBe(TILE_COUNT);
    expect(culled.masks).toBe(tiles);
    // Something survives the clip and something is removed, or the comparison would prove nothing.
    expect(full.alpha.some((value) => value > 0)).toBe(true);
    expect(full.alpha.includes(0)).toBe(true);
    let differences = 0;
    for (let index = 0; index < full.alpha.length; index += 1) {
      if (full.alpha[index] !== culled.alpha[index]) differences += 1;
    }
    expect(differences).toBe(0);
  });

  it('builds every tile when the packed mask is malformed', () => {
    state.selections = [
      select([rectangle(576, 576, 128, 128)], { rasterMask: { width: 8, height: 8, data: 'not base64' } }),
    ];
    expect(preview(true).masks).toBe(TILE_COUNT);
  });
});
