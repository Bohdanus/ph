// PEWORK-1537: the tool area stages a transformed layer only to read it, so it gives that raster back after the read.
// The layer's own bitmap, which staging hands through when it makes nothing, is never touched.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { ProcessorStaging } from '../../../contexts/presentation-evaluator.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;

const staged = vi.hoisted((): { results: ProcessorStaging[] } => ({ results: [] }));
vi.mock('../../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    stageProcessorInput: (...args: Parameters<typeof actual.stageProcessorInput>) => {
      const result = actual.stageProcessorInput(...args);
      staged.results.push(result);
      return result;
    },
  };
});

const storeState = vi.hoisted((): { layers: LayersRecord } => ({ layers: {} }));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted(() => vi.fn());
const patches = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const state = () => ({
    color: '#ff0000',
    layers: storeState.layers,
    activeLayerId: 'a',
    documentId: 'release-document',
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
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: patches }),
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

/** `bitmapSide` other than the layer's size makes staging build a raster of its own. */
const layerWithBitmap = (bitmapSide: number) =>
  ({
    id: 'a',
    name: 'a',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: bitmapSide, height: bitmapSide, pixels: fieldOf(bitmapSide, [200, 200, 10]).data },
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
  staged.results.length = 0;
  updates.mockClear();
  patches.mockClear();
});
afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const gestures = {
  sample: (area: HTMLElement) => fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 }),
  replace: (area: HTMLElement) => {
    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    fireEvent.pointerUp(area, { clientX: 5, clientY: 5 });
  },
};

describe.each(['sample', 'replace'] as const)('staging for a %s', (gesture) => {
  const arm = () => {
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      ...(gesture === 'replace' ? { sampleColor: { r: 200, g: 200, b: 10, a: 255 } } : {}),
      lineWidth: 4,
      smoothness: 0,
      limits: 'discontinuous',
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    gestures[gesture](container.firstElementChild as HTMLElement);
  };
  const acted = () => (gesture === 'replace' ? updates : patches);

  it('gives back a raster it made, after reading it', () => {
    storeState.layers = { a: layerWithBitmap(SIZE * 2) };

    arm();

    expect(acted()).toHaveBeenCalledTimes(1);
    expect(staged.results).toHaveLength(1);
    const made = staged.results[0]!.bitmap;
    expect(made).not.toBe(storeState.layers.a!.bitmap);
    expect([made.width, made.height]).toEqual([0, 0]);
    expect(storeState.layers.a!.bitmap!.width).toBe(SIZE * 2);
  });

  it('leaves the layer’s own bitmap alone when staging made nothing', () => {
    storeState.layers = { a: layerWithBitmap(SIZE) };

    arm();

    expect(acted()).toHaveBeenCalledTimes(1);
    expect(staged.results[0]!.bitmap).toBe(storeState.layers.a!.bitmap);
    expect([storeState.layers.a!.bitmap!.width, storeState.layers.a!.bitmap!.height]).toEqual([SIZE, SIZE]);
  });
});
