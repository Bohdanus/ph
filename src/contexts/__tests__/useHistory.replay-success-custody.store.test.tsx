/**
 * PEWORK-1911. A History replay makes rasters of its own. What the accepted document does not keep afterwards has to be
 * given back, when the replay succeeds as much as when it is refused: a step's output that a later step replaces, a
 * layer that Delete or Merge drops again, and the whole second replay a switch runs to compare against.
 *
 * Real store, History and processors over the software canvas of the pixel harness. The canvases counted are those made
 * while `replayHistory` was running; what the asset registry materialises for itself is its own cache. Each
 * schedule has one test of the accepted state and one of the custody, both over the same scenario.
 *
 * No scenario wraps a processor. Whether an output belongs to the step is told by the processor's identity (a built-in
 * one), and a wrapped one reads as borrowed, so faults and comparison runs are watched at allocation. The last test is
 * the other side of that rule: a canvas a wrapped processor keeps is not to be released.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { RasterFrameMismatchError } from '../raster-frame.ts';
import type { ToolArgs } from '../tool-types.ts';
import {
  bytesOf,
  DOC,
  docSnap,
  installCanvasGlobals,
  mount,
  redo,
  releaseAll,
  run,
  sameDoc,
  shownRaster,
  SoftCanvas,
  toggle,
  undo,
  type Hook,
} from './pixel-history.harness.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

const madeByReplay: SoftCanvas[] = [];
/** Allocations made while the comparison replay of a switch was running. */
let madeByComparison = 0;
/** The replay allocation, counted from 1, that is refused; 0 for none. */
let refusedAllocation = 0;
// A proxy rather than a subclass: the harness's own rasters have to stay instances of `OffscreenCanvas`.
const RecordingCanvas = new Proxy(SoftCanvas, {
  construct(target, args: [number, number]) {
    const stack = new Error().stack ?? '';
    const inReplay = stack.includes('replayHistory');
    if (inReplay && refusedAllocation > 0 && --refusedAllocation === 0) throw new Error('allocation refused');
    const canvas = new target(...args);
    if (inReplay) madeByReplay.push(canvas);
    if (stack.includes('lostWork')) madeByComparison += 1;
    return canvas;
  },
});
const { stackTraceLimit } = Error;

beforeEach(() => {
  // Deep enough for `replayHistory` to stay in the stack under a processor's own helpers.
  Error.stackTraceLimit = 50;
  installCanvasGlobals();
  vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
  madeByReplay.length = 0;
  madeByComparison = 0;
  refusedAllocation = 0;
});
afterEach(() => {
  Error.stackTraceLimit = stackTraceLimit;
  releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Every software canvas the document can still reach: layers, History sources, the lot. */
function canvasesIn(root: unknown) {
  const found = new Set<SoftCanvas>();
  const seen = new Set<object>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value instanceof SoftCanvas) {
      found.add(value);
      return;
    }
    if (value instanceof Node || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    const children = value instanceof Map || value instanceof Set ? [...value.values()] : Object.values(value);
    children.forEach(visit);
  };
  visit(root);
  return found;
}

/** Runs one History command and sorts out what became of the canvases. `releaseCanvas` sets both sides to 0. */
async function watch(hook: Hook, command: () => Promise<unknown>) {
  const first = madeByReplay.length;
  await command();
  const held = canvasesIn(hook.result.current.store);
  const created = madeByReplay.slice(first);
  return {
    created: created.length,
    leftBehind: created.filter((canvas) => !held.has(canvas) && canvas.width > 0).length,
    heldButReleased: [...held].filter((canvas) => canvas.width === 0 || canvas.height === 0).length,
  };
}

async function invert(hook: Hook) {
  await run(async () => {
    expect(
      await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: { toolName: 'invert' } as ToolArgs })
    ).toBe(true);
  });
}

/** What a scenario hands back: what became of the canvases, and the check of the accepted document. */
type Outcome = Awaited<ReturnType<typeof watch>> & { accepted: () => void };

const same = (hook: Hook, wanted: ReturnType<typeof docSnap>) => () => {
  expect(sameDoc(docSnap(hook), wanted)).toBeNull();
};

async function twoSteps(id: string): Promise<Outcome> {
  const hook = mount(id);
  await invert(hook);
  await invert(hook);
  const committed = docSnap(hook);
  await undo(hook);
  return { ...(await watch(hook, () => redo(hook))), accepted: same(hook, committed) };
}

