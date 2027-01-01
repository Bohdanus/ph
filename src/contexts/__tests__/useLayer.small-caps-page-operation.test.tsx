/**
 * The optional Small Caps draft preview while a semantic command holds the page, in any of its states: waiting behind an optional holder,
 * holding, or released and still draining a child (PEWORK-1672, PEMSG-11357). The real Store and the real page scope; the document paint
 * and the two costly steps (measuring the box, rendering the text) are spied.
 *
 * A retry that was already scheduled, or a repaint that was already on its way, can fire while the command holds the page although the
 * draft is frozen. It must then do nothing: no measurement, no raster, no text render, no preview installed or replaced, no paint. The
 * answer is 'deferred', which the caller already reads as no fallback layout, no retry and no layout or chrome, and the accepted
 * preview stays exactly as it was. A retry that fires meanwhile is dropped and not re-armed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { beginHeavyResource, openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';
import type { ToolArgs } from '../tool-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;
const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));
const measured = vi.hoisted(() => ({ calls: 0 }));
const rendered = vi.hoisted(() => ({ calls: 0 }));

vi.mock('../layer-renderer.ts', async (importActual) => {
  const actual = await importActual<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});
vi.mock('../../util/rect.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../util/rect.ts')>();
  return {
    ...actual,
    calculateNewRect: ((...args: Parameters<typeof actual.calculateNewRect>) => {
      measured.calls += 1;
      return actual.calculateNewRect(...args);
    }) as typeof actual.calculateNewRect,
  };
});
vi.mock('../../tools/text.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../tools/text.ts')>();
  return {
    ...actual,
    renderText: ((...args: Parameters<typeof actual.renderText>) => {
      rendered.calls += 1;
      return actual.renderText(...args);
    }) as typeof actual.renderText,
  };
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
      return { store, dispatch, layers: useLayers() };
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
      },
    });
  });
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  // A document canvas that accepts the paint, so the preview can be rendered by the compositor.
  const canvas = document.createElement('canvas');
  canvas.width = 800;
  canvas.height = 600;
  Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
  result.current.store.canvasRef.current = canvas;
  return result;
}

type Phase = 'waiting behind an optional holder' | 'holding the page' | 'draining a child after it was released';

/** Puts the page into the phase, and answers what ends it. */
function enter(phase: Phase) {
  const scope = openPhysicalScope();
  const earlier =
    phase === 'waiting behind an optional holder'
      ? scope.holdHeavy('background presentation', { optional: true })
      : null;
  const taken = scope.holdOperation('undo');
  if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
  const operation = taken.held;
  if (phase === 'draining a child after it was released') {
    const child = beginHeavyResource(operation.owner);
    if (!child) throw new Error('the child was not attached');
    child.start();
    operation.release();
    return () => child.finish();
  }
  return () => {
    operation.release();
    earlier?.();
  };
}

beforeEach(() => {
  drawLayersToCanvas.mockReset();
  drawLayersToCanvas.mockReturnValue(true);
  measured.calls = 0;
  rendered.calls = 0;
});

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a Small Caps preview asked for while a command is %s', (phase) => {
  it('measures, allocates, renders, installs and paints nothing, and leaves the accepted preview as it was', () => {
    const result = setup();
    act(() => {
      expect(result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect)).toBe('rendered');
    });
    const [[layerId, accepted]] = Object.entries(result.current.store.previewLayers.current);
    const canvas = accepted?.layer.tmpCanvas;
    const size = canvas ? [canvas.width, canvas.height] : null;
    const painted = drawLayersToCanvas.mock.calls.length;
    const measures = measured.calls;
    const renders = rendered.calls;
    const end = enter(phase);

    let answer: string | undefined;
    act(() => {
      answer = result.current.layers.publishSmallCapsTextDraftPreview(
        draftOf({ text: 'Changed', rect: { ...rect, x2: 300, y2: 200 } }),
        { ...rect, x2: 300, y2: 200 }
      );
    });

    expect(answer, 'neither a failure nor a reason to retry').toBe('deferred');
    expect(measured.calls).toBe(measures);
    expect(rendered.calls).toBe(renders);
    expect(drawLayersToCanvas).toHaveBeenCalledTimes(painted);
    expect(result.current.store.previewLayers.current[layerId], 'the accepted preview stays the very same record').toBe(
      accepted
    );
    expect(canvas && [canvas.width, canvas.height], 'and its raster was not resized').toEqual(size);
    end();
  });

  it('creates no preview for a new draft either', () => {
    const result = setup();
    const end = enter(phase);

    let answer: string | undefined;
    act(() => {
      answer = result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect);
    });

    expect(answer).toBe('deferred');
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(measured.calls).toBe(0);
    expect(rendered.calls).toBe(0);
    expect(drawLayersToCanvas).not.toHaveBeenCalled();
    end();
  });

  it('is published by the next ordinary request once the command is over', () => {
    const result = setup();
    const end = enter(phase);
    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect));
    expect(rendered.calls).toBe(0);
    end();

    let answer: string | undefined;
    act(() => {
      answer = result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect);
    });

    expect(answer).toBe('rendered');
    expect(rendered.calls).toBe(1);
    expect(Object.keys(result.current.store.previewLayers.current)).toHaveLength(1);
  });

  it('drops the presentation retry that was already scheduled when it fires while the command holds the page, and arms no other', () => {
    vi.useFakeTimers();
    const result = setup();
    drawLayersToCanvas.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect));
    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf({ text: 'Updated' }), rect));
    expect(drawLayersToCanvas, 'the second paint was refused, so a retry is scheduled').toHaveBeenCalledTimes(2);
    const end = enter(phase);

    act(() => void vi.advanceTimersByTime(60_000));

    expect(drawLayersToCanvas, 'nothing is painted while the command holds the page').toHaveBeenCalledTimes(2);
    end();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(
      drawLayersToCanvas,
      'the dropped attempt is not re-armed: nothing paints once the page is free'
    ).toHaveBeenCalledTimes(2);

    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf({ text: 'Again' }), rect));
    expect(drawLayersToCanvas, 'the next ordinary request paints the accepted preview').toHaveBeenCalledTimes(3);
  });

  it('does not bring back a draft the command flushed while its retry was waiting', () => {
    vi.useFakeTimers();
    const result = setup();
    drawLayersToCanvas.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect));
    act(() => void result.current.layers.publishSmallCapsTextDraftPreview(draftOf({ text: 'Updated' }), rect));
    const end = enter(phase);
    // The command's own flush spent the draft and cleared its preview.
    act(() => void result.current.layers.clearSmallCapsTextDraftPreview());
    expect(result.current.store.previewLayers.current).toEqual({});

    end();
    act(() => void vi.advanceTimersByTime(60_000));

    expect(result.current.store.previewLayers.current, 'the late retry paints, and installs nothing').toEqual({});
  });
});

describe('a Small Caps preview asked for when no command holds the page', () => {
  it('is published as before', () => {
    const result = setup();

    act(() => {
      expect(result.current.layers.publishSmallCapsTextDraftPreview(draftOf(), rect)).toBe('rendered');
    });

    expect(rendered.calls).toBe(1);
    expect(measured.calls).toBeGreaterThan(0);
    expect(drawLayersToCanvas).toHaveBeenCalledTimes(1);
  });
});
