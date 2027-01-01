/**
 * PEWORK-297: a presentation promotion that lands while a history navigation is held must not close the bitmaps the
 * navigation would roll back to.
 *
 * Real provider, `useHistory`, `useLayers` and `useApp`; real durable compositor. A navigation is held only by the
 * compositor's own unresolved `createImageBitmap`. Faked: canvases (byte arrays), the two strokes' processor, and the
 * final draw, which reads every layer's bytes and so fails on a closed bitmap as a browser does.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../../hooks/useApp.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { BitmapSource } from '../general-types.ts';
import * as renderer from '../layer-renderer.ts';
import type { BlankLayerSource, Layer } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { pageView } from '../open-physical-scope.ts';

const size = { width: 3, height: 2 };
const frame = documentFrameFromSize(size);

class SoftCanvas {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const canvas = this;
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      clearRect() {
        canvas.data.fill(0);
      },
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: unknown) {
        canvas.data.set(bytesOf(source).slice(0, canvas.data.length));
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        width,
        height,
        data: canvas.data.slice(0, width * height * 4),
      }),
      putImageData(image: { data: Uint8ClampedArray }) {
        canvas.data.set(image.data.subarray(0, canvas.data.length));
      },
    };
  }
}

class SoftBitmap {
  closes = 0;
  readonly width: number;
  readonly height: number;
  private readonly pixels: Uint8ClampedArray;
  constructor(source: SoftCanvas) {
    this.width = source.width;
    this.height = source.height;
    this.pixels = source.data.slice();
  }
  get data() {
    if (this.closes) throw new DOMException('The image source is detached', 'InvalidStateError');
    return this.pixels;
  }
  close() {
    this.closes += 1;
  }
}

function bytesOf(source: unknown): number[] {
  return Array.from((source as SoftCanvas | SoftBitmap).data);
}

/** `createImageBitmap`, with every request made while `holding` parked until the test resolves it. */
function bitmapFactory() {
  const factory = { holding: false, minted: [] as SoftBitmap[], parked: [] as { source: unknown; go: () => void }[] };
  vi.stubGlobal('createImageBitmap', (source: SoftCanvas) => {
    const mint = () => {
      const bitmap = new SoftBitmap(source);
      factory.minted.push(bitmap);
      return bitmap;
    };
    if (!factory.holding) return Promise.resolve(mint());
    return new Promise((resolve) => {
      factory.parked.push({ source, go: () => resolve(mint()) });
    });
  });
  return factory;
}

let factory: ReturnType<typeof bitmapFactory>;
let drawAccepted: boolean;
let visible: number[] | null;
let strokeFails: boolean;
const opened: string[] = [];

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  factory = bitmapFactory();
  drawAccepted = true;
  visible = null;
  strokeFails = false;
  vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation((_canvas, layers) => {
    const painted = layers.flatMap((layer) => bytesOf(layer.tmpCanvas ?? layer.bitmap));
    if (drawAccepted) visible = painted;
    return drawAccepted;
  });
  // A stroke fills the layer with its own size value, so each accepted state has distinct bytes.
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation(() => (args: unknown) => {
    const canvas = new SoftCanvas(size.width, size.height);
    canvas.data.fill((args as { size: number }).size);
    if (strokeFails) throw new Error('injected failure after the stroke painted');
    return [canvas as unknown as OffscreenCanvas];
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const id of opened.splice(0)) getAssetRegistry().disposeDocument(id);
});

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

/**
 * A composition yields to the event loop after each layer (`materialization.ts`) and holds the page's one heavy slot until
 * it is done, so a single `settle()` does not always outlast it. An Undo pressed while the slot is taken is refused its own
 * composition, paints the fallback at once and leaves nothing pending to hold.
 */
const composed = () =>
  act(async () => {
    await vi.waitFor(() => expect(pageView().heavyHeld()).toBe(false));
  });

/** A composition reaches `createImageBitmap` only after those yields, so it parks when it does, not after one task. */
const parked = (requests: () => readonly unknown[] = () => factory.parked) =>
  vi.waitFor(() => expect(requests().length).toBeGreaterThan(0));