async function removedLayer(id: string): Promise<Outcome> {
  const hook = mount(id);
  await invert(hook);
  await run(() => hook.result.current.layers.removeLayer('raster'));
  const committed = docSnap(hook);
  await undo(hook);
  return { ...(await watch(hook, () => redo(hook))), accepted: same(hook, committed) };
}

async function mergedLayers(id: string): Promise<Outcome> {
  const hook = mount(id);
  // Merge reads the composited DOM canvas, which the harness's `createImageBitmap` does not take.
  const fromCanvas = globalThis.createImageBitmap;
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas | HTMLCanvasElement) =>
    source instanceof SoftCanvas
      ? fromCanvas(source as never)
      : { width: DOC.width, height: DOC.height, pixels: new Uint8ClampedArray(DOC.width * DOC.height * 4), close() {} }
  );
  await run(() =>
    hook.result.current.layers.createBlankLayer({
      color: 'white',
      opacity: 1,
      pos: { x: 0, y: 0, width: 4, height: 4 },
    })
  );
  await invert(hook);
  await run(() => hook.result.current.layers.mergeAllLayers());
  expect(Object.keys(hook.result.current.store.layers)).toHaveLength(1);
  const committed = docSnap(hook);
  await undo(hook);
  return { ...(await watch(hook, () => redo(hook))), accepted: same(hook, committed) };
}

async function refusedSecondStep(id: string): Promise<Outcome> {
  const hook = mount(id);
  await invert(hook);
  await invert(hook);
  await undo(hook);
  const accepted = docSnap(hook);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // The first step's output is made; the second step's is refused.
  refusedAllocation = 2;
  const outcome = await watch(hook, () => redo(hook));
  expect(refusedAllocation).toBe(0);
  // Only the first step's output: the refusal really was the second step's.
  expect(outcome.created).toBe(1);
  return { ...outcome, accepted: same(hook, accepted) };
}

/** The paint of the replayed document fails, so the navigation is rolled back and what it made is dropped. */
async function failedPaint(id: string): Promise<Outcome> {
  const hook = mount(id);
  await invert(hook);
  await invert(hook);
  await undo(hook);
  const accepted = docSnap(hook);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  drawLayersToCanvas.mockReturnValueOnce(false);
  const outcome = await watch(hook, () => redo(hook));
  return { ...outcome, accepted: same(hook, accepted) };
}

const BASE = { x: 20, y: 10, w: 30, h: 20 };

const posOf = (hook: Hook) => ({ ...hook.result.current.store.layers.raster!.pos });

/** A selection move of one pixel to the left of the layer, which grows its raster by six columns. */
async function growLeft(hook: Hook) {
  const at = posOf(hook);
  const selection = createCommittedRectangleSelection({
    id: 's',
    rect: { x1: 20, y1: 10, x2: 21, y2: 11 },
    imageSize: DOC,
  })!;
  await run(() => hook.result.current.selection.commitSelection(selection, 'create'));
  // One pixel, at the layer's own (0, 0).
  const rasterMask = {
    ...encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!,
    x: 0,
    y: 0,
  };
  await run(async () => {
    await hook.result.current.layers.updateLayerByTool({
      id: 'raster',
      toolArgs: {
        toolName: 'reposition',
        selectionMove: {
          selectionId: 's',
          selection: { points: [], rasterMask, featherRadius: 0, antiAlias: false },
          delta: { x: -6, y: 0 },
          layerBounds: at,
          outlineOrigin: { x: 14, y: 10 },
        },
      } as ToolArgs,
    });
  });
  expect(posOf(hook)).toEqual({ x: 14, y: 10, width: 36, height: 20 });
  return hook.result.current.store.history.at(-1)!.id;
}

async function fillAt(hook: Hook, toolName: 'magic-eraser' | 'paint-bucket', x: number, y: number) {
  await run(async () => {
    expect(
      await hook.result.current.layers.updateLayerByTool({
        id: 'raster',
        toolArgs: {
          toolName,
          tolerance: 0,
          contiguous: true,
          alpha: 1,
          color: '#ff0000',
          pos: { x, y },
        } as ToolArgs,
      })
    ).toBe(true);
  });
}

