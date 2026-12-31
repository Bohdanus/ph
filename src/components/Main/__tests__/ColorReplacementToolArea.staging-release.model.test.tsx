/**
 * The raster Color Replacement stages only to read is given back after the read, and not before it.
 *
 * The layer is one flat colour under every transform, so what the tool must decide is known without running the code
 * under test: a sample anywhere inside the layer is that colour, and a stroke on that colour changes something. A read
 * that came after the staged raster was given back would see a blank picture and decide differently. The surface here
 * discards its pixels when it is resized, as a browser's does, and writes down every draw from a surface that was
 * already given back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { processorPresentationBounds } from '../../../contexts/presentation-evaluator.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { ProcessorStaging } from '../../../contexts/presentation-evaluator.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
  type CanvasFaults,
} from '../../../__tests__/fixtures/trackedCanvas.ts';

const SIZE = 8;
const COLOUR = [200, 200, 10, 255] as const;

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
    documentId: 'release-model-document',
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
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerMoveValid: () => true,
    isPointerUpValid: () => true,
    releasePointer: () => {},
    isMouseDown: { current: true },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

type Affine = { a: number; b: number; c: number; d: number; e: number; f: number };
const I: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** A layer of one flat colour, `density` times finer than its extent, under one retained transform or none. */
const layerOf = (density: number, transform: Affine | null, own: 'bitmap' | 'tmp' | 'canvas' = 'bitmap'): Layer => {
  const side = SIZE * density;
  const pixels = new Uint8ClampedArray(side * side * 4);
  for (let index = 0; index < side * side; index++) pixels.set(COLOUR, index * 4);
  let source: unknown = { width: side, height: side, pixels };
  if (own === 'canvas') {
    const canvas = new TrackedCanvas(side, side);
    canvas.ctx.pixels.set(pixels);
    source = canvas;
  }
  return {
    id: 'a',
    name: 'a',
    isBedrock: false,
    tmpCanvas: own === 'tmp' ? source : null,
    bitmap: own === 'tmp' ? { width: side, height: side, pixels } : source,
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
    operations: transform ? [{ kind: 'affine-transform', enabled: true, transform }] : [],
  } as unknown as Layer;
};

beforeEach(() => {
  resetDocumentGestures();
  staged.results.length = 0;
  updates.mockClear();
  patches.mockClear();
});
afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SAMPLED = { r: COLOUR[0], g: COLOUR[1], b: COLOUR[2], a: COLOUR[3] };

/** The middle of what the layer presents, in document pixels, which is inside the staged raster whatever the transform. */
const middleOf = (layer: Layer) => {
  const bounds = processorPresentationBounds(layer);
  return { x: Math.floor(bounds.x + bounds.width / 2), y: Math.floor(bounds.y + bounds.height / 2) };
};

const stroke = (gesture: 'sample' | 'replace', at = middleOf(storeState.layers.a!)) => {
  toolState.toolArgs = {
    ...defaultSettings['color-replacement'],
    ...(gesture === 'replace' ? { sampleColor: SAMPLED } : {}),
    lineWidth: 4,
    smoothness: 0,
    tolerance: 30,
    limits: 'discontinuous',
  };
  const { container } = render(<ColorReplacementToolArea className="area" />);
  const area = container.firstElementChild as HTMLElement;
  fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: at.x, clientY: at.y });
  if (gesture === 'replace') fireEvent.pointerUp(area, { pointerId: 1, clientX: at.x + 1, clientY: at.y + 1 });
};

const TRANSFORMS: readonly [string, number, Affine | null][] = [
  ['a layer twice as fine as its extent', 2, null],
  ['a layer three times as fine, and odd by one pixel', 3, null],
  ['a scaled layer', 1, { ...I, a: 0.5, d: 0.5 }],
  ['an enlarged layer', 1, { ...I, a: 2, d: 2 }],
  ['a rotated layer', 1, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 }],
  ['a flipped layer', 1, { ...I, a: -1 }],
  ['a high-density rotated layer', 2, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 }],
];

