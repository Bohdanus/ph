/**
 * PEWORK-2389 witness: the outline cache forgets a canvas that the marching ants still paint, so the
 * outgoing-photo census does not count it.
 *
 * Real `useSelectionMarchingAnts`, real cache and real census over a real Store. The cache is pushed past
 * its 16 entries with 17 small masks; jsdom canvases and mock contexts, so this is who holds which canvas
 * and what the census reports, not native memory use. The byte limit evicts the same way: two outlines
 * of a 4000 x 3000 mask are 48 MB each against a 65 MiB cache.
 *
 * `it.fails` states the behaviour wanted. Once the census counts an outline for as long as a reader
 * holds it, that expected failure becomes an unexpected pass, and the case turns into a plain `it`.
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { getAssetRegistry } from '../../contexts/asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../../contexts/outgoing-photo-census.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Selection } from '../../contexts/general-types.ts';
import { createMockCanvasContext } from '../../test/setup.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { selectionOutlineCacheHoldings, useSelectionMarchingAnts } from '../useSelectionAnts.ts';

/** One more than the cache keeps. */
const SELECTIONS = 17;
const SIZE = { width: 80, height: 60 };
const FRAME = documentFrameFromSize(SIZE);

// Each its own width, so each is its own cache entry.
const selections: Selection[] = Array.from({ length: SELECTIONS }, (_, index) => {
  const width = 20 + index;
  const rasterMask = encodeRasterSelectionMask(new Uint8Array(width * 3).fill(1), width, 3, {
    x: 0,
    y: 0,
    width,
    height: 3,
  })!;
  return {
    id: `selection-${index}`,
    isActive: true,
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool: 'magic-wand',
    pos: { x: 0, y: 0, width, height: 3 },
    points: [],
    rasterMask,
  } as Selection;
});

let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

function openCensus(): PhotoCensusSources {
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'ants',
        history: [],
        updates: { layers: {}, totalSize: SIZE, documentFrame: FRAME, hasImage: true },
      },
    });
  });
  return {
    get store() {
      return result.current[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['ants'],
  };
}

/** Mounts the ants over every selection and returns the canvases one frame paints from. */
function paintedOutlines(): HTMLCanvasElement[] {
  const overlay = document.createElement('canvas');
  overlay.width = SIZE.width;
  overlay.height = SIZE.height;
  const ctx = createMockCanvasContext();
  overlay.getContext = vi.fn(() => ctx) as unknown as HTMLCanvasElement['getContext'];
  renderHook(() => useSelectionMarchingAnts({ overlayRef: { current: overlay }, documentFrame: FRAME, selections }));
  const pending = frames;
  frames = [];
  act(() => pending.forEach((callback) => callback(0)));
  return vi.mocked(ctx.drawImage).mock.calls.map((call) => call[0] as HTMLCanvasElement);
}

function countedCanvases(sources: PhotoCensusSources): Set<unknown> {
  const result = takeOutgoingPhotoCensus(sources);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return new Set(result.holdings.map((holding) => holding.identity));
}

describe('a selection outline evicted while the ants still paint it', () => {
  it('control: all 17 are painted, none is reset, and the cache keeps 16', () => {
    const painted = paintedOutlines();

    expect(new Set(painted).size).toBe(SELECTIONS);
    expect(painted.every((canvas) => canvas.width > 0 && canvas.height > 0)).toBe(true);
    const cached = selectionOutlineCacheHoldings();
    expect(painted.filter((canvas) => cached.includes(canvas))).toHaveLength(SELECTIONS - 1);
  });

  it('control: the census counts each cached outline once', () => {
    const sources = openCensus();
    const painted = paintedOutlines();

    const counted = countedCanvases(sources);

    const cached = selectionOutlineCacheHoldings();
    for (const canvas of painted) if (cached.includes(canvas)) expect(counted.has(canvas)).toBe(true);
  });

  it.fails('the census counts every outline that is still painted', () => {
    const sources = openCensus();
    const painted = paintedOutlines();

    const counted = countedCanvases(sources);

    expect(painted.filter((canvas) => !counted.has(canvas))).toEqual([]);
  });
});
