/**
 * PEWORK-2444: the census refuses any accepted durable render projection. This records that History navigation and
 * adding a layer give neither an opened photo nor a New document one, because the Store's gate answers
 * `ownership-unproven` before composing anything.
 *
 * Real Store, History, New-document builder, bucket and census. Recovery, multi-layer import and a History that has
 * no image-file entry and no layer-adding entry are not exercised, and nothing here says they cannot reach it.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, readPixelSource } from '@/__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '@/__tests__/fixtures/trackedCanvas.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { blankDocument, drawBlankLayer } from '../new-document.ts';
import { takeOutgoingPhotoCensus } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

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

function mount() {
  const { result } = renderHook(() => ({ store: useStore(), layers: useLayers(), history: useHistory() }), {
    wrapper: StoreProvider,
  });
  act(() => {
    result.current.store[0].canvasRef.current = document.createElement('canvas');
    result.current.store[0].toolOverlayRef.current = document.createElement('canvas');
  });
  const state = () => result.current.store[0].getCurrentState();
  const census = () =>
    takeOutgoingPhotoCensus({
      get store() {
        return result.current.store[0];
      },
      registry: getAssetRegistry(),
      openDocumentIds: () => ['view'],
    });
  return { result, state, census };
}

const grey = () =>
  new PlainBitmap(size.width, size.height, new Uint8ClampedArray(size.width * size.height * 4).fill(128));

function openedPhoto() {
  const page = mount();
  const bitmap = grey() as unknown as ImageBitmap;
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', name: 'Photo', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  act(() => {
    page.result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'view',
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
  return page;
}

function newDocument() {
  const page = mount();
  const params = { size, color: '#808080', opacity: 1, isBedrock: true as const };
  const drawn = drawBlankLayer(params, new OffscreenCanvas(size.width, size.height));
  const made = blankDocument(drawn, grey() as unknown as ImageBitmap, params);
  act(() => {
    page.result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: { documentId: 'view', history: made.history, historyIndex: 0, updates: made.updates },
    });
  });
  return page;
}

const gated = { status: 'legacy-fallback', reason: 'ownership-unproven' };

describe.each([
  ['an opened photo', openedPhoto],
  ['a New document', newDocument],
])('%s never selects a durable view', (_name, open) => {
  it('through an edit, Undo, Redo and an added layer', async () => {
    const page = open();
    const layerId = page.state().activeLayerId!;
    // Without a current durable document nothing could be published, and the checks below would say nothing.
    expect(page.state().durableStatus).toBe('current');
    const expectNoDurableView = (cursor: number) => {
      expect(page.state().historyIndex).toBe(cursor);
      expect(page.state().durableRenderProjection).toBeNull();
      expect(page.state().renderSelector.source).toBe('legacy');
    };

    await act(async () => {
      await page.result.current.layers.updateLayerByTool({
        id: layerId,
        toolArgs: {
          toolName: 'paint-bucket',
          pos: { x: 3, y: 2 },
          color: '#ffff00',
          tolerance: 0,
          contiguous: true,
          alpha: 1,
        } as unknown as ToolArgs,
      });
    });
    expectNoDurableView(1);

    await act(async () => {
      await page.result.current.history.undo();
    });
    expectNoDurableView(0);
    expect(page.state().durablePresentation).toMatchObject(gated);

    await act(async () => {
      await page.result.current.history.redo();
    });
    expectNoDurableView(1);
    expect(page.state().durablePresentation).toMatchObject(gated);

    await act(async () => {
      page.result.current.layers.createBlankLayer({
        color: '#00ff00',
        opacity: 1,
        pos: frame,
        isBedrock: false,
      });
    });
    expect(Object.keys(page.state().layers)).toHaveLength(2);
    expectNoDurableView(2);

    await act(async () => {
      await page.result.current.history.undo();
    });
    expectNoDurableView(1);
    expect(page.state().durablePresentation).toMatchObject(gated);
  });
});

describe('the census after History navigation on an opened photo', () => {
  it('admits it: nothing durable was left behind', async () => {
    const page = openedPhoto();
    await act(async () => {
      await page.result.current.layers.updateLayerByTool({
        id: 'a',
        toolArgs: {
          toolName: 'paint-bucket',
          pos: { x: 3, y: 2 },
          color: '#ffff00',
          tolerance: 0,
          contiguous: true,
          alpha: 1,
        } as unknown as ToolArgs,
      });
    });
    await act(async () => {
      await page.result.current.history.undo();
    });
    act(() => page.result.current.store[1]({ type: 'SET_TOOL_NAME', payload: 'reposition' as never }));

    expect(page.census()).toMatchObject({ ok: true });
  });
});
