import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, type RefObject } from 'react';
import v8 from 'node:v8';
import vm from 'node:vm';

import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { composeDurableDocument } from '../../../contexts/durable-compositor.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { CloneStampToolArgs } from '../../../tools/cloneStamp.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Point, Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1302: how long a composite Clone Stamp stroke keeps what it read, over the real store, history and durable
 * replay. One stroke reads the document composite once and shares it between every preview and the commit; the next
 * stroke, after any edit, reads afresh; a stroke that ends any other way than a commit gives its pixels up and adds
 * no history. The doubles are the pointer mapping, the toolbar args and the pixel canvas.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: vi.fn() }) };
});

/** What each render of the processor was handed. Holds nothing alive: weak references and counters only. */
type Render = { holder: WeakRef<object> | null; pixelsHeld: boolean; composite: boolean };
const processor = vi.hoisted(() => ({ renders: [] as Render[] }));
vi.mock('../../../tools/cloneStamp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/cloneStamp.ts')>();
  return {
    ...actual,
    cloneStamp: (params: { documentReadback?: { pixels?: unknown }; documentSample?: { bitmap: object } }) => {
      processor.renders.push({
        holder: params.documentReadback ? new WeakRef(params.documentReadback) : null,
        pixelsHeld: params.documentReadback?.pixels !== undefined,
        composite: params.documentSample !== undefined,
      });
      return actual.cloneStamp(params as never);
    },
  };
});

