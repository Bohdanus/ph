import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PEWORK-2038: a 7 x 5 image is shown at a contain fit of a hundred or more CSS px per document px. The Draw and
 * paint bars sized their thumbnail surface in document units, `40 * dpr / brushScale`, which is then under one
 * pixel; the constructor truncates it to 0 and `drawImage` of a 0-size surface throws `InvalidStateError` from an
 * effect, which unmounts the whole editor. The surface must be the thumbnail's own device size at every fit.
 */

const state = vi.hoisted(() => ({
  scale: 1,
  dpr: 1,
  args: {} as Record<string, unknown>,
  made: [] as Array<[number, number]>,
  drawn: [] as Array<[number, number]>,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      color: '#000000',
      backgroundColor: '#ffffff',
      containerRef: { current: null },
      totalSize: { width: 7, height: 5 },
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: state.args,
    getToolArgs: () => state.args,
    patchToolArgs: vi.fn(),
    setToolArgs: vi.fn(),
    isDocumentBacked: true,
  }),
}));

vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => state.dpr }));

vi.mock('../../../hooks/usePointerPosition.ts', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    usePointerPosition: ({ onResize }: { onResize?: (d: { scale: number }) => void }) => {
      useLayoutEffect(() => onResize?.({ scale: state.scale }), [onResize]);
      return { getLocalCoords: () => ({ x: 0, y: 0 }) };
    },
  };
});

const BARS = [
  {
    name: 'Brush',
    height: 48,
    args: { toolName: 'brush' },
    load: async () => (await import('../Paint/Paint.tsx')).createPaintToolbar('brush'),
  },
  {
    name: 'Pencil',
    height: 48,
    args: { toolName: 'pencil' },
    load: async () => (await import('../Paint/Paint.tsx')).createPaintToolbar('pencil'),
  },
  ...(['pen', 'pen-dashed', 'spray'] as const).map((penType) => ({
    name: `Draw (${penType})`,
    height: 40,
    args: { toolName: 'draw', penType, lineDash: penType === 'pen-dashed' ? [5, 30] : null },
    load: async () => (await import('../Draw/Draw.tsx')).default,
  })),
  {
    name: 'Shape',
    height: 48,
    args: { toolName: 'shape', figure: 'rectangle' },
    load: async () => (await import('../Figures/Shape.tsx')).default,
  },
];

beforeEach(() => {
  state.made = [];
  state.drawn = [];

  const SetupCanvas = OffscreenCanvas;
  // The setup file's double rounds a size up to at least 1; a browser truncates it, which is what makes the 0.
  class TruncatingCanvas extends SetupCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      this.width = Math.trunc(width);
      this.height = Math.trunc(height);
      state.made.push([this.width, this.height]);
    }
  }
  vi.stubGlobal('OffscreenCanvas', TruncatingCanvas);

  const setupGetContext = vi.mocked(HTMLCanvasElement.prototype.getContext).getMockImplementation()!;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    const context = setupGetContext.call(this, '2d') as CanvasRenderingContext2D;
    vi.mocked(context.drawImage).mockImplementation((source) => {
      const { width, height } = source as { width: number; height: number };
      if (width === 0 || height === 0) {
        throw new DOMException(
          'The image argument is a canvas element with a width or height of 0.',
          'InvalidStateError'
        );
      }
      state.drawn.push([width, height]);
    });
    return context;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// 140: a 7 x 5 image in a 700 px tall workspace. 49, 98 and 103 do not divide the thumbnail exactly, so a surface
// computed as `length / fit * fit` can land just under a whole pixel. 0.02 is a large photo.
const FITS = [0.02, 1, 41, 49, 98, 103, 140, 4000];

describe.each(BARS)('$name options bar on a tiny image (PEWORK-2038)', ({ args, load, height }) => {
  it.each(FITS.flatMap((fit) => [1, 2, 3].map((dpr) => [fit, dpr] as const)))(
    'draws a thumbnail of its own device size at a fit of %s and a display ratio of %s',
    async (fit, dpr) => {
      state.scale = fit;
      state.dpr = dpr;
      state.args = { color: '#000000', lineWidth: 10, alpha: 1, smoothing: 0, blendMode: 'source-over', ...args };
      const Bar = await load();

      render(<Bar />);

      expect(state.drawn.at(-1)).toEqual([96 * dpr, height * dpr]);
      expect(state.made.at(-1)).toEqual([96 * dpr, height * dpr]);
    }
  );
});
