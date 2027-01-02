import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { RedEyeToolArea } from '../RedEyeToolArea.tsx';

// PEWORK-564: the tool area's preflight reads Pupil Size and Darken Amount from their own fields (the other
// tests use 50/50, which a swap cannot show) and its preflight bytes match what the dispatched operation will do.
const storeState = vi.hoisted((): { layers: LayersRecord; activeLayerId: string | null } => ({
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted((): unknown[] => []);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      getCurrentState() {
        return this;
      },
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 9, height: 8 },
      documentFrame: null,
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool: (update: unknown) => updates.push(update) }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerUpValid: () => true,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  storeState.layers = {};
  storeState.activeLayerId = null;
  toolState.toolArgs = {};
  updates.length = 0;
});

/** What a canvas holds after a 9-wide source is drawn onto it at `(dx, dy)`, `0` or negative. */
function cropSource(pixels: Uint8ClampedArray, dx: number, dy: number, width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((row - dy) * 9 - dx) * 4;
    data.set(pixels.subarray(start, start + width * 4), row * width * 4);
  }
  return data;
}

const pressRedPixel = (toolArgs: Record<string, unknown>) => {
  const pixels = new Uint8ClampedArray(9 * 8 * 4);
  pixels.set([240, 24, 18, 255], (4 * 9 + 4) * 4);
  const readbacks: Uint8ClampedArray[] = [];
  class PixelCanvas {
    readonly width: number;
    readonly height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      let offset: [number, number] = [0, 0];
      return {
        drawImage: (_source: unknown, dx: number, dy: number) => void (offset = [dx, dy]),
        getImageData: () => {
          const data = cropSource(pixels, ...offset, this.width, this.height);
          readbacks.push(data);
          return { width: this.width, height: this.height, data } as ImageData;
        },
      };
    }
  }
  vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
  const layer: Layer = {
    id: 'eye',
    name: 'Eye',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 9, height: 8 } as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 9, height: 8 },
    presentationBounds: null,
    operations: [],
  };
  storeState.layers = { eye: layer };
  storeState.activeLayerId = 'eye';
  toolState.toolArgs = toolArgs;
  const { container } = render(<RedEyeToolArea className="area" />);
  fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0, clientX: 4, clientY: 4 });
  // The clicked pixel sits in the middle of the 5x5 search square.
  return [...readbacks[0]!.slice((2 * 5 + 2) * 4, (2 * 5 + 2) * 4 + 4)];
};

describe('RedEyeToolArea arguments (PEWORK-564)', () => {
  it('preflights and dispatches Darken Amount 100 / Pupil Size 0 as given, with algorithm 2', () => {
    const preflight = pressRedPixel({ toolName: 'red-eye', pupilSize: 0, darkenAmount: 100, point: null });

    expect(preflight).toEqual([0, 0, 0, 255]);
    expect(updates).toEqual([
      { toolArgs: { toolName: 'red-eye', pupilSize: 0, darkenAmount: 100, point: { x: 4, y: 4 }, algorithm: 2 } },
    ]);
  });

  it('preflights Darken Amount 0 as the neutralized red only, and still records algorithm 2', () => {
    const preflight = pressRedPixel({ toolName: 'red-eye', pupilSize: 100, darkenAmount: 0, point: null });

    expect(preflight).toEqual([24, 24, 18, 255]);
    expect(updates).toEqual([
      { toolArgs: { toolName: 'red-eye', pupilSize: 100, darkenAmount: 0, point: { x: 4, y: 4 }, algorithm: 2 } },
    ]);
  });
});
