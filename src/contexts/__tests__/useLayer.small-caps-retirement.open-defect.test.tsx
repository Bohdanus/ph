/**
 * PEWORK-2397: source-level witness for a Small Caps draft whose private backing
 * survives an ignored last-holder reset. This deliberately does not change the
 * production retirement path; PEWORK-1672 owns the shared receipt integration.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { TextToolArgs } from '../../tools/text.ts';
import type { ToolArgs } from '../tool-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));

vi.mock('../layer-renderer.ts', async (importActual) => {
  const actual = await importActual<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
const draftOf = (overrides: Partial<ToolArgs> = {}) =>
  ({
    toolName: 'text',
    text: 'Hello',
    angle: 0,
    fontSize: 64,
    lineHeight: 1.1,
    rect,
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
    smallCaps: true,
    ...overrides,
  }) as TextToolArgs;

function setup() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, publisher: useLayers(), clearer: useLayers() };
    },
    { wrapper: StoreProvider }
  );

  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
        toolName: 'text',
      },
    });
  });

  const canvas = document.createElement('canvas');
  canvas.width = 800;
  canvas.height = 600;
  Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
  result.current.store.canvasRef.current = canvas;
  return result;
}

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('Small Caps draft last-holder retirement', () => {
  it('keeps the private draft backing and its receipt obligation observable when both reset axes are ignored', () => {
    const result = setup();

    act(() => {
      expect(result.current.publisher.publishSmallCapsTextDraftPreview(draftOf(), rect)).toBe('rendered');
    });

    const record = Object.values(result.current.store.previewLayers.current)[0];
    const draftCanvas = record?.layer.tmpCanvas;
    expect(draftCanvas, 'the real Small Caps consumer must publish a private draft backing').toBeTruthy();
    if (!draftCanvas) return;

    const before = { width: draftCanvas.width, height: draftCanvas.height };
    expect(before.width).toBeGreaterThan(0);
    expect(before.height).toBeGreaterThan(0);

    Object.defineProperties(draftCanvas, {
      width: { configurable: true, get: () => before.width, set: () => undefined },
      height: { configurable: true, get: () => before.height, set: () => undefined },
    });

    let changed = false;
    act(() => {
      changed = result.current.clearer.clearSmallCapsTextDraftPreview();
    });

    expect(changed).toBe(true);
    expect(result.current.store.previewLayers.current).toEqual({});
    expect([draftCanvas.width, draftCanvas.height]).toEqual([before.width, before.height]);
    expect(
      result.current.store.previewLayers.current,
      'the preview record is removed, but ignored physical reset is not reported as settlement'
    ).toEqual({});
  });
});
