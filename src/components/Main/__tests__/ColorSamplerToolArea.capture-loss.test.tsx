import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addColorSampler,
  captureColorSamplers,
  clearColorSamplers,
  moveColorSampler,
  resetColorSamplersForTest,
} from '../../../tools/color-sampler-store.ts';
import { ColorSamplerToolArea } from '../ColorSamplerToolArea.tsx';

const size = { width: 100, height: 100 };
const frame = { x: 0, y: 0, ...size };
const store = {
  canvasRef: { current: document.createElement('canvas') },
  containerRef: { current: document.createElement('div') },
  totalSize: size,
  documentId: 'sampler-drag',
  documentRevision: 0,
  // The accepted state of this stand-in is always the rendered one.
  getCurrentState: (): unknown => store,
  isStoreMounted: () => true,
  documentFrame: frame,
  renderSelector: { source: 'legacy' },
};

vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [store, vi.fn()] }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'color-sampler', sampleSize: 1 } }),
}));

const samplers = () => captureColorSamplers().samplers;
const point = { x: 20, y: 20 };

function mount() {
  const viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, size.width, size.height);
  for (const [key, value] of Object.entries({
    clientWidth: size.width,
    clientHeight: size.height,
    offsetWidth: size.width,
    offsetHeight: size.height,
  })) {
    Object.defineProperty(viewport, key, { value });
  }
  document.body.appendChild(viewport);
  store.containerRef.current = viewport;
  const canvas = store.canvasRef.current;
  canvas.width = size.width;
  canvas.height = size.height;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    getImageData: () => ({
      data: new Uint8ClampedArray([10, 20, 30, 255]),
      width: 1,
      height: 1,
      colorSpace: 'srgb',
    }),
  } as unknown as CanvasRenderingContext2D);

  const label = vi.fn();
  const overlay = {
    canvas: document.createElement('canvas'),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    strokeText: vi.fn(),
    fillText: label,
  } as unknown as CanvasRenderingContext2D;
  const { container } = render(<ColorSamplerToolArea overlayCtxRef={{ current: overlay }} />, {
    container: viewport,
  });
  const area = container.firstElementChild as HTMLDivElement;
  Object.assign(area, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  return { area, label };
}

function send(
  area: HTMLElement,
  type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel' | 'lostPointerCapture',
  x: number,
  y: number,
  pointerId = 7
) {
  fireEvent[type](area, {
    pointerId,
    button: type === 'pointerMove' ? -1 : 0,
    buttons: type === 'pointerUp' ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

beforeEach(() => {
  resetColorSamplersForTest();
  addColorSampler(point, '#abcdef');
});

afterEach(() => {
  cleanup();
  store.containerRef.current.remove();
  vi.restoreAllMocks();
  resetColorSamplersForTest();
});

describe('Color Sampler drag settlement with real pointer tracking', () => {
  it.each(['pointerCancel', 'lostPointerCapture'] as const)(
    'keeps the accepted marker on %s and lets the next press place a new one',
    (end) => {
      const { area, label } = mount();
      const accepted = samplers();
      send(area, 'pointerDown', 20, 20);
      send(area, 'pointerMove', 60, 50);
      expect(samplers()).toBe(accepted);
      expect(label).toHaveBeenLastCalledWith('1', 70, 50);
      send(area, end, 60, 50, 99);
      expect(label).toHaveBeenLastCalledWith('1', 70, 50);
      send(area, 'pointerMove', 110, 50);
      send(area, end, 110, 50);
      expect(samplers()).toBe(accepted);
      expect(label).toHaveBeenLastCalledWith('1', 30, 20);
      send(area, 'pointerUp', 110, 50);
      expect(samplers()).toBe(accepted);

      send(area, 'pointerDown', 70, 70, 8);
      send(area, 'pointerUp', 70, 70, 8);
      expect(samplers()).toEqual([accepted[0], { id: 2, point: { x: 70, y: 70 }, color: '#0a141e' }]);
    }
  );

  // No release ever arrives after a real loss, so the handler itself has to free the pointer.
  it.each(['pointerCancel', 'lostPointerCapture'] as const)(
    'accepts the same pointer again after %s with no release',
    (end) => {
      const { area } = mount();
      send(area, 'pointerDown', 20, 20);
      send(area, 'pointerMove', 60, 50);
      send(area, end, 60, 50);

      send(area, 'pointerDown', 70, 70);
      send(area, 'pointerUp', 70, 70);

      expect(samplers()).toHaveLength(2);
    }
  );

  it('publishes the moved marker only on its owning release, then permits deletion', () => {
    const { area } = mount();
    const accepted = samplers();
    send(area, 'pointerDown', 20, 20);
    send(area, 'pointerMove', 60, 50);
    send(area, 'pointerUp', 60, 50, 99);
    expect(samplers()).toBe(accepted);
    send(area, 'pointerUp', 60, 50);
    expect(samplers()).toEqual([{ id: 1, point: { x: 60, y: 50 }, color: '#abcdef' }]);
    send(area, 'pointerDown', 60, 50);
    send(area, 'pointerMove', 110, 50);
    expect(samplers()).toHaveLength(1);
    send(area, 'pointerUp', 110, 50);
    expect(samplers()).toEqual([]);
  });

  it.each([false, true])('cannot delete a replacement marker after Clear (moved: %s)', (move) => {
    const { area } = mount();
    send(area, 'pointerDown', 20, 20);
    act(() => {
      clearColorSamplers();
      addColorSampler(point, '#112233');
    });
    const replacement = samplers();
    if (move) send(area, 'pointerMove', 70, 70);
    send(area, 'pointerUp', 110, 70);
    expect(samplers()).toBe(replacement);
  });

  it('still moves the original marker if a different marker overlaps its starting point', () => {
    act(() => {
      addColorSampler({ x: 50, y: 50 }, '#112233');
    });
    const { area, label } = mount();
    const original = samplers()[0];
    send(area, 'pointerDown', 20, 20);
    send(area, 'pointerMove', 60, 50);
    act(() => {
      moveColorSampler(2, point);
    });
    expect(samplers()[0]).toBe(original);
    send(area, 'pointerMove', 65, 55);
    expect(label).toHaveBeenCalledWith('1', 75, 55);
    send(area, 'pointerUp', 65, 55);
    expect(samplers()).toEqual([
      { id: 1, point: { x: 65, y: 55 }, color: '#abcdef' },
      { id: 2, point, color: '#112233' },
    ]);
  });

  it('does not retarget a prior sampler when a new empty press follows pointer cancellation', () => {
    const { area } = mount();
    send(area, 'pointerDown', 20, 20);
    send(area, 'pointerCancel', 20, 20);
    send(area, 'pointerDown', 70, 70, 8);
    send(area, 'pointerUp', 70, 70, 8);
    expect(samplers()).toEqual([
      { id: 1, point, color: '#abcdef' },
      { id: 2, point: { x: 70, y: 70 }, color: '#0a141e' },
    ]);
  });
});
