import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, type RefObject } from 'react';

import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useCommandStatus, clearCommandStatus } from '../../../hooks/command-status-store.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { composeDurableDocument } from '../../../contexts/durable-compositor.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { CloneStampToolArgs } from '../../../tools/cloneStamp.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../../util/selection-mask.ts';
import type { Point, Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1302: when a composite Clone Stamp stroke is refused, over the real store, history and durable replay.
 * A layer carrying a transform cannot have other layers copied onto it, and a document past the sampling budget
 * cannot be composited; both say why, start nothing and leave Current Layer working. Only a press with the main
 * button decides it. The doubles are the pointer mapping, the toolbar args, the sampling budget and the pixel canvas.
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
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    (store.containerRef as { current: HTMLElement | null }).current ??= document.querySelector('.clone-area');
    probeRef.current = { store, layers, history, status };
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

const rasterOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
};
const durablePixels = async (id: string) => {
  const { durableDocument, documentId } = now().store;
  const composite = await composeDurableDocument(replayDurableDocument(durableDocument!), {
    documentId,
    baselineAssetGeneration: getAssetRegistry().getDocumentGeneration(documentId),
    operationSetRevision: durableDocument!.durableRevision,
    assetRegistry: getAssetRegistry(),
  });
  const data = new Uint8ClampedArray(readPixelSource(composite.layers[id]!.bitmap)!.data);
  composite.release();
  return data;
};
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

const TRANSFORMS: Array<[string, Record<string, unknown>]> = [
  ['mirrorH', { mirrorH: true }],
  ['mirrorV', { mirrorV: true }],
  ['rotate 90', { rotate: 90 }],
  ['rotate 17', { rotate: 17 }],
  ['skewX', { skewX: 12 }],
  ['skewY', { skewY: 9 }],
  ['resizeX 150', { resizeX: 150 }],
  ['resizeY 60', { resizeY: 60 }],
  ['mirrorH, rotate 33 and resizeX 120', { mirrorH: true, rotate: 33, resizeX: 120 }],
];
const transform = (id: string, patch: Record<string, unknown>) =>
  run(() => now().layers.updateLayerByTool({ id, toolArgs: { ...defaultSettings.transform, ...patch } as never }));
const MESSAGE = 'Clone Stamp cannot sample other layers onto a transformed layer. Set Sample to Current Layer.';
const OVER_LIMIT = 'This document is too large to sample other layers. Set Sample to Current Layer.';

describe('a transformed active layer', () => {
  it.each(
    TRANSFORMS.flatMap(([name, patch]) =>
      (['current-and-below', 'all-layers'] as const).map((sample) => [name, patch, sample] as const)
    )
  )(
    '%s, Sample %s: refused with the reason, nothing started, Current Layer still paints',
    async (_name, patch, sample) => {
      open = await openDocument(sample);
      const target = open.ids[ACTIVE]!;
      await transform(target, patch);
      expect(
        now().store.layers[target]!.operations.some(({ kind, enabled }) => kind === 'affine-transform' && enabled)
      ).toBe(true);
      const entries = now().store.history.length;
      const before = Array.from(rasterOf(target).data);
      const position = JSON.stringify(now().store.layers[target]!.pos);

      await open.stroke(START, MID);

      expect(now().status?.refusal).toEqual({ code: 'transformed-layer', message: MESSAGE });
      expect(now().store.history.length).toBe(entries);
      expect(processor.renders).toBe(0);
      expect(isDocumentGestureOpen()).toBe(false);
      expect(JSON.stringify(now().store.layers[target]!.pos)).toBe(position);
      expect(Array.from(rasterOf(target).data)).toEqual(before);

      // Current Layer is not refused, and the next accepted press clears the message
      open.rearm('current-layer');
      await open.stroke(START, MID);
      expect(now().status).toBeNull();
      expect(now().store.history.length).toBe(entries + 1);
    }
  );

  it.each([undefined, 'current-layer'] as const)(
    'is never refused for Current Layer (Sample %s), even over the budget',
    async (sample) => {
      open = await openDocument(sample);
      const target = open.ids[ACTIVE]!;
      await transform(target, { rotate: 33 });
      budget.maxPixels = 0;
      const entries = now().store.history.length;
      await open.stroke(START, MID);
      expect(now().status).toBeNull();
      expect(now().store.history.length).toBe(entries + 1);
      expect(budget.asked).toEqual([]);
    }
  );

  it('a right-button press on a transformed layer starts nothing and reports nothing', async () => {
    open = await openDocument('all-layers');
    await transform(open.ids[ACTIVE]!, { mirrorH: true });
    await open.pressWith(2, START);
    expect(now().status).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(processor.renders).toBe(0);
  });

  it.each(['current-and-below', 'all-layers'] as const)(
    'a transformed layer below the active one is not refused, and the stroke replays the same (Sample %s)',
    async (sample) => {
      open = await openDocument(sample);
      const [, red, , target] = open.ids as [string, string, string, string];
      await transform(red, { mirrorH: true });
      const entries = now().store.history.length;

      await open.stroke(START, MID);

      expect(now().status).toBeNull();
      expect(now().store.history.length).toBe(entries + 1);
      const live = Array.from(rasterOf(target).data);
      expect(Array.from(await durablePixels(target))).toEqual(live);
      await run(() => now().history.undo());
      await run(() => now().history.redo());
      expect(Array.from(rasterOf(target).data)).toEqual(live);
    }
  );
});

describe('the sampling budget', () => {
  it('is asked about the document size, width and height, and the real limit is a pixel count', async () => {
    const limit = MAX_RASTER_SELECTION_PIXELS;
    const side = Math.sqrt(limit);
    expect(Number.isInteger(side)).toBe(true);
    const { isRasterSelectionSizeWithinBudget: real } = await vi.importActual<
      typeof import('../../../util/selection-mask.ts')
    >('../../../util/selection-mask.ts');
    expect([
      real(side, side),
      real(side + 1, side),
      real(side, side + 1),
      real(limit, 1),
      real(limit + 1, 1),
      real(1, limit + 1),
    ]).toEqual([true, false, false, true, false, false]);

    open = await openDocument('all-layers');
    await open.press(START);
    await open.release(START);
    expect(budget.asked).toContainEqual([DOC.width, DOC.height]);
  });

  it.each(['current-and-below', 'all-layers'] as const)(
    'Sample %s: exactly at the limit is accepted, one pixel over is refused with the reason and nothing is composited',
    async (sample) => {
      open = await openDocument(sample);
      const entries = now().store.history.length;

      budget.maxPixels = DOC.width * DOC.height;
      await open.stroke(START, MID);
      expect(now().status).toBeNull();
      expect(now().store.history.length).toBe(entries + 1);

      budget.maxPixels = DOC.width * DOC.height - 1;
      const rendersBefore = processor.renders;
      const created = vi.spyOn(globalThis, 'OffscreenCanvas');
      await open.stroke({ x: 10, y: 4 }, { x: 11, y: 4 });

      expect(now().status?.refusal).toEqual({ code: 'over-pixel-limit', message: OVER_LIMIT });
      expect(now().store.history.length).toBe(entries + 1);
      expect(processor.renders).toBe(rendersBefore);
      expect(created).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    }
  );

  it('a transformed layer is reported as transformed even when the document is also over the limit', async () => {
    open = await openDocument('all-layers');
    await transform(open.ids[ACTIVE]!, { mirrorH: true });
    budget.maxPixels = 0;
    await open.stroke(START, MID);
    expect(now().status?.refusal.code).toBe('transformed-layer');
  });
});