function mount() {
  const hook = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), history: useHistory(), app: useApp() };
    },
    { wrapper: StoreProvider }
  );
  const api = () => hook.result.current;
  const state = () => api().store.getCurrentState();
  return {
    api,
    state,
    unmount: hook.unmount,
    layer: () => state().layers.L,
    pending: () => api().store.hasPendingHistoryReplayPresentation(state().documentId, state().documentRevision),
    stroke: async (value: number) => {
      await act(async () => {
        const toolArgs = { toolName: 'brush', size: value } as unknown as ToolArgs;
        expect(await api().layers.updateLayerByTool({ id: state().activeLayerId!, toolArgs })).toBe(true);
      });
      await settle();
      // While the test itself holds a composition, the slot stays taken until the test resumes it.
      if (factory.parked.length === 0) await composed();
    },
  };
}

type Photo = ReturnType<typeof mount>;

/** Opens a document whose opening layer has a blank source: the kind whose navigation composes asynchronously. */
async function openComposed(documentId: string, layerIds = ['L']) {
  const photo = mount();
  opened.push(documentId);
  const layers: Record<string, Layer> = {};
  for (const layerId of layerIds) {
    const isBedrock = layerId === 'L';
    const place = isBedrock ? { size, isBedrock } : { pos: { ...frame }, isBedrock };
    const source = { kind: 'blank', color: '#ffffff', opacity: 1, ...place } as BlankLayerSource;
    layers[layerId] = createLayerSource({ layerId, layers, source });
  }
  act(() => {
    photo.api().store.canvasRef.current = document.createElement('canvas');
    photo.api().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'open',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'L',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'L', hasImage: true },
      },
    });
  });
  return photo;
}

const cachesOf = (layer: Layer) =>
  [layer.bitmap, layer.tmpCanvas].filter((cache): cache is BitmapSource => cache instanceof SoftBitmap);
const closesOf = (caches: readonly BitmapSource[]) => caches.map((cache) => (cache as unknown as SoftBitmap).closes);
const paint = (value: number) => new Array(size.width * size.height * 4).fill(value);

/** C (two strokes) accepted, then `holdUndo`. */
async function promoteWhileHeld(photo: Photo, promoted = true) {
  await photo.stroke(10);
  await photo.stroke(20);
  return holdUndo(photo, promoted, 10);
}

/**
 * Undo from the accepted state to B (whose layer L holds `value`), held in the compositor, then a tool switch. The switch
 * flushes layers and promotes B's replayed canvas; with `promoted` that bitmap lands before the navigation resumes.
 */
async function holdUndo(photo: Photo, promoted: boolean, value: number) {
  await composed();
  const accepted = photo.state();
  const rollbackCaches = cachesOf(photo.layer());
  expect(rollbackCaches.length).toBeGreaterThan(0);

  factory.holding = true;
  let navigation!: Promise<void>;
  await act(async () => {
    navigation = photo.api().history.undo();
  });
  await settle();
  await parked();
  expect(photo.pending()).toBe(true);
  expect(photo.state().historyIndex).toBe(accepted.historyIndex - 1);

  const replayed = photo.layer().tmpCanvas;
  expect(bytesOf(replayed)).toEqual(paint(value));
  if (promoted) {
    act(() => void photo.api().app.goToTool('zoom'));
    // One flush promotes every layer that carries a canvas, as one batch.
    const canvases = new Set<unknown>(Object.values(photo.state().layers).map(({ tmpCanvas }) => tmpCanvas));
    const requests = factory.parked.filter(({ source }) => canvases.has(source));
    expect(requests).toHaveLength(canvases.size);
    factory.parked = factory.parked.filter(({ source }) => !canvases.has(source));
    for (const { go } of requests) go();
    await settle();
    expect(photo.layer().bitmap).toBeInstanceOf(SoftBitmap);
    expect(photo.layer().tmpCanvas).toBeNull();
  }
  expect(photo.pending()).toBe(true);
  return {
    accepted,
    rollbackCaches,
    promotedCaches: cachesOf(photo.layer()),
    resume: async () => {
      factory.holding = false;
      await act(async () => {
        for (const { go } of factory.parked.splice(0)) go();
        await navigation;
      });
      await settle();
    },
  };
}

