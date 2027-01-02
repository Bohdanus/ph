/**
 * PEWORK-2417 witness: after a committed Brightness/Contrast (`levels`) adjustment the census refuses the
 * open photo, so a second photo cannot be added.
 *
 * The real Store, the panel's own writers (`tempUpdateLayer`, then `commitDirtyTool` as a tool switch does)
 * and the real census. No second photo is decoded, and the Add Photo feature is off by default.
 *
 * `it.fails` states the behaviour wanted: once the census admits the photo, that expected failure becomes an
 * unexpected pass, and the case turns into a plain `it`.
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
        documentId: 'adjusted',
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
    openDocumentIds: () => ['adjusted'],
  };
  const preview = () => {
    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: { toolName: 'levels', brightness: 30, contrast: 0 } });
    });
  };
  const commit = () => {
    act(() => {
      result.current.layers.commitDirtyTool();
    });
  };
  const operations = () => sources.store.getCurrentState().layers.a!.operations ?? [];
  return { sources, preview, commit, operations };
}

describe('the census and a committed adjustment', () => {
  it('control: the opened photo is admitted', () => {
    expect(takeOutgoingPhotoCensus(openPhoto().sources)).toMatchObject({ ok: true });
  });

  it('refuses while the adjustment is only a preview', () => {
    const photo = openPhoto();

    photo.preview();

    expect(takeOutgoingPhotoCensus(photo.sources)).toMatchObject({ ok: false, reason: 'preview' });
  });

  it('refuses the committed adjustment, which keeps the source pixels and records an operation', () => {
    const photo = openPhoto();
    photo.preview();

    photo.commit();

    expect(photo.operations()).toMatchObject([{ enabled: true, args: { toolName: 'levels', brightness: 30 } }]);
    expect(photo.sources.store.getCurrentState().history).toHaveLength(2);
    expect(takeOutgoingPhotoCensus(photo.sources)).toEqual({
      ok: false,
      reason: 'unsupported-layer',
      detail: 'layers operations',
    });
  });

  it.fails('admits the photo after the adjustment', () => {
    const photo = openPhoto();
    photo.preview();

    photo.commit();

    expect(takeOutgoingPhotoCensus(photo.sources)).toMatchObject({ ok: true });
  });
});
