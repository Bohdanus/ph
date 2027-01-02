/**
 * PEWORK-2421: the census refuses a photo after a Shape is committed, before any pixel is looked at.
 *
 * The command the Shape tool commits through (`createLayerFromTool`), with the real Store and census; no
 * pointer gesture, canvas paint or second photo. `it.fails` states the behaviour wanted and turns into an
 * unexpected pass once a committed vector Shape is admitted.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import type { ShapeToolArgs } from '../../tools/shape.ts';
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
        documentId: 'shaped',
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
    openDocumentIds: () => ['shaped'],
  };
  const drawRectangle = () => {
    const args = {
      toolName: 'shape',
      figure: 'rectangle',
      color: '#ff0000',
      backgroundColor: '#00ff00',
      hasFill: true,
      alpha: 1,
      lineWidth: 2,
      start: { x: 1, y: 1 },
      end: { x: 31, y: 21 },
    } as ShapeToolArgs;
    act(() => {
      result.current.layers.createLayerFromTool({ args, pos: { x: 10, y: 8, width: 32, height: 22 } });
    });
    return Object.values(sources.store.getCurrentState().layers).find((layer) => layer.id !== 'a')!;
  };
  return { sources, drawRectangle };
}

describe('the census and a committed Shape', () => {
  it('control: the opened photo is admitted', () => {
    expect(takeOutgoingPhotoCensus(openPhoto().sources)).toMatchObject({ ok: true });
  });

  it('refuses the committed rectangle, a tool layer with one History entry', () => {
    const photo = openPhoto();

    const shape = photo.drawRectangle();

    expect(shape.source).toMatchObject({ kind: 'tool', args: { toolName: 'shape', figure: 'rectangle' } });
    expect(photo.sources.store.getCurrentState().history).toHaveLength(2);
    expect(takeOutgoingPhotoCensus(photo.sources)).toEqual({
      ok: false,
      reason: 'unsupported-layer',
      detail: 'layers tool source',
    });
  });

  it.fails('admits the photo after a committed rectangle', () => {
    const photo = openPhoto();

    photo.drawRectangle();

    expect(takeOutgoingPhotoCensus(photo.sources)).toMatchObject({ ok: true });
  });
});
