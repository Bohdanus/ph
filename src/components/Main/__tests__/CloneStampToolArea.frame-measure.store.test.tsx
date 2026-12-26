import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, type RefObject } from 'react';

import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useCommandStatus, clearCommandStatus } from '../../../hooks/command-status-store.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { CloneStampToolArgs } from '../../../tools/cloneStamp.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Point, Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * The size of the document a composite Clone Stamp stroke is measured by when the frame is fractional: as it is
 * composed, each side rounded up, so a frame the composite would not fit is refused before any canvas is built and one
 * it fits is not. Over the real store; the doubles are the pointer mapping, the toolbar args, the sampling budget and
 * the pixel canvas.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: vi.fn() }) };
});

const processor = vi.hoisted(() => ({ renders: 0 }));
vi.mock('../../../tools/cloneStamp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/cloneStamp.ts')>();
  return {
    ...actual,
    cloneStamp: (params: never) => {
      processor.renders++;
      return actual.cloneStamp(params);
    },
  };
});

/** The sampling budget, in pixels: the real function's rule with a limit the test can lower. */
const budget = vi.hoisted(() => ({ maxPixels: Number.POSITIVE_INFINITY, asked: [] as Array<[number, number]> }));
vi.mock('../../../util/selection-mask.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../util/selection-mask.ts')>();
  return {
    ...actual,
    isRasterSelectionSizeWithinBudget: (width: number, height: number) => {
      budget.asked.push([width, height]);
      return width * height <= budget.maxPixels && actual.isRasterSelectionSizeWithinBudget(width, height);
    },
  };
});

const pointer = vi.hoisted(() => ({ active: null as number | null }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointer.active !== null) return false;
      pointer.active = event.pointerId;
      return true;
    },
    isPointerMoveValid: () => pointer.active !== null,
    isPointerUpValid: () => {
      const owned = pointer.active !== null;
      pointer.active = null;
      return owned;
    },
    releasePointer: () => {
      pointer.active = null;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: { current: false },
  }),
}));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    (store.containerRef as { current: HTMLElement | null }).current ??= document.querySelector('.clone-area');
    probeRef.current = { store, dispatch, layers, history, status };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });
const NO_OVERLAY = { current: null } as RefObject<CanvasRenderingContext2D | null>;

const DOC = { width: 16, height: 10 };
const FULL: Pos = { x: 0, y: 0, ...DOC };
const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

const fill = (width: number, height: number, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  return data;
};
const imageOf = (data: Uint8ClampedArray, width: number, height: number) =>
  ({ data, width, height, colorSpace: 'srgb' }) as unknown as ImageData;

/** Bottom to top: white bedrock, a red band, a hidden blue band, the active layer (smaller than the page), a green band. */
const LAYERS: Array<{ name: string; pos: Pos; colour: (x: number, y: number) => number[]; visible?: boolean }> = [
  { name: 'Background', pos: FULL, colour: () => WHITE },
  { name: 'red', pos: FULL, colour: (x) => (x < 4 ? RED : CLEAR) },
  { name: 'blue', pos: FULL, colour: (x) => (x < 4 ? BLUE : CLEAR), visible: false },
  { name: 'target', pos: FULL, colour: () => CLEAR },
  { name: 'green', pos: FULL, colour: (x, y) => (x < 4 && y < 5 ? GREEN : CLEAR) },
];
const ACTIVE = 3;
const SOURCE: Point = { x: 1, y: 2 };
const START: Point = { x: 10, y: 2 };
const MID: Point = { x: 11, y: 2 };

const argsFor = (sample: CloneStampToolArgs['sample']): CloneStampToolArgs => ({
  ...structuredClone(defaultSettings['clone-stamp']),
  size: 3,
  hardness: 100,
  alpha: 1,
  flow: 100,
  aligned: false,
  source: SOURCE,
  ...(sample ? { sample } : {}),
});

async function openDocument(sample: CloneStampToolArgs['sample']) {
  toolState.toolArgs = argsFor(sample);
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <CloneStampToolArea className="clone-area" overlayCtxRef={NO_OVERLAY} />
    </StoreProvider>
  );
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  const ids: string[] = [];
  for (const [index, layer] of LAYERS.entries()) {
    await run(() =>
      now().layers.createLayerFromBitmap(
        {
          bitmap: bitmapFrom(
            imageOf(fill(layer.pos.width, layer.pos.height, layer.colour), layer.pos.width, layer.pos.height)
          ),
          name: layer.name,
          pos: layer.pos,
          isBedrock: index === 0,
          ...(index === 0 ? { size: DOC } : {}),
        } as never,
        index === 0
      )
    );
    ids.push(now().store.activeLayerId!);
    if (layer.visible === false) await run(() => now().layers.toggleVisibility(ids[index]!));
  }
  await run(() => now().layers.setActiveLayer(ids[ACTIVE]!));
  const area = () => view.container.querySelector('.clone-area') as HTMLDivElement;
  const at = (point: Point) => ({ button: 0, pointerId: 1, clientX: point.x, clientY: point.y });
  return {
    ids,
    view,
    area,
    press: (point: Point) => run(() => fireEvent.pointerDown(area(), at(point))),
    move: (point: Point) => run(() => fireEvent.pointerMove(area(), at(point))),
    release: (point: Point) => run(() => fireEvent.pointerUp(area(), at(point))),
    pressWith: (button: number, point: Point) => run(() => fireEvent.pointerDown(area(), { ...at(point), button })),
    stroke: async (...points: Point[]) => {
      await run(() => fireEvent.pointerDown(area(), at(points[0]!)));
      for (const point of points.slice(1)) await run(() => fireEvent.pointerMove(area(), at(point)));
      await run(() => fireEvent.pointerUp(area(), at(points.at(-1)!)));
    },
    rearm: (next: CloneStampToolArgs['sample']) => {
      toolState.toolArgs = argsFor(next);
      view.rerender(tree());
    },
  };
}
type OpenDocument = Awaited<ReturnType<typeof openDocument>>;

let open: OpenDocument | null = null;
beforeEach(() => {
  processor.renders = 0;
  budget.maxPixels = Number.POSITIVE_INFINITY;
  budget.asked.length = 0;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  open?.view.unmount();
  open = null;
  pointer.active = null;
  resetDocumentGestures();
  clearCommandStatus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const OVER_LIMIT = 'This document is too large to sample other layers. Set Sample to Current Layer.';

describe('the sampling budget of a fractional document frame', () => {
  it.each(['current-and-below', 'all-layers'] as const)(
    'Sample %s: a 15.5 by 9.25 frame is 16 by 10 as composed, so 160 pixels fit and 159 do not',
    async (sample) => {
      open = await openDocument(sample);
      act(() =>
        now().dispatch({ type: 'BATCH_UPDATES', payload: { documentFrame: { x: 0, y: 0, width: 15.5, height: 9.25 } } })
      );
      const entries = now().store.history.length;

      budget.maxPixels = 160;
      await open.stroke(START, MID);
      expect(budget.asked).toContainEqual([16, 10]);
      expect(now().status).toBeNull();
      expect(now().store.history.length).toBe(entries + 1);

      budget.maxPixels = 159;
      budget.asked.length = 0;
      const created = vi.spyOn(globalThis, 'OffscreenCanvas');
      await open.stroke({ x: 10, y: 4 }, { x: 11, y: 4 });

      expect(budget.asked).toContainEqual([16, 10]);
      expect(now().status?.refusal).toEqual({ code: 'over-pixel-limit', message: OVER_LIMIT });
      expect(created).not.toHaveBeenCalled();
      expect(now().store.history.length).toBe(entries + 1);
    }
  );
});
