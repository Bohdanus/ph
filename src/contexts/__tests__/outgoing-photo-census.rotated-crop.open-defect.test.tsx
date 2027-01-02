/**
 * PEWORK-2418 witness: after a rotated crop the census refuses the open photo, so a second photo cannot be
 * added. After an ordinary crop it is admitted.
 *
 * The real Store, `applyDocumentCrop` (the writer behind the Apply button and Enter) and census, with no
 * second photo decoded. The Add Photo feature is off by default.
 *
 * `it.fails` states the behaviour wanted, and starts failing as expected once the census admits the photo.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x1: 10, y1: 5, x2: 50, y2: 45 };

// A class standing in for ImageBitmap: the census refuses the shared mock bitmap, which carries a function.
class PlainBitmap {
  readonly width = size.width;
  readonly height = size.height;
  close() {}
}

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', PlainBitmap);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function openPhoto() {
  const { result } = renderHook(() => ({ store: useStore(), layers: useLayers() }), { wrapper: StoreProvider });
  const bitmap = new PlainBitmap() as unknown as ImageBitmap;
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', name: 'Photo', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  act(() =>
    result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'cropped',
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
    })
  );
  const sources: PhotoCensusSources = {
    get store() {
      return result.current.store[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['cropped'],
  };
  const crop = (angle?: number) => {
    let applied = false;
    act(() => {
      applied = result.current.layers.applyDocumentCrop(cropped, angle);
    });
    return applied;
  };
  return { sources, crop };
}

describe('the census and an accepted crop', () => {
  it('control: the opened photo is admitted', () => {
    expect(takeOutgoingPhotoCensus(openPhoto().sources)).toMatchObject({ ok: true });
  });

  it('control: an ordinary crop leaves a photo the census admits', () => {
    const photo = openPhoto();

    expect(photo.crop()).toBe(true);

    expect(photo.sources.store.getCurrentState().totalSize).toEqual({ width: 40, height: 40 });
    expect(takeOutgoingPhotoCensus(photo.sources)).toMatchObject({ ok: true });
  });

  it('refuses a rotated crop, which keeps the source pixels and records an operation', () => {
    const photo = openPhoto();

    expect(photo.crop(15)).toBe(true);

    const state = photo.sources.store.getCurrentState();
    expect(state.totalSize).toEqual({ width: 40, height: 40 });
    expect(state.layers.a?.source?.kind).toBe('image');
    expect(state.history).toHaveLength(2);
    expect(takeOutgoingPhotoCensus(photo.sources)).toEqual({
      ok: false,
      reason: 'unsupported-layer',
      detail: 'layers operations',
    });
  });

  it.fails('admits the photo after a rotated crop', () => {
    const photo = openPhoto();

    photo.crop(15);

    expect(takeOutgoingPhotoCensus(photo.sources)).toMatchObject({ ok: true });
  });
});
