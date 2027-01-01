import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installTrackedCanvas,
  setCanvasFaults,
  zeroings,
  TrackedCanvas,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { NEW_LAYER_ACTION, REPLACE_LAYER_SOURCE_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';

const size = { width: 96, height: 60 };
const rasterCanvases = () => textRasterCacheHoldings().filter((entry) => entry instanceof TrackedCanvas);
const rasterError = 'Unable to initialize text raster canvas';
let canvases: readonly TrackedCanvas[];

beforeEach(() => {
  clearTextRasterCache();
  canvases = installTrackedCanvas();
});

afterEach(() => {
  clearTextRasterCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Providers({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

function setup() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), tool: useCurrentTool() };
    },
    { wrapper: Providers }
  );
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { totalSize: size, documentFrame: documentFrameFromSize(size), hasImage: true },
    });
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });

  function draft(text: string, editingLayerId?: string) {
    const currentTextArgs = result.current.tool.getToolArgs('text');
    if (!currentTextArgs) throw new Error('Text tool arguments were not initialized');
    act(() => {
      result.current.tool.setToolArgs({
        ...currentTextArgs,
        toolName: 'text',
        kind: 'paragraph',
        text,
        rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
        placeholderUntouched: false,
        ...(editingLayerId === undefined ? {} : { editingLayerId }),
      });
    });
    return result.current.tool.getToolArgs('text');
  }

  return { result, draft };
}

describe('text raster refusal at the document commit boundary', () => {
  it.each(['create', 'replace'] as const)(
    'leaves the document and exact draft intact on %s and permits retry',
    async (mode) => {
      const { result, draft } = setup();
      let editingLayerId: string | undefined;
      let originalCanvas: TrackedCanvas | undefined;
      const originalPixel = [17, 29, 59, 255];
      if (mode === 'replace') {
        draft('Original');
        await act(async () => {
          result.current.layers.commitDirtyTool();
        });
        editingLayerId = result.current.store.activeLayerId!;
        expect(editingLayerId).toBeTruthy();
        [originalCanvas] = rasterCanvases();
        originalCanvas!.ctx.pixels.set(originalPixel, 4);
        act(() => {
          result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false });
        });
      }

      const pending = draft('Retry this draft', editingLayerId);
      const before = result.current.store.getCurrentState();
      const allocation = canvases.length;
      setCanvasFaults({ nullContextAt: allocation });
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});

      act(() => {
        if (mode === 'create') {
          expect(() => result.current.layers.commitDirtyTool()).toThrow(rasterError);
        } else {
          expect(result.current.layers.commitDirtyTool()).toBeNull();
          expect(report).toHaveBeenCalledWith(
            'Unable to render a replacement layer source',
            expect.objectContaining({ message: rasterError })
          );
        }
      });

      const refused = result.current.store.getCurrentState();
      expect(refused.layers).toBe(before.layers);
      expect(refused.history).toBe(before.history);
      expect(refused.historyIndex).toBe(before.historyIndex);
      expect(refused.hasUnsavedChanges).toBe(false);
      expect(result.current.tool.getToolArgs('text')).toBe(pending);
      expect(canvases[allocation]?.constructedAs).toEqual([50, 25]);
      expect(zeroings(canvases[allocation]!)).toBe('1w/1h');
      expect(rasterCanvases()).toEqual(originalCanvas ? [originalCanvas] : []);
      if (originalCanvas) expect(Array.from(originalCanvas.ctx.pixels.slice(4, 8))).toEqual(originalPixel);

      setCanvasFaults({});
      await act(async () => {
        result.current.layers.commitDirtyTool();
        result.current.layers.commitDirtyTool();
      });
      const landed = result.current.store.getCurrentState();
      expect(Object.keys(landed.layers)).toHaveLength(1);
      expect(landed.history).toHaveLength(before.history.length + 1);
      expect(landed.historyIndex).toBe(landed.history.length - 1);
      expect(landed.history.at(-1)?.actionName).toBe(
        mode === 'create' ? NEW_LAYER_ACTION : REPLACE_LAYER_SOURCE_ACTION
      );
      expect(landed.layers[editingLayerId ?? Object.keys(landed.layers)[0]!]!.source).toMatchObject({
        kind: 'tool',
        args: { text: 'Retry this draft' },
      });
      expect(landed.hasUnsavedChanges).toBe(true);
      expect(result.current.tool.getToolArgs('text')).toMatchObject({ text: '', rect: null });
      expect(rasterCanvases()).toHaveLength(mode === 'create' ? 1 : 2);
      expect(rasterCanvases().at(-1)?.ctx.recordedMarks).toContain('fillText');
      if (originalCanvas) expect(Array.from(originalCanvas.ctx.pixels.slice(4, 8))).toEqual(originalPixel);
    }
  );
});
