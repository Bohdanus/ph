/**
 * PEWORK-2440 to 2443 witness: with nothing pending, the census refuses the open photo for the tool that is
 * selected, so a second photo cannot be added until the person switches to Move or Draw.
 *
 * Real Store, the real selection writers, the real Eraser and Paint Bucket commits and the real census. Tools
 * are selected by the Store's own tool action; no pointer gesture is driven, no sampler or ruler marker is
 * placed, no clone source is picked and no second photo is decoded. `it.fails` states the behaviour wanted.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, readPixelSource } from '@/__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '@/__tests__/fixtures/trackedCanvas.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import type { Selection } from '../general-types.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';

// The layer is drawn through paths the test canvases do not rasterize.
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const size = { width: 40, height: 30 };
const frame = { x: 0, y: 0, ...size };

/** A bitmap the pixel canvas can read and the census counts: `close` is on the class, not a field. */
class PlainBitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  constructor(width: number, height: number, pixels: Uint8ClampedArray) {
    this.width = width;
    this.height = height;
    this.pixels = pixels;
  }
  close() {}
}

// Not symmetric: the left third is red, the rest blue, with one green row.
const photoPixels = () =>
  Uint8ClampedArray.from({ length: size.width * size.height * 4 }, (_, index) => {
    const pixel = index >> 2;
    const channel = index % 4;
    if (channel === 3) return 255;
    if (Math.floor(pixel / size.width) === 4) return channel === 1 ? 200 : 0;
    return channel === (pixel % size.width < 13 ? 0 : 2) ? 200 : 0;
  });

beforeEach(() => {
  installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('ImageBitmap', PlainBitmap);
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const read = readPixelSource(source)!;
    return new PlainBitmap(read.width, read.height, read.data);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openPhoto() {
  const { result } = renderHook(() => ({ store: useStore(), layers: useLayers(), selection: useSelectionHistory() }), {
    wrapper: StoreProvider,
  });
  const bitmap = new PlainBitmap(size.width, size.height, photoPixels()) as unknown as ImageBitmap;
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', name: 'Photo', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  act(() => {
    result.current.store[0].canvasRef.current = document.createElement('canvas');
    result.current.store[0].toolOverlayRef.current = document.createElement('canvas');
    result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'idle',
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    });
  });
  const sources: PhotoCensusSources = {
    get store() {
      return result.current.store[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['idle'],
  };
  const choose = (toolName: string) =>
    act(() => result.current.store[1]({ type: 'SET_TOOL_NAME', payload: toolName as never }));
  const census = () => takeOutgoingPhotoCensus(sources);
  const state = () => sources.store.getCurrentState();
  return { result, sources, choose, census, state };
}

const marquee = {
  id: 'marquee',
  isActive: true,
  geometry: 'polygon',
  sourceTool: 'rectangular-selection',
  pos: { x: 5, y: 6, width: 20, height: 10 },
  points: [
    [
      { x: 5, y: 6 },
      { x: 25, y: 6 },
      { x: 25, y: 16 },
      { x: 5, y: 16 },
    ],
  ],
} as Selection;

/** Commits a selection with `tool` selected, then Deselects without changing the tool. */
function selectAndDeselect(tool: string) {
  const photo = openPhoto();
  photo.choose(tool);
  act(() => void photo.result.current.selection.commitSelection(marquee, 'create'));
  expect(photo.state().activeSelectionId).toBe(marquee.id);
  act(() => void photo.result.current.selection.clearSelections());
  expect(photo.state().selections).toHaveLength(0);
  expect(photo.state().selectionDraft.status).toBe('idle');
  expect(photo.state().toolName).toBe(tool);
  return photo;
}

const refusedFor = (tool: string) => ({ ok: false, reason: 'unsupported-tool', detail: tool });

describe('the census and an idle tool', () => {
  it('control: with Move the opened photo is admitted', () => {
    const photo = openPhoto();
    photo.choose('reposition');

    expect(photo.census()).toMatchObject({ ok: true });
  });
});

describe.each([
  'rectangular-selection',
  'elliptical-selection',
  'magic-wand',
  'freehand-lasso',
  'polygonal-lasso',
  'feather-magnetic-lasso',
])('after Deselect with %s still selected', (tool) => {
  it('refuses for the tool alone: Move on the same photo is admitted', () => {
    const photo = selectAndDeselect(tool);

    expect(photo.census()).toEqual(refusedFor(tool));

    photo.choose('reposition');
    expect(photo.census()).toMatchObject({ ok: true });
  });

  it.fails('admits the photo', () => {
    expect(selectAndDeselect(tool).census()).toMatchObject({ ok: true });
  });
});

describe.each([
  'clone-stamp',
  'healing-brush',
  'eyedropper',
  'color-sampler',
  'ruler',
  'eraser',
  'magic-eraser',
  'paint-bucket',
])('with %s selected and nothing done with it', (tool) => {
  it('refuses for the tool alone: Move on the same photo is admitted', () => {
    const photo = openPhoto();
    photo.choose(tool);

    expect(photo.census()).toEqual(refusedFor(tool));

    photo.choose('reposition');
    expect(photo.census()).toMatchObject({ ok: true });
  });

  it.fails('admits the photo', () => {
    const photo = openPhoto();
    photo.choose(tool);

    expect(photo.census()).toMatchObject({ ok: true });
  });
});

const edits: [string, Record<string, unknown>][] = [
  [
    'eraser',
    {
      toolName: 'eraser',
      mode: 'block',
      lineWidth: 6,
      alpha: 1,
      hardness: 100,
      spacing: 25,
      color: '#000000',
      points: [
        { x: 4, y: 20 },
        { x: 24, y: 22 },
      ],
    },
  ],
  [
    'paint-bucket',
    { toolName: 'paint-bucket', pos: { x: 30, y: 20 }, color: '#ffff00', tolerance: 0, contiguous: true, alpha: 1 },
  ],
];

describe.each(edits)('after an accepted %s edit', (tool, toolArgs) => {
  const edited = async () => {
    const photo = openPhoto();
    photo.choose(tool);
    await act(async () => {
      await photo.result.current.layers.updateLayerByTool({ id: 'a', toolArgs: toolArgs as unknown as ToolArgs });
    });
    return photo;
  };

  it('control: one History entry and changed pixels', async () => {
    const photo = await edited();

    expect(photo.state().history).toHaveLength(2);
    const layer = photo.state().layers.a!;
    expect(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data).not.toEqual(photoPixels());
  });

  it('refuses the edited photo for the tool alone', async () => {
    const photo = await edited();

    expect(photo.census()).toEqual(refusedFor(tool));
  });

  it.fails('admits the edited photo with the tool still selected', async () => {
    const photo = await edited();

    expect(photo.census()).toMatchObject({ ok: true });
  });

  it('admits the edited photo once Move is selected', async () => {
    const photo = await edited();
    photo.choose('reposition');

    expect(photo.census()).toMatchObject({ ok: true });
  });
});