/** Switching the growth off would leave a fill of the added pixels outside the layer: the switch is refused. */
async function refusedSwitch(id: string): Promise<Outcome> {
  const hook = mount(id, BASE);
  const grow = await growLeft(hook);
  await fillAt(hook, 'paint-bucket', 0, 0);
  const accepted = docSnap(hook);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const outcome = await watch(hook, () => toggle(hook, grow));
  expect(madeByComparison).toBeGreaterThan(0);
  expect(logged.mock.calls.flat().some((value) => value instanceof RasterFrameMismatchError)).toBe(true);
  return { ...outcome, accepted: same(hook, accepted) };
}

/** The later step erased transparent pixels, so it loses nothing: the comparison runs and the switch goes through. */
async function comparedSwitch(id: string): Promise<Outcome> {
  const hook = mount(id, BASE);
  const base = [...bytesOf(shownRaster(hook.result.current.store.layers.raster!))];
  const grow = await growLeft(hook);
  await fillAt(hook, 'magic-eraser', 1, 1);
  const outcome = await watch(hook, () => toggle(hook, grow));
  expect(madeByComparison).toBeGreaterThan(0);
  return {
    ...outcome,
    accepted: () => {
      expect(hook.result.current.store.history.find(({ id: entry }) => entry === grow)!.disabled).toBe(true);
      expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
      expect([...bytesOf(shownRaster(hook.result.current.store.layers.raster!))]).toEqual(base);
    },
  };
}

const schedules = [
  ['a step output that the next step replaces', twoSteps],
  ['a layer that the replay deletes again', removedLayer],
  ['layers that the replay merges away', mergedLayers],
  ['a replay refused at its second step', refusedSecondStep],
  ['a replay rolled back because its paint failed', failedPaint],
  ['a switch refused after its comparison', refusedSwitch],
  ['a switch accepted after its comparison', comparedSwitch],
] as const;

describe.each(schedules)('PEWORK-1911 custody: %s', (name, scenario) => {
  it('leaves the accepted document right and releases nothing that it holds', async () => {
    const outcome = await scenario(`custody-held-${name}`);

    expect(outcome.created).toBeGreaterThan(0);
    expect(outcome.heldButReleased).toBe(0);
    outcome.accepted();
  });

  it('gives back every canvas that the document does not keep', async () => {
    const outcome = await scenario(`custody-left-${name}`);

    expect(outcome.leftBehind).toBe(0);
  });
});

it('PEWORK-1911: a preview staged while the replay was painting keeps its canvas through the rollback', async () => {
  const hook = mount('custody-preview');
  await invert(hook);
  await invert(hook);
  await undo(hook);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let preview: { bitmap: { width: number } } | undefined;
  drawLayersToCanvas.mockImplementationOnce(() => {
    const { previewLayers, getCurrentState } = hook.result.current.store;
    // What a tool stages over a layer: no temporary raster, so the preview draws from the replayed bitmap.
    const layer = { ...getCurrentState().layers.raster!, tmpCanvas: null };
    previewLayers.current.raster = { layer };
    preview = layer as unknown as { bitmap: { width: number } };
    return false;
  });
  await redo(hook);

  expect(preview).toBeDefined();
  expect(preview!.bitmap.width).toBeGreaterThan(0);
});

it('PEWORK-1911 control: a replay of one step leaves no canvas behind', async () => {
  const hook = mount('custody-control');
  await invert(hook);
  await undo(hook);
  const outcome = await watch(hook, () => redo(hook));

  expect(outcome.created).toBeGreaterThan(0);
  expect(outcome.leftBehind).toBe(0);
  expect(outcome.heldButReleased).toBe(0);
});

it('PEWORK-1911 control: a canvas a processor keeps is not released when a later step replaces it', async () => {
  const hook = mount('custody-kept');
  await invert(hook);
  await invert(hook);
  await undo(hook);
  const real = toolProcessors.invert.imageProcessor;
  const kept = new OffscreenCanvas(6, 5) as unknown as SoftCanvas;
  let replayed = 0;
  vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((params) => {
    const step = real(params);
    return (args) => {
      if (!new Error().stack?.includes('replayHistory')) return step(args);
      replayed += 1;
      return replayed === 1 ? ([kept] as unknown as ReturnType<typeof step>) : step(args);
    };
  });
  await redo(hook);

  // Both steps ran, so the kept canvas was the second one's input and was replaced by its output.
  expect(replayed).toBe(2);
  expect([kept.width, kept.height]).toEqual([6, 5]);
});