describe('a promotion published while an Undo is held', () => {
  it.each([true, false])('promotion %s: a refused draw rolls back to C with usable pixels', async (promoted) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed(`held-promotion-refused-${promoted}`);
    const { accepted, rollbackCaches, promotedCaches, resume } = await promoteWhileHeld(photo, promoted);
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));

    drawAccepted = false;
    await resume();
    expect(photo.pending()).toBe(false);
    expect(photo.state().historyIndex).toBe(accepted.historyIndex);
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(bytesOf(photo.layer().tmpCanvas ?? photo.layer().bitmap)).toEqual(paint(20));
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));
    expect(closesOf(promotedCaches)).toEqual(promotedCaches.map(() => 1));

    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('a refused draw restores every layer, not only the first, with usable pixels', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('held-promotion-two-layers', ['L', 'M']);
    await photo.stroke(10);
    await photo.stroke(20);
    act(() => void photo.api().app.goToTool('hand')); // promotes M as well, so both layers hold a closable bitmap
    await settle();
    const bitmapsOf = () => ['L', 'M'].map((id) => photo.state().layers[id].bitmap!);
    const rollback = bitmapsOf();
    expect(rollback.every((bitmap) => (bitmap as unknown) instanceof SoftBitmap)).toBe(true);
    expect(rollback[0]).not.toBe(rollback[1]);

    const { accepted, resume } = await holdUndo(photo, true, 10);
    const promoted = bitmapsOf();
    expect(promoted.some((bitmap) => rollback.includes(bitmap))).toBe(false); // both layers were replaced
    expect(closesOf(rollback)).toEqual([0, 0]);

    drawAccepted = false;
    await resume();
    expect(photo.pending()).toBe(false);
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(bitmapsOf().map(bytesOf)).toEqual([paint(20), paint(255)]);
    expect(closesOf(promoted)).toEqual([1, 1]);
    photo.unmount();
    expect(closesOf(rollback)).toEqual([1, 1]);
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('an accepted Undo closes the rollback bitmaps once, when it releases the anchor', async () => {
    const photo = await openComposed('held-promotion-accepted');
    const { rollbackCaches, resume } = await promoteWhileHeld(photo);
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));
    await resume();
    expect(photo.pending()).toBe(false);
    expect(visible).toEqual(paint(10));
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 1));
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('an edit that supersedes the held Undo closes them once, because nothing can roll back to them', async () => {
    const photo = await openComposed('held-promotion-superseded');
    const { rollbackCaches, resume } = await promoteWhileHeld(photo);
    factory.holding = false;
    await photo.stroke(30);
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 1));
    await resume();
    await composed(); // the stroke's composition was queued behind the held Undo and starts only now
    expect(photo.pending()).toBe(false);
    expect(bytesOf(photo.layer().tmpCanvas ?? photo.layer().bitmap)).toEqual(paint(30));
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });
});

describe('a newer Undo that fails after its first replayed stroke painted, over a held Undo with a promotion', () => {
  it('restores C exactly (pixels, layer set, cursor, redo row, saved flag) and fences the late B', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('held-promotion-newer-fails', ['L', 'M']);
    await photo.stroke(10);
    await photo.stroke(20);
    act(() => photo.api().layers.removeLayer('M'));
    await photo.stroke(30);
    await act(async () => {
      await photo.api().history.undo(); // C: cursor 3, layer M removed, one redo row
    });
    act(() => void photo.api().app.goToTool('hand')); // promotes C's canvas, so the scope owns its pixels
    act(() => photo.api().dispatch({ type: 'BATCH_UPDATES', payload: { hasUnsavedChanges: false } }));
    await settle();
    expect(photo.state()).toMatchObject({ historyIndex: 3, hasUnsavedChanges: false });
    expect(Object.keys(photo.state().layers)).toEqual(['L']);

    const { accepted, rollbackCaches, resume } = await holdUndo(photo, true, 20);
    expect(Object.keys(photo.state().layers).sort()).toEqual(['L', 'M']);
    visible = null;
    strokeFails = true;
    await act(async () => {
      await photo.api().history.undo();
    });
    strokeFails = false;

    const expectC = () => {
      const { layers, history, historyIndex, branchRevision, hasUnsavedChanges } = photo.state();
      expect(layers).toEqual(accepted.layers);
      expect(history).toEqual(accepted.history);
      expect([historyIndex, history.length, hasUnsavedChanges]).toEqual([3, 5, false]);
      expect(branchRevision).toBe(accepted.branchRevision);
      expect(bytesOf(photo.layer().bitmap)).toEqual(paint(20));
      expect(photo.pending()).toBe(false);
      expect(visible).toBeNull();
      expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));
    };
    expectC();
    await resume();
    expectC();
  });
});

