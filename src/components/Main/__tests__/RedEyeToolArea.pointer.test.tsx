import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { RedEyeToolArea } from '../RedEyeToolArea.tsx';

// PEWORK-564: the REAL usePointerPosition hook (RedEyeToolArea.test.tsx mocks it), so a press that is
// never released is visible as a refused next press.
const storeState = vi.hoisted((): { layers: LayersRecord; activeLayerId: string | null } => ({
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted((): unknown[] => []);

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const container = document.createElement('div');
  // One CSS pixel per document pixel, so a client point IS a layer point.
  container.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 9, bottom: 8, width: 9, height: 8, toJSON: () => ({}) }) as DOMRect;
  for (const [name, value] of [
    ['clientWidth', 9],
    ['clientHeight', 8],
    ['offsetWidth', 9],
    ['offsetHeight', 8],
  ] as const) {
    Object.defineProperty(container, name, { value, configurable: true });
  }
  const containerRef = { current: container };
  return {
    useStore: () => [
      {
        getCurrentState() {
          return this;
        },
        containerRef,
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
  };
});
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool: (update: unknown) => updates.push(update) }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

const RED = [240, 24, 18, 255];

/** What a canvas holds after a 9-wide source is drawn onto it at `(dx, dy)`, `0` or negative. */
function cropSource(pixels: Uint8ClampedArray, dx: number, dy: number, width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((row - dy) * 9 - dx) * 4;
    data.set(pixels.subarray(start, start + width * 4), row * width * 4);
  }
  return data;
}

beforeEach(() => {
  const pixels = new Uint8ClampedArray(9 * 8 * 4);
  for (let i = 0; i < 9 * 8; i += 1) pixels.set([30, 30, 30, 255], i * 4);
  pixels.set(RED, (4 * 9 + 4) * 4);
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
        getImageData: () => ({
          width: this.width,
          height: this.height,
          data: cropSource(pixels, ...offset, this.width, this.height),
        }),
      };
    }
  }
  vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
  Object.assign(HTMLElement.prototype, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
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
  toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  updates.length = 0;
});

const press = (el: HTMLElement, x: number, y: number, pointerId = 1) =>
  fireEvent.pointerDown(el, { button: 0, clientX: x, clientY: y, pointerId, pointerType: 'mouse' });

describe('red-eye pointer lifecycle with the real hook (PEWORK-564)', () => {
  it('corrects on the second click after a first click that found no red', () => {
    const el = render(<RedEyeToolArea className="area" />).container.firstElementChild as HTMLElement;
    press(el, 1, 1);
    fireEvent.pointerUp(el, { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(updates).toHaveLength(0);
    press(el, 4, 4);
    expect(updates).toHaveLength(1);
  });

  it('corrects again after a successful click is released', () => {
    const el = render(<RedEyeToolArea className="area" />).container.firstElementChild as HTMLElement;
    press(el, 4, 4);
    fireEvent.pointerUp(el, { button: 0, pointerId: 1, pointerType: 'mouse' });
    press(el, 4, 4);
    expect(updates).toHaveLength(2);
  });

  it('accepts a new press after the browser cancels the first pointer', () => {
    const el = render(<RedEyeToolArea className="area" />).container.firstElementChild as HTMLElement;
    press(el, 1, 1);
    fireEvent.pointerCancel(el, { pointerId: 1, pointerType: 'touch' });
    press(el, 4, 4);
    expect(updates).toHaveLength(1);
  });

  it('accepts a different pointer once the first one is released', () => {
    // A re-press of the SAME pointer id is recovered by the hook on its own, so only a different id proves the
    // release itself reached the hook.
    const el = render(<RedEyeToolArea className="area" />).container.firstElementChild as HTMLElement;
    press(el, 1, 1, 1);
    fireEvent.pointerUp(el, { button: 0, pointerId: 1, pointerType: 'touch' });
    press(el, 4, 4, 2);
    expect(updates).toHaveLength(1);
  });

  it('still refuses a second finger while the first is down', () => {
    const el = render(<RedEyeToolArea className="area" />).container.firstElementChild as HTMLElement;
    press(el, 1, 1, 1);
    press(el, 4, 4, 2);
    expect(updates).toHaveLength(0);
  });
});
