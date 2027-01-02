// PEWORK-2085: the check that a Discontinuous stroke would change anything runs on every release, so it plans over the
// brush as the processor does, not over the whole layer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 64;

const storeState = vi.hoisted((): { layers: LayersRecord } => ({ layers: {} }));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const state = () => ({
    color: '#ff0000',
    layers: storeState.layers,
    activeLayerId: 'a',
    documentId: 'window-document',
    documentRevision: 0,
    historyIndex: 0,
    branchRevision: 0,
    totalSize: { width: SIZE, height: SIZE },
    documentFrame: null,
  });
  const containerRef = { current: document.createElement('div') };
  return { useStore: () => [{ ...state(), containerRef, getCurrentState: state }, vi.fn()] };
});
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: updates }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: vi.fn() }),
}));
const releaseMockPointer = () => {};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerMoveValid: () => true,
    isPointerUpValid: () => true,
    releasePointer: releaseMockPointer,
    isMouseDown: { current: true },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const layer = () =>
  ({
    id: 'a',
    name: 'a',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: SIZE, height: SIZE, pixels: fieldOf(SIZE, [200, 200, 10]).data },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    },
    operations: [],
  }) as unknown as Layer;

beforeEach(() => {
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  updates.mockClear();
});
afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the release of a Discontinuous replacement', () => {
  it('plans over the brush, not the layer', () => {
    storeState.layers = { a: layer() };
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      lineWidth: 4,
      smoothness: 0,
      limits: 'discontinuous',
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;
    const lengths: number[] = [];
    vi.stubGlobal(
      'Float32Array',
      new Proxy(Float32Array, {
        construct(target, list, newTarget) {
          const made = Reflect.construct(target, list, newTarget) as Float32Array;
          lengths.push(made.length);
          return made;
        },
      })
    );

    fireEvent.pointerDown(area, { button: 0, clientX: 14, clientY: 14 });
    fireEvent.pointerUp(area, { clientX: 15, clientY: 15 });

    expect(updates).toHaveBeenCalledTimes(1);
    // From 10 to 19 on each axis.
    expect(Math.max(...lengths)).toBe(10 * 10);
  });
});

describe('a stroke beside a layer smaller than the document', () => {
  const SIDE = 20;
  const smallLayer = () => {
    const small = { x: 0, y: 0, width: SIDE, height: SIDE };
    const base = layer();
    return {
      ...base,
      bitmap: { width: SIDE, height: SIDE, pixels: fieldOf(SIDE, [200, 200, 10]).data },
      pos: small,
      source: { ...base.source, pos: small },
    } as unknown as Layer;
  };

  it.each(['contiguous', 'discontinuous'])('asks for no %s edit, and the next stroke on the layer does', (limits) => {
    storeState.layers = { a: smallLayer() };
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      lineWidth: 4,
      smoothness: 0,
      limits,
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 40, clientY: 40 });
    fireEvent.pointerUp(area, { clientX: 45, clientY: 45 });
    expect(updates).not.toHaveBeenCalled();

    fireEvent.pointerDown(area, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(area, { clientX: 11, clientY: 11 });
    expect(updates).toHaveBeenCalledTimes(1);
    const { toolArgs } = updates.mock.calls[0]![0] as { toolArgs: { points: { x: number; y: number }[] } };
    expect(toolArgs.points).toEqual([
      { x: 10, y: 10 },
      { x: 11, y: 11 },
    ]);
  });
});