/**
 * B is the opened photo with a promoted bitmap, C a rename whose background presentation is still composing and so holds
 * the page. Then Undo to B is accepted. `refusedFirst` puts a refused Undo before that.
 */
async function undoneWhileAppending(photo: Photo, refusedFirst: boolean) {
  act(() => void photo.api().app.goToTool('hand'));
  await settle();
  factory.holding = true;
  act(() => void photo.api().layers.updateLayer('L', { name: 'C' }, RENAME_LAYER_ACTION));
  // The request can take more than one task under load.
  await vi.waitFor(() => expect(factory.parked.length).toBeGreaterThan(0));
  const append = factory.parked.splice(0);
  factory.holding = false;
  if (refusedFirst) {
    drawAccepted = false;
    await act(async () => {
      await photo.api().history.undo();
    });
    expect(photo.state().historyIndex).toBe(1);
    drawAccepted = true;
  }
  await act(async () => {
    await photo.api().history.undo();
  });
  act(() => void photo.api().app.goToTool('eraser'));
  await settle();
  expect(photo.pending()).toBe(false);
  const accepted = photo.state();
  const rollbackCaches = cachesOf(photo.layer());
  expect(rollbackCaches.length).toBeGreaterThan(0);
  expect(pageView().heavyHeld()).toBe(true); // the append composition has not let go
  return {
    accepted,
    rollbackCaches,
    finishAppend: async () => {
      await act(async () => {
        for (const { go } of append) go();
      });
      await settle();
      await composed();
    },
  };
}

describe('a background append presentation still composing when a Redo is asked for', () => {
  it.each([false, true])(
    'after a refused Undo: %s, a refused draw rolls back to B with usable pixels, before and after it finishes',
    async (refused) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const photo = await openComposed(`held-append-${refused}`);
      const { accepted, rollbackCaches, finishAppend } = await undoneWhileAppending(photo, refused);

      factory.holding = true; // a composition asked for by the Redo would park here
      drawAccepted = false;
      await act(async () => {
        await photo.api().history.redo();
      });
      await settle();
      const expectB = () => {
        expect(photo.pending()).toBe(false);
        expect(photo.state().historyIndex).toBe(accepted.historyIndex);
        expect(photo.state().layers).toEqual(accepted.layers);
        expect(bytesOf(photo.layer().tmpCanvas ?? photo.layer().bitmap)).toEqual(paint(255));
        expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));
        expect(photo.state().durablePresentation.status).toBe('unpublished'); // the late append published nothing
      };
      // The Redo asks for no composition while the append holds the page, so there is nothing to hold it on.
      expect(factory.parked).toEqual([]);
      expectB();
      factory.holding = false;
      await finishAppend();
      expectB();
      photo.unmount();
      expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
    }
  );
});

describe('a document made by the New command', () => {
  it('ends the navigation before a bitmap request can resolve, so no promotion can land inside it', async () => {
    const photo = mount();
    await act(async () => {
      photo.api().app.setBlankImage({ size, color: '#ffffff', opacity: 1, name: 'New', isBedrock: true } as never);
    });
    opened.push(photo.state().documentId);
    await settle();
    await photo.stroke(10);
    await photo.stroke(20);
    factory.holding = true; // every bitmap request from here stays unresolved
    act(() => void photo.api().history.undo());
    await settle();
    expect(photo.pending()).toBe(false);
    expect(factory.parked).toEqual([]);
    expect(photo.state().historyIndex).toBe(1);
  });
});

/**
 * Added after an independent review of PEWORK-297. Real compositor and real (soft) bitmaps with a second navigation asked
 * for while one is composing: it asks for no composition and paints at once. Also the unmount leak check that the test
 * "newer Undo fails after its first replayed stroke painted" lacks. A publish that goes stale while a promotion landed
 * must draw the store's layers, not the replay's. A rejected createImageBitmap, which the card lists as not covered,
 * settles through the legacy fallback: accepted, nothing pending, every minted bitmap closed once.
 */