/** How many times the document was composited for a sampling stroke. */
const composites = vi.hoisted(() => ({ built: 0 }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...args: Parameters<typeof actual.composeDocumentSample>) => {
      composites.built++;
      return actual.composeDocumentSample(...args);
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
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    (store.containerRef as { current: HTMLElement | null }).current ??= document.querySelector('.clone-area');
    probeRef.current = { store, layers, history };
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
  { name: 'target', pos: { x: 6, y: 1, width: 9, height: 8 }, colour: () => CLEAR },
  { name: 'green', pos: FULL, colour: (x, y) => (x < 4 && y < 5 ? GREEN : CLEAR) },
];
const ACTIVE = 3;
const SOURCE: Point = { x: 1, y: 2 };
const START: Point = { x: 10, y: 2 };
const MID: Point = { x: 11, y: 2 };
const END: Point = { x: 12, y: 2 };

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
    leave: (point: Point) => run(() => fireEvent.pointerLeave(area(), at(point))),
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
const pixel = (id: string, x: number, y: number) => {
  const { data, width } = rasterOf(id);
  const { pos } = now().store.layers[id]!;
  const offset = ((y - pos.y) * width + (x - pos.x)) * 4;
  return Array.from(data.slice(offset, offset + 4));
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
const documentWideReads = (reads: { mock: { calls: unknown[][] } }) =>
  reads.mock.calls.filter(([, , width, height]) => width === DOC.width && height === DOC.height).length;

const collectGarbage = async () => {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc') as () => void;
  for (let round = 0; round < 6; round++) {
    collect();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
};

let open: OpenDocument | null = null;
beforeEach(() => {
  processor.renders.length = 0;
  composites.built = 0;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a composite stroke and the pixels it holds', () => {
  it.each(['current-and-below', 'all-layers'] as const)(
    '%s: one document read and one composite for the whole stroke, a new one for the next',
    async (sample) => {
      open = await openDocument(sample);
      const reads = vi.spyOn(PixelContext.prototype, 'getImageData');

      await open.press(START);
      await open.move(MID);
      await open.move(END);
      await open.release(END);
      const first = [...processor.renders];
      const holders = new Set(first.map((entry) => entry.holder?.deref()));
      expect(first.length).toBeGreaterThanOrEqual(3);
      expect(holders.size).toBe(1);
      expect([...holders][0]).toBeDefined();
      // the first render fills the holder; every later render of the stroke finds it filled
      expect(first[0]!.pixelsHeld).toBe(false);
      expect(first.slice(1).every((entry) => entry.pixelsHeld)).toBe(true);
      expect(documentWideReads(reads)).toBe(1);
      // the composite itself is also built once for the stroke, not once per render
      expect(composites.built).toBe(1);

      processor.renders.length = 0;
      await open.stroke(START, MID);
      const second = [...processor.renders];
      expect(second[0]!.pixelsHeld).toBe(false);
      expect(second.some((entry) => holders.has(entry.holder?.deref()))).toBe(false);
      expect(documentWideReads(reads)).toBe(2);
      expect(composites.built).toBe(2);
    }
  );

  it('Current Layer hands the processor neither a holder nor a composite, and reads no document', async () => {
    open = await openDocument(undefined);
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');
    await open.stroke(START, MID, END);
    expect(processor.renders.length).toBeGreaterThan(0);
    expect(processor.renders.every((entry) => entry.holder === null && !entry.composite)).toBe(true);
    expect(documentWideReads(reads)).toBe(0);
  });

  it('a stroke after an edit reads the edited document, not the one the last stroke read', async () => {
    open = await openDocument('all-layers');
    const [, , , target, green] = open.ids as [string, string, string, string, string];
    await open.stroke(START, MID);
    expect(pixel(target, 10, 2)).toEqual(GREEN);
    // hide the layer the last stroke copied; the next one must see what lies under it
    await run(() => now().layers.toggleVisibility(green));
    processor.renders.length = 0;
    await open.stroke({ x: 10, y: 4 }, { x: 11, y: 4 });
    expect(processor.renders[0]!.pixelsHeld).toBe(false);
    expect(pixel(target, 10, 4)).toEqual(RED);
  });

  it.each(['leave', 'pointercancel', 'lostpointercapture', 'unmount', 'layer-switch', 'replace-document'] as const)(
    'a stroke abandoned by %s commits nothing, releases the gesture, and the next stroke reads afresh',
    async (route) => {
      open = await openDocument('all-layers');
      const [, red, , target, green] = open.ids as [string, string, string, string, string];
      const entries = now().store.history.length;
      await open.press(START);
      await open.move(MID);
      const abandoned = processor.renders.at(-1)!.holder?.deref();
      const nativeCancel = (type: string) =>
        run(() => {
          const event = new Event(type, { bubbles: true });
          Object.defineProperty(event, 'pointerId', { value: 1 });
          open!.area().dispatchEvent(event);
          // the real pointer hook releases the capture on these events; the pointer double does not
          pointer.active = null;
        });

      if (route === 'leave') await open.leave(MID);
      if (route === 'pointercancel' || route === 'lostpointercapture') await nativeCancel(route);
      if (route === 'unmount') open.view.unmount();
      if (route === 'layer-switch') await run(() => now().layers.setActiveLayer(red));
      if (route === 'replace-document')
        await run(() =>
          now().layers.createLayerFromBitmap(
            {
              bitmap: bitmapFrom(
                imageOf(
                  fill(DOC.width, DOC.height, () => BLUE),
                  DOC.width,
                  DOC.height
                )
              ),
              name: 'second photo',
              pos: FULL,
              isBedrock: true,
              size: DOC,
            } as never,
            true
          )
        );

      expect(isDocumentGestureOpen()).toBe(false);
      if (route === 'replace-document') {
        // a release after the document was replaced must not paint the new document
        await run(() => fireEvent.pointerUp(open!.area(), { button: 0, pointerId: 1, clientX: END.x, clientY: END.y }));
        expect(Object.values(now().store.layers).map((layer) => layer.name)).not.toContain('target');
        return;
      }
      if (route === 'unmount') {
        expect(now().store.history.length).toBe(entries);
        return;
      }
      expect(now().store.history.length).toBe(entries);

      if (route === 'layer-switch') await run(() => now().layers.setActiveLayer(target));
      await run(() => now().layers.toggleVisibility(green));
      processor.renders.length = 0;
      await open.stroke(START, MID);
      expect(processor.renders[0]!.holder?.deref()).not.toBe(abandoned);
      expect(processor.renders[0]!.pixelsHeld).toBe(false);
      // with the green layer hidden, All Layers sees the red band under it
      expect(pixel(target, 10, 2)).toEqual(RED);
    }
  );

  it.each([
    ['all-layers', undefined, GREEN],
    ['current-and-below', 'all-layers', RED],
    [undefined, 'all-layers', CLEAR],
  ] as const)(
    'pressed with Sample %s and switched to %s mid-stroke, the stroke keeps the pressed mode and replays the same',
    async (pressed, switchedTo, expected) => {
      open = await openDocument(pressed);
      const target = open.ids[ACTIVE]!;
      await open.press(START);
      await open.move(MID);
      open.rearm(switchedTo);
      await open.move(END);
      await open.release(END);

      const recorded = now().store.history.at(-1)!.args as unknown as Record<string, unknown>;
      expect(recorded.sample ?? undefined).toBe(pressed);
      expect(pixel(target, 10, 2)).toEqual(expected);
      expect(Array.from(await durablePixels(target))).toEqual(Array.from(rasterOf(target).data));
    }
  );

  it('history replay reads the composite once per composite entry and keeps no holder', async () => {
    open = await openDocument('all-layers');
    for (let index = 0; index < 3; index++) await open.stroke({ x: 9 + index, y: 3 }, { x: 10 + index, y: 3 });
    const last = now().store.history.length - 1;
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');

    await run(() => now().history.resetHistoryTo(0));
    processor.renders.length = 0;
    const before = documentWideReads(reads);
    await run(() => now().history.resetHistoryTo(last));

    expect(processor.renders.length).toBeGreaterThanOrEqual(3);
    expect(processor.renders.every((entry) => entry.holder === null)).toBe(true);
    expect(documentWideReads(reads) - before).toBe(processor.renders.length);
  });
});

// Whether the stroke's pixels are released is only visible to the collector. A page that holds a 4096 x 4096
// document must not keep 64 MB of read-back pixels until the next stroke starts.
describe('what a finished composite stroke leaves reachable', () => {
  it.each(['commit', 'leave'] as const)('the read-back pixels of a stroke ended by %s are garbage', async (end) => {
    open = await openDocument('all-layers');
    await open.press(START);
    await open.move(MID);
    await open.move(END);
    if (end === 'commit') await open.release(END);
    else await open.leave(END);
    const held = processor.renders.filter((entry) => entry.holder).map((entry) => entry.holder!);
    expect(held.length).toBeGreaterThanOrEqual(2);

    await collectGarbage();

    expect(held.map((holder) => holder.deref())).toEqual(held.map(() => undefined));
  });
});