describe.each(['sample', 'replace'] as const)('a %s on a layer that stages a raster of its own', (gesture) => {
  it.each(TRANSFORMS)('reads %s before it gives the staged raster back, once', (_name, density, transform) => {
    const made = installTrackedCanvas();
    storeState.layers = { a: layerOf(density, transform) };

    stroke(gesture);

    // The decision that needs the pixels was made on the real picture.
    if (gesture === 'sample') {
      expect(patches).toHaveBeenCalledTimes(1);
      expect(patches).toHaveBeenCalledWith('color-replacement', { sampleColor: SAMPLED });
    } else {
      expect(updates).toHaveBeenCalledTimes(1);
    }
    expect(staged.results).toHaveLength(1);
    const raster = staged.results[0]!.bitmap as unknown as TrackedCanvas;
    expect(made).toContain(raster);
    expect(zeroings(raster)).toBe('1w/1h');
    expect(releasedAfterLastUse(raster)).toBe(true);
    expect(usesAfterRelease(made)).toEqual([]);
    // No surface is given back twice, by the tool or by anything it called.
    for (const canvas of made)
      expect(canvas.events.filter(({ kind }) => kind === 'set-width:0').length).toBeLessThanOrEqual(1);
  });

  it('gives the raster back, once, even when the layer cannot be read, and changes nothing', () => {
    const made = installTrackedCanvas({ withoutGetImageData: true } satisfies CanvasFaults);
    storeState.layers = { a: layerOf(1, { ...I, a: 0.5, d: 0.5 }) };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    stroke(gesture);

    expect(patches).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]!.join(' ')).toMatch(/cannot read the active layer's pixels/);
    expect(staged.results).toHaveLength(1);
    expect(zeroings(staged.results[0]!.bitmap as unknown as TrackedCanvas)).toBe('1w/1h');
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it('gives the raster back, once, when a surface cannot be reset, and still decides on its pixels', () => {
    const made = installTrackedCanvas({ throwOnResize: true });
    storeState.layers = { a: layerOf(2, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 }) };

    stroke(gesture);

    // A replacement that matched stops short of the edit while the raster is still owed (PEWORK-2055). Its notice says it
    // matched, which a read of a discarded surface could not have.
    if (gesture === 'sample') expect(patches).toHaveBeenCalledTimes(1);
    else {
      expect(updates).not.toHaveBeenCalled();
      expect(screen.getByText(/changed nothing: memory from reading the picture/)).toBeInTheDocument();
    }
    const raster = staged.results[0]!.bitmap as unknown as TrackedCanvas;
    expect(zeroings(raster)).toBe('1w/1h');
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it.each([
    ['its bitmap', 'bitmap'],
    ['its temporary canvas', 'tmp'],
    ['a canvas of its own', 'canvas'],
  ] as const)('never resets the layer’s own raster when staging made nothing: %s', (_name, own) => {
    const made = installTrackedCanvas();
    const layer = layerOf(1, null, own);
    storeState.layers = { a: layer };

    stroke(gesture);

    expect(gesture === 'sample' ? patches : updates).toHaveBeenCalledTimes(1);
    const handedThrough = layer.tmpCanvas ?? layer.bitmap!;
    expect(staged.results[0]!.bitmap).toBe(handedThrough);
    expect([handedThrough.width, handedThrough.height]).toEqual([SIZE, SIZE]);
    if (handedThrough instanceof TrackedCanvas) expect(zeroings(handedThrough)).toBe('0w/0h');
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it('gives back whatever failed staging made, and nothing twice, when the layer is over the size the tool takes', () => {
    const made = installTrackedCanvas();
    // Enlarged past the tool's pixel cap: staging refuses before it makes a raster, and the tool says so.
    storeState.layers = { a: layerOf(1, { ...I, a: 400, d: 400 }) };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    stroke(gesture);

    expect(patches).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    for (const canvas of made)
      expect(canvas.events.filter(({ kind }) => kind === 'set-width:0').length).toBeLessThanOrEqual(1);
    expect(usesAfterRelease(made)).toEqual([]);
  });
});