describe('PEWORK-297 review additions: a second navigation while one is composing', () => {
  /** Undo from the accepted state, held in the compositor; returns the parked requests and the navigation. */
  async function parkUndo(photo: Photo) {
    let navigation!: Promise<void>;
    const composes = !pageView().heavyHeld(); // behind a held composition, this Undo asks for no bitmap
    await act(async () => {
      navigation = photo.api().history.undo();
    });
    await settle();
    if (composes) await parked();
    return { navigation, requests: factory.parked.splice(0) };
  }
  const releaseAll = (requests: { go: () => void }[], navigation: Promise<void>) =>
    act(async () => {
      for (const { go } of requests) go();
      await navigation;
    });

  it('B parked, a newer Undo refused by the draw, then B completes late: C is restored with usable pixels, nothing leaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('pe297-review-two-parked-refused');
    await photo.stroke(10);
    await photo.stroke(20);
    const accepted = photo.state();
    const rollbackCaches = cachesOf(photo.layer());
    factory.holding = true;
    const b = await parkUndo(photo);
    expect(b.requests.length).toBeGreaterThan(0);
    // One composition at a time: the newer Undo asks for none and paints as it is asked, so the refusal is armed first.
    drawAccepted = false;
    visible = null;
    const a = await parkUndo(photo);
    expect(a.requests).toEqual([]);
    factory.holding = false;
    await act(async () => {
      await a.navigation;
    });
    await settle();
    expect(photo.state().historyIndex).toBe(accepted.historyIndex);
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(photo.pending()).toBe(false);
    expect(visible).toBeNull();
    expect(closesOf(rollbackCaches)).toEqual(rollbackCaches.map(() => 0));
    await releaseAll(b.requests, b.navigation); // the older one resumes late
    await settle();
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(photo.state().historyIndex).toBe(accepted.historyIndex);
    expect(visible).toBeNull();
    expect(bytesOf(photo.layer().tmpCanvas ?? photo.layer().bitmap)).toEqual(paint(20));
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('B parked, a newer Undo accepted, then B completes late: the newer pixels stay on screen, nothing leaks', async () => {
    const photo = await openComposed('pe297-review-two-parked-accepted');
    await photo.stroke(10);
    await photo.stroke(20);
    factory.holding = true;
    const b = await parkUndo(photo);
    const a = await parkUndo(photo);
    factory.holding = false;
    await releaseAll(a.requests, a.navigation);
    await settle();
    expect(photo.state().historyIndex).toBe(0);
    expect(visible).toEqual(paint(255));
    const shown = visible;
    await releaseAll(b.requests, b.navigation);
    await settle();
    expect(photo.state().historyIndex).toBe(0);
    expect(visible).toEqual(shown);
    expect(photo.pending()).toBe(false);
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('B accepted first, then a refused Undo: the rollback is B with its own pixels, nothing leaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('pe297-review-b-accepted-then-refused');
    await photo.stroke(10);
    await photo.stroke(20);
    await act(async () => {
      await photo.api().history.undo();
    });
    await settle();
    expect(visible).toEqual(paint(10));
    const accepted = photo.state();
    drawAccepted = false;
    visible = null;
    await act(async () => {
      await photo.api().history.undo();
    });
    await settle();
    expect(photo.state().historyIndex).toBe(accepted.historyIndex);
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(bytesOf(photo.layer().tmpCanvas ?? photo.layer().bitmap)).toEqual(paint(10));
    expect(photo.pending()).toBe(false);
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('a newer Undo that fails after provisional pixels, then the late B completes: every minted bitmap is closed once on unmount', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('pe297-review-newer-fails-no-leak', ['L', 'M']);
    await photo.stroke(10);
    await photo.stroke(20);
    act(() => photo.api().layers.removeLayer('M'));
    await photo.stroke(30);
    await act(async () => {
      await photo.api().history.undo();
    });
    act(() => void photo.api().app.goToTool('hand'));
    act(() => photo.api().dispatch({ type: 'BATCH_UPDATES', payload: { hasUnsavedChanges: false } }));
    await settle();
    const { accepted, resume } = await holdUndo(photo, true, 20);
    strokeFails = true;
    await act(async () => {
      await photo.api().history.undo();
    });
    strokeFails = false;
    expect(photo.state().layers).toEqual(accepted.layers);
    await resume();
    expect(photo.state().layers).toEqual(accepted.layers);
    expect(photo.pending()).toBe(false);
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it('a publish that goes stale while a promotion landed draws the store layers, not the replay layers', async () => {
    const photo = await openComposed('pe297-review-stale-after-promotion');
    await photo.stroke(10);
    await photo.stroke(20);
    const drawn: unknown[] = [];
    vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation((_canvas, layers) => {
      drawn.push(...layers.map((layer) => layer.bitmap ?? layer.tmpCanvas));
      visible = layers.flatMap((layer) => bytesOf(layer.tmpCanvas ?? layer.bitmap));
      return true;
    });
    const { resume } = await holdUndo(photo, true, 10); // B parked, its canvas promoted to a bitmap by the tool switch
    // The metadata batch a Save sends lands while the navigation composes: its durable projection goes stale.
    act(() => photo.api().dispatch({ type: 'BATCH_UPDATES', payload: { fileName: 'saved.png' } }));
    await resume();
    const store = photo.layer();
    expect(drawn).toEqual([store.bitmap ?? store.tmpCanvas]);
    expect(photo.state().historyIndex).toBe(1);
    expect(photo.pending()).toBe(false);
    expect(visible).toEqual(paint(10));
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });
  /** `createImageBitmap` whose parked requests can be rejected as well as resolved (the file's factory only resolves). */
  function rejectingBitmaps() {
    const requests: { source: unknown; ok: () => void; fail: (error: Error) => void }[] = [];
    vi.stubGlobal('createImageBitmap', (source: SoftCanvas) => {
      const mint = () => {
        const bitmap = new SoftBitmap(source);
        factory.minted.push(bitmap);
        return bitmap;
      };
      if (!factory.holding) return Promise.resolve(mint());
      return new Promise((resolve, reject) => {
        requests.push({ source, ok: () => resolve(mint()), fail: reject });
      });
    });
    return requests;
  }

  it('a rejected createImageBitmap settles through the legacy fallback: the Undo is painted and accepted, nothing leaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('pe297-review-rejected-bitmap');
    await photo.stroke(10);
    await photo.stroke(20);
    const requests = rejectingBitmaps();
    factory.holding = true;
    let navigation!: Promise<void>;
    await act(async () => {
      navigation = photo.api().history.undo();
    });
    await parked(() => requests);
    await act(async () => {
      for (const request of requests.splice(0)) request.fail(new Error('createImageBitmap rejected'));
      await navigation;
    });
    await settle();
    expect(photo.state().historyIndex).toBe(1);
    expect(photo.pending()).toBe(false);
    expect(visible).toEqual(paint(10));
    expect(photo.state().durablePresentation.status).toBe('legacy-fallback');
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });

  it("B parked, a newer Undo accepted, then B's bitmap request is rejected late: B changes nothing", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const photo = await openComposed('pe297-review-rejected-bitmap-newer');
    await photo.stroke(10);
    await photo.stroke(20);
    const requests = rejectingBitmaps();
    factory.holding = true;
    let b!: Promise<void>;
    await act(async () => {
      b = photo.api().history.undo();
    });
    await parked(() => requests);
    const bRequests = requests.splice(0);
    let a!: Promise<void>;
    await act(async () => {
      a = photo.api().history.undo();
    });
    await settle();
    expect(requests).toEqual([]); // the newer Undo asked for no bitmap: B holds the page
    factory.holding = false;
    await act(async () => {
      await a;
    });
    await settle();
    expect(photo.state().historyIndex).toBe(0);
    expect(photo.pending()).toBe(false);
    expect(visible).toEqual(paint(255));
    await act(async () => {
      for (const request of bRequests) request.fail(new Error('createImageBitmap rejected'));
      await b;
    });
    await settle();
    expect(photo.state().historyIndex).toBe(0);
    expect(visible).toEqual(paint(255));
    photo.unmount();
    expect(factory.minted.map(({ closes }) => closes)).toEqual(factory.minted.map(() => 1));
  });
});
