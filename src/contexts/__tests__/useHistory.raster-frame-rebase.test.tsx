/**
 * A raster step records coordinates in the raster the layer had then. Switching off (or on) an earlier History step that
 * grew the layer gives that raster another origin by the time the step replays (PEWORK-2027). The step must then land at
 * the same place in the document; a switch that would leave its whole work outside the layer is refused. After any other
 * change of the raster the step replays on its recorded coordinates.
 *
 * Real store, History and processors over the harness's software canvas. The expected pixels are written out from the
 * base raster's formula, not read back from a replay.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import type { ToolArgs } from '../tool-types.ts';
import {
  DOC,
  docSnap,
  durableDifference,
  installCanvasGlobals,
  installPaintStubs,
  mount,
  perform,
  redo,
  releaseAll,
  run,
  sameDoc,
  seedTimeline,
  setDensity,
  shownRaster,
  toggle,
  topLayerId,
  undo,
  type Hook,
} from './pixel-history.harness.ts';
import { RasterFrameMismatchError } from '../raster-frame.ts';
import { pageView } from '../open-physical-scope.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

beforeEach(() => installCanvasGlobals());
afterEach(() => {
  setDensity(1);
  releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BASE = { x: 20, y: 10, w: 30, h: 20 };

type Pixels = Map<string, string>;

/** The document pixels of the untouched layer with its top-left at `origin`. */
function basePixels(origin: { x: number; y: number } = BASE): Pixels {
  const out: Pixels = new Map();
  for (let j = 0; j < BASE.h; j++)
    for (let i = 0; i < BASE.w; i++)
      out.set(`${origin.x + i},${origin.y + j}`, `${10 + ((j * BASE.w + i) % 200)},20,30,255`);
  return out;
}

/** The layer's visible pixels by document coordinate. */
function shownPixels(hook: Hook): Pixels {
  const layer = hook.result.current.store.layers.raster!;
  const raster = shownRaster(layer);
  const bytes = raster.data ?? (raster as unknown as { pixels: Uint8ClampedArray }).pixels;
  const out: Pixels = new Map();
  for (let j = 0; j < raster.height; j++)
    for (let i = 0; i < raster.width; i++) {
      const at = (j * raster.width + i) * 4;
      if (bytes[at + 3] === 0) continue;
      out.set(`${layer.pos.x + i},${layer.pos.y + j}`, bytes.slice(at, at + 4).join());
    }
  return out;
}

const posOf = (hook: Hook) => ({ ...hook.result.current.store.layers.raster!.pos });

async function commit(hook: Hook, args: unknown) {
  let ok = false;
  await run(async () => {
    ok = await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: args as ToolArgs });
  });
  expect(ok).toBe(true);
  return hook.result.current.store.history.at(-1)!.id;
}

const pixelMask = (x: number, y: number) => ({
  points: [],
  rasterMask: { ...encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!, x, y },
  featherRadius: 0,
  antiAlias: false,
});

/** Selects the one document pixel at (x, y) through History, as a marquee does. */
async function select(hook: Hook, id: string, x: number, y: number) {
  const selection = createCommittedRectangleSelection({
    id,
    rect: { x1: x, y1: y, x2: x + 1, y2: y + 1 },
    imageSize: DOC,
  })!;
  await run(() => hook.result.current.selection.commitSelection(selection, 'create'));
}

/** Moves the one pixel at document `from` by `delta`, recorded as the Move tool records it. */
async function selectionMove(hook: Hook, from: { x: number; y: number }, delta: { x: number; y: number }, id = 's') {
  const at = posOf(hook);
  await select(hook, id, from.x, from.y);
  return commit(hook, {
    toolName: 'reposition',
    selectionMove: {
      selectionId: id,
      selection: pixelMask(from.x - at.x, from.y - at.y),
      delta,
      layerBounds: at,
      outlineOrigin: { x: from.x + delta.x, y: from.y + delta.y },
    },
  });
}

const fill = (toolName: 'magic-eraser' | 'paint-bucket', x: number, y: number) => ({
  toolName,
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#ff0000',
  pos: { x, y },
});

/** A later step at document (41, 20), with what it does there. `at` is that point in the raster the step is made on. */
const laterSteps = [
  {
    name: 'magic eraser',
    perform: (hook: Hook, at: { x: number; y: number }) => commit(hook, fill('magic-eraser', at.x, at.y)),
    expected: (pixels: Pixels) => pixels.delete('41,20'),
  },
  {
    name: 'paint bucket',
    perform: (hook: Hook, at: { x: number; y: number }) => commit(hook, fill('paint-bucket', at.x, at.y)),
    expected: (pixels: Pixels) => pixels.set('41,20', '255,0,0,255'),
  },
  {
    name: 'invert through a selection mask',
    perform: (hook: Hook, at: { x: number; y: number }) =>
      commit(hook, { toolName: 'invert', selection: pixelMask(at.x, at.y) }),
    // Base red at local (21, 10) is 10 + (321 % 200) = 131.
    expected: (pixels: Pixels) => pixels.set('41,20', `${255 - 131},235,225,255`),
  },
  {
    name: 'clone stamp dab',
    perform: (hook: Hook, at: { x: number; y: number }) =>
      commit(hook, {
        toolName: 'clone-stamp',
        size: 1,
        hardness: 100,
        alpha: 1,
        aligned: false,
        source: { x: at.x - 5, y: at.y + 3 },
        points: [at],
      }),
    expected: (pixels: Pixels) => pixels.set('41,20', pixels.get('36,23')!),
  },
  {
    name: 'second selection move',
    perform: (hook: Hook) => selectionMove(hook, { x: 41, y: 20 }, { x: 0, y: 2 }, 't'),
    expected: (pixels: Pixels) => {
      pixels.set('41,22', pixels.get('41,20')!);
      pixels.delete('41,20');
    },
  },
] as const;

/** The document point (41, 20) in the layer's raster as it now stands. */
const localTarget = (hook: Hook) => ({ x: 41 - posOf(hook).x, y: 20 - posOf(hook).y });

/** Step A: a selection move that grows the raster on one side. */
const growths = [
  { side: 'left', from: { x: 20, y: 10 }, delta: { x: -6, y: 0 }, grown: { x: 14, y: 10, width: 36, height: 20 } },
  { side: 'top', from: { x: 20, y: 10 }, delta: { x: 0, y: -4 }, grown: { x: 20, y: 6, width: 30, height: 24 } },
] as const;

describe.each(growths)('switching off an earlier move that grew the layer on the $side (PEWORK-2027)', (growth) => {
  it.each(laterSteps)('keeps a later $name where it was made', async (later) => {
    const id = `rebase-${growth.side}-${later.name}`;
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, growth.from, growth.delta);
    expect(posOf(hook)).toEqual(growth.grown);
    await later.perform(hook, localTarget(hook));
    const live = docSnap(hook);
    const livePixels = shownPixels(hook);
    const liveOutline = hook.result.current.store.selections.map(({ pos }) => ({ ...pos }));

    await toggle(hook, grow);
    const without = basePixels();
    later.expected(without);
    expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
    expect(shownPixels(hook)).toEqual(without);
    expect(await durableDifference(hook, id)).toEqual([]);

    await toggle(hook, grow);
    expect(sameDoc(docSnap(hook), live)).toBeNull();
    expect(shownPixels(hook)).toEqual(livePixels);
    expect(hook.result.current.store.selections.map(({ pos }) => ({ ...pos }))).toEqual(liveOutline);
    await undo(hook);
    await redo(hook);
    expect(sameDoc(docSnap(hook), live)).toBeNull();
    expect(await durableDifference(hook, id)).toEqual([]);
  });

  it.each(laterSteps)('keeps a $name made while the growth was off, once it is back on', async (later) => {
    const id = `rebase-on-${growth.side}-${later.name}`;
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, growth.from, growth.delta);
    await toggle(hook, grow);
    await later.perform(hook, localTarget(hook));
    await toggle(hook, grow);

    const expected = basePixels();
    expected.delete(`${growth.from.x},${growth.from.y}`);
    expected.set(`${growth.from.x + growth.delta.x},${growth.from.y + growth.delta.y}`, '10,20,30,255');
    later.expected(expected);
    expect(posOf(hook)).toEqual(growth.grown);
    expect(shownPixels(hook)).toEqual(expected);
    expect(await durableDifference(hook, id)).toEqual([]);
  });
});

it('keeps a later patch on the same document pixels, patch source included', async () => {
  const id = 'rebase-patch';
  const hook = mount(id, BASE);
  const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
  const untouched = shownPixels(hook);
  await commit(hook, {
    toolName: 'patch',
    sourceRect: { x: 27, y: 10, width: 3, height: 3 },
    // The base ramp wraps between rows 6 and 7 here, so the donor's shape differs from the patched area's.
    donorPoint: { x: 19, y: 5 },
    diffusion: 0,
  });
  const changed = [...shownPixels(hook)].filter(([at, pixel]) => untouched.get(at) !== pixel);
  expect(changed.length).toBeGreaterThan(0);

  await toggle(hook, grow);
  const expected = basePixels();
  for (const [at, pixel] of changed) expected.set(at, pixel);
  expect(shownPixels(hook)).toEqual(expected);
  expect(await durableDifference(hook, id)).toEqual([]);
});

it('control: switching off a whole-layer move still carries a later edit with the layer', async () => {
  const id = 'rebase-whole-move';
  const hook = mount(id, BASE);
  const move = await commit(hook, { toolName: 'reposition', move: { x: 27, y: 15 } });
  await commit(hook, fill('magic-eraser', 21, 10));
  await toggle(hook, move);
  const expected = basePixels();
  expected.delete('41,20');
  expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
  expect(shownPixels(hook)).toEqual(expected);
  expect(await durableDifference(hook, id)).toEqual([]);
});

it('carries a later edit with a whole-layer move made between the growth and the edit', async () => {
  const id = 'rebase-growth-then-move';
  const hook = mount(id, BASE);
  const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
  await commit(hook, { toolName: 'reposition', move: { x: 17, y: 15 } });
  // Grown layer at (17, 15): local (27, 10) is the base pixel (21, 10).
  await commit(hook, fill('magic-eraser', 27, 10));
  await toggle(hook, grow);
  const expected = basePixels({ x: 17, y: 15 });
  expected.delete('38,25');
  expect(posOf(hook)).toEqual({ x: 17, y: 15, width: 30, height: 20 });
  expect(shownPixels(hook)).toEqual(expected);
  expect(await durableDifference(hook, id)).toEqual([]);
});

/** Everything a refused switch has to leave as it was. */
const accepted = (hook: Hook) => {
  const { history, historyIndex, branchRevision, layers, selections } = hook.result.current.store;
  return { history, historyIndex, branchRevision, layers, selections };
};

async function expectRefused(hook: Hook, entry: string) {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const before = accepted(hook);
  const pixels = shownPixels(hook);
  const { durableDocument, durableStatus } = hook.result.current.store.getCurrentState();
  expect(durableStatus).toBe('current');
  expect(durableDocument).not.toBeNull();
  await toggle(hook, entry);
  const after = accepted(hook);
  expect(after.history).toBe(before.history);
  expect(after.historyIndex).toBe(before.historyIndex);
  expect(after.layers).toBe(before.layers);
  expect(after.selections).toBe(before.selections);
  expect(shownPixels(hook)).toEqual(pixels);
  // Nothing was published, so the accepted durable document is still the current one.
  expect(hook.result.current.store.getCurrentState().durableStatus).toBe(durableStatus);
  expect(hook.result.current.store.getCurrentState().durableDocument).toBe(durableDocument);
  // Refused because the step would not fit, not because something else failed on the way.
  expect(logged.mock.calls.flat().some((value) => value instanceof RasterFrameMismatchError)).toBe(true);
}

/** Fails the pixel comparison that `caller` asks for, and no other canvas work. */
function failComparison(caller: string, fault: 'no 2D context' | 'a failed readback') {
  const failed = vi.fn();
  const real = OffscreenCanvas.prototype.getContext as (this: OffscreenCanvas, ...args: unknown[]) => unknown;
  vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (
    this: OffscreenCanvas,
    ...args: unknown[]
  ) {
    const stack = new Error().stack ?? '';
    if (!stack.includes('changesWithin') || !stack.includes(caller)) return real.apply(this, args) as never;
    failed();
    if (fault === 'no 2D context') return null;
    const readback = () => {
      throw new RangeError('Out of memory at ImageData creation');
    };
    return { clearRect: () => undefined, drawImage: () => undefined, getImageData: readback } as never;
  } as never);
  return failed;
}

describe('a switch that leaves the whole of a later edit outside the layer is refused (PEWORK-2027)', () => {
  it('refuses when the later edit is in the pixels the growth added', async () => {
    const hook = mount('rebase-refuse-grown', BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, fill('paint-bucket', 0, 0));
    await expectRefused(hook, grow);
  });

  it('refuses when a growth to the right is switched off under an edit out there', async () => {
    const hook = mount('rebase-refuse-right', BASE);
    const grow = await selectionMove(hook, { x: 49, y: 10 }, { x: 6, y: 0 });
    expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 36, height: 20 });
    await commit(hook, fill('paint-bucket', 35, 0));
    await expectRefused(hook, grow);
  });

  it.each(
    (['isIdleOnSmallerRaster', 'worksOnlyOutside'] as const).flatMap((caller) =>
      (['no 2D context', 'a failed readback'] as const).map((fault) => ({ caller, fault }))
    )
  )('refuses when $caller meets $fault', async ({ caller, fault }) => {
    const hook = mount(`rebase-unchecked-${caller}-${fault}`, BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, fill('paint-bucket', 0, 0));
    const failed = failComparison(caller, fault);
    await expectRefused(hook, grow);
    expect(failed).toHaveBeenCalled();
  });

  it('accepts the same switch under an edit inside the old bounds', async () => {
    const id = 'rebase-accept-right';
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, { x: 49, y: 10 }, { x: 6, y: 0 });
    await commit(hook, fill('magic-eraser', 21, 10));
    await toggle(hook, grow);
    const expected = basePixels();
    expected.delete('41,20');
    expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
    expect(shownPixels(hook)).toEqual(expected);
    expect(await durableDifference(hook, id)).toEqual([]);
  });

  it('switches a resize off under an edit that still lands, leaving it on the same layer pixel', async () => {
    const id = 'rebase-resize-inside';
    const hook = mount(id, BASE);
    const resize = await commit(hook, { toolName: 'reposition', resize: { x: 20, y: 10, width: 60, height: 40 } });
    await commit(hook, fill('magic-eraser', 10, 5));
    await toggle(hook, resize);
    const expected = basePixels();
    expected.delete('30,15');
    expect(shownPixels(hook)).toEqual(expected);
    expect(await durableDifference(hook, id)).toEqual([]);
  });

  it('control: a later step over the whole layer does not stop the resize being switched off', async () => {
    const hook = mount('rebase-resize-whole-layer', BASE);
    const resize = await commit(hook, { toolName: 'reposition', resize: { x: 20, y: 10, width: 60, height: 40 } });
    await commit(hook, { toolName: 'invert' });
    await toggle(hook, resize);
    const expected: Pixels = new Map(
      [...basePixels()].map(([at, pixel]) => {
        const [r, g, b] = pixel.split(',').map(Number);
        return [at, `${255 - r!},${255 - g!},${255 - b!},255`];
      })
    );
    expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
    expect(shownPixels(hook)).toEqual(expected);
  });
});

async function resample(hook: Hook, width: number, height: number) {
  await run(() => {
    hook.result.current.layers.applyImageSize({ width, height }, 'nearest');
  });
  return hook.result.current.store.history.at(-1)!.id;
}

it('replays an unchanged timeline of resizes, Image Size and a growth as it was made', async () => {
  const id = 'rebase-unchanged';
  const hook = mount(id, BASE);
  await commit(hook, { toolName: 'reposition', resize: { x: 20, y: 10, width: 40, height: 20 } });
  await commit(hook, fill('magic-eraser', 30, 5));
  await selectionMove(hook, { x: 20, y: 10 }, { x: -3, y: -2 });
  await commit(hook, { toolName: 'reposition', resize: { x: 17, y: 8, width: 43, height: 22 } });
  await commit(hook, fill('paint-bucket', 35, 12));
  await resample(hook, 120, 120);
  await commit(hook, fill('magic-eraser', 50, 20));
  const live = docSnap(hook);
  const pixels = shownPixels(hook);
  expect(await durableDifference(hook, id)).toEqual([]);
  await undo(hook);
  await redo(hook);
  expect(sameDoc(docSnap(hook), live)).toBeNull();
  expect(shownPixels(hook)).toEqual(pixels);
});

it('grows a later selection move from the recorded raster, as it grows any other', async () => {
  const id = 'rebase-windowed-growth';
  const hook = mount(id, BASE);
  const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
  await selectionMove(hook, { x: 41, y: 29 }, { x: 0, y: 3 }, 't');
  expect(posOf(hook)).toEqual({ x: 14, y: 10, width: 36, height: 23 });
  await toggle(hook, grow);
  const expected = basePixels();
  expected.set('41,32', expected.get('41,29')!);
  expected.delete('41,29');
  expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 23 });
  expect(shownPixels(hook)).toEqual(expected);
  expect(await durableDifference(hook, id)).toEqual([]);
});

/** Fills everything but the moved pixels' leavings, whatever its color, from the pixel at (x, y). */
const fillAll = (x: number, y: number) => ({ ...fill('paint-bucket', x, y), tolerance: 255, contiguous: false });

const allRed = (): Pixels => new Map([...basePixels().keys()].map((at) => [at, '255,0,0,255']));

const isDisabled = (hook: Hook, id: string) =>
  Boolean(hook.result.current.store.history.find((item) => item.id === id)!.disabled);

describe('a switch that is not refused (PEWORK-2027)', () => {
  it('clips a fill of the whole layer that crossed the edge', async () => {
    const id = 'rebase-clip-fill';
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, fillAll(20, 10));
    expect(shownPixels(hook).get('14,10')).toBe('255,0,0,255');
    await toggle(hook, grow);
    expect(posOf(hook)).toEqual({ x: 20, y: 10, width: 30, height: 20 });
    expect(shownPixels(hook)).toEqual(allRed());
    expect(await durableDifference(hook, id)).toEqual([]);
  });

  it('clips a gradient that crossed the edge and keeps the rest where it was', async () => {
    const id = 'rebase-clip-gradient';
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, {
      toolName: 'gradient',
      type: 'linear',
      from: { x: 0, y: 0 },
      to: { x: 36, y: 0 },
      colorA: '#000000',
      colorB: '#ffffff',
      alpha: 1,
    });
    const live = shownPixels(hook);
    await toggle(hook, grow);
    const shown = shownPixels(hook);
    expect(shown.size).toBe(BASE.w * BASE.h);
    expect([...shown].filter(([at, pixel]) => live.get(at) !== pixel)).toEqual([]);
    expect(await durableDifference(hook, id)).toEqual([]);
  });

  it('accepts a fill repeated over its own work, which changed nothing when it was made', async () => {
    const hook = mount('rebase-repeat', BASE);
    const grow = await selectionMove(hook, { x: 49, y: 10 }, { x: 6, y: 0 });
    await commit(hook, fillAll(0, 0));
    await commit(hook, fillAll(35, 0));
    await toggle(hook, grow);
    expect(isDisabled(hook, grow)).toBe(true);
    expect(shownPixels(hook)).toEqual(allRed());
  });

  it('accepts a click in the added pixels that changed nothing when it was made', async () => {
    const hook = mount('rebase-idle-click', BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    // The moved pixel already has this color.
    await commit(hook, { ...fill('paint-bucket', 0, 0), color: '#0a141e' });
    await toggle(hook, grow);
    expect(isDisabled(hook, grow)).toBe(true);
    expect(shownPixels(hook)).toEqual(basePixels());
  });

  it('accepts a fill from the added pixels whose work reached into the layer', async () => {
    const hook = mount('rebase-reaches-in', BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    // The transparent strip and the hole the moved pixel left; neither is there without the growth.
    await commit(hook, fill('paint-bucket', 1, 1));
    expect(shownPixels(hook).get('20,10')).toBe('255,0,0,255');
    await toggle(hook, grow);
    expect(isDisabled(hook, grow)).toBe(true);
    expect(shownPixels(hook)).toEqual(basePixels());
  });

  it('never stops a redo, nor a later switch of a step that is not to blame', async () => {
    const id = 'rebase-redo';
    const hook = mount(id, BASE);
    const erase = await commit(hook, fill('magic-eraser', 5, 5));
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, fill('paint-bucket', 0, 0));
    const tip = hook.result.current.store.historyIndex;
    await undo(hook);
    await toggle(hook, grow);
    expect(isDisabled(hook, grow)).toBe(true);
    await redo(hook);
    expect(hook.result.current.store.historyIndex).toBe(tip);
    const erased = basePixels();
    erased.delete('25,15');
    expect(shownPixels(hook)).toEqual(erased);
    expect(await durableDifference(hook, id)).toEqual([]);

    await toggle(hook, erase);
    expect(shownPixels(hook)).toEqual(basePixels());
  });
});

type Step = (hook: Hook) => Promise<unknown>;

const act =
  (spec: Parameters<typeof perform>[1]): Step =>
  (hook) =>
    perform(hook, spec);
const edit =
  (args: unknown): Step =>
  (hook) =>
    run(() => hook.result.current.layers.updateLayerByTool({ id: topLayerId(hook), toolArgs: args as ToolArgs }));
/** Moves the top left corner of the layer out by `dx`, which grows it on the left. */
const growLeft =
  (id: string, dx = -6): Step =>
  async (hook) => {
    await perform(hook, { k: 'select', id, fx1: 0, fy1: 0, fx2: 0.1, fy2: 0.1, feather: 0 });
    await perform(hook, { k: 'selmove', dx, dy: 0 });
  };

/**
 * Cases where growth is not all that differs, or the layer keeps a finer raster. The step then replays on its recorded
 * coordinates, exactly as one recorded before steps carried their raster.
 */
const unmapped: { name: string; density?: number; before?: Step[]; off: Step; after: Step[] }[] = [
  {
    name: 'a flip after the growth',
    off: growLeft('g'),
    after: [act({ k: 'flip' }), edit(fill('magic-eraser', 4, 9))],
  },
  {
    name: 'a rotated crop after the growth',
    off: growLeft('g'),
    after: [act({ k: 'crop', angle: 90, inset: 2 }), edit(fill('magic-eraser', 9, 9))],
  },
  {
    name: 'a flip after the growth and more growth after it',
    off: growLeft('g'),
    after: [act({ k: 'flip' }), growLeft('h', -4), edit(fill('magic-eraser', 9, 9))],
  },
  {
    name: 'a flip after the second of two growths',
    before: [growLeft('a', -3)],
    off: growLeft('g'),
    after: [act({ k: 'flip' }), edit(fill('magic-eraser', 9, 9))],
  },
  {
    name: 'a resize after the second of two growths',
    before: [growLeft('a', -3)],
    off: growLeft('g'),
    after: [act({ k: 'resize', x: 5, y: 5, w: 50, h: 40 }), edit(fill('magic-eraser', 14, 9))],
  },
  {
    name: 'Image Size and a growth that only happens without the first',
    off: growLeft('g'),
    after: [
      act({ k: 'imageSize', w: 90, h: 90 }),
      act({ k: 'select', id: 'h', fx1: 0, fy1: 0.5, fx2: 0.1, fy2: 0.6, feather: 0 }),
      act({ k: 'selmove', dx: -4, dy: 0 }),
      edit(fill('magic-eraser', 14, 9)),
    ],
  },
  {
    name: 'a taper after the growth',
    off: growLeft('g'),
    after: [edit({ toolName: 'transform', trapezoid: 20 }), edit(fill('magic-eraser', 15, 9))],
  },
  {
    name: 'a resize after the growth',
    off: growLeft('g'),
    after: [act({ k: 'resize', x: 5, y: 5, w: 50, h: 40 }), edit(fill('magic-eraser', 14, 9))],
  },
  {
    name: 'Image Size after the growth',
    off: growLeft('g'),
    after: [act({ k: 'imageSize', w: 90, h: 90 }), edit(fill('magic-eraser', 14, 9))],
  },
  {
    name: 'a rotated crop switched off before a fill',
    off: act({ k: 'crop', angle: 90, inset: 2 }),
    after: [edit(fillAll(25, 5))],
  },
  {
    name: 'a resize switched off under an edit outside the smaller layer',
    off: act({ k: 'resize', x: 0, y: 0, w: 60, h: 40 }),
    after: [edit(fill('magic-eraser', 50, 30)), edit(fill('magic-eraser', 50, 30))],
  },
  {
    name: 'a layer with a finer raster than its size',
    density: 2,
    before: [act({ k: 'newDraw', x: 10, y: 8, w: 20, h: 12 })],
    off: growLeft('g'),
    after: [
      edit({
        toolName: 'gradient',
        type: 'linear',
        from: { x: 4, y: 0 },
        to: { x: 20, y: 0 },
        colorA: '#000000',
        colorB: '#ffffff',
        alpha: 1,
      }),
    ],
  },
];

it.each(unmapped)('replays a later step on its recorded coordinates: $name (PEWORK-2027)', async (scenario) => {
  const { density = 1, before = [], off, after } = scenario;
  setDensity(density);
  // The software canvas cannot run the shape renderer that makes the finer raster.
  if (density > 1) installPaintStubs();
  const id = `rebase-unmapped-${scenario.name}`;
  const hook = mount(id, BASE);
  for (const step of before) await step(hook);
  await off(hook);
  const switched = hook.result.current.store.history.at(-1)!.id;
  for (const step of after) await step(hook);
  await toggle(hook, switched);
  expect(isDisabled(hook, switched)).toBe(true);
  expect(await durableDifference(hook, id)).toEqual([]);
  const got = docSnap(hook);

  // Without the recorded rasters there is nothing to follow: the same history replays the args as they are.
  const { history, historyIndex } = hook.result.current.store;
  const plain = history.map(({ rasterFrame: _, ...item }) => item);
  seedTimeline(hook, plain, historyIndex);
  await run(() => hook.result.current.history.resetHistoryTo(historyIndex));
  expect(hook.result.current.store.history.some((item) => item.rasterFrame)).toBe(false);
  expect(sameDoc(got, docSnap(hook))).toBeNull();
});

it('follows a growth made after a flip, on a layer that had grown before it (PEWORK-2027)', async () => {
  const id = 'rebase-growth-after-flip';
  const hook = mount(id, BASE);
  await growLeft('g')(hook);
  // The flip stays an operation until the next raster edit, so these pixels are still unflipped, over x 14 to 49.
  const unflipped = shownPixels(hook);
  await perform(hook, { k: 'flip' });
  await growLeft('h', -4)(hook);
  const grow = hook.result.current.store.history.at(-1)!.id;
  expect(posOf(hook)).toEqual({ x: 10, y: 10, width: 40, height: 20 });
  await commit(hook, fill('magic-eraser', 9, 9));
  await toggle(hook, grow);
  const expected: Pixels = new Map(
    [...unflipped].map(([at, pixel]) => {
      const [x, y] = at.split(',').map(Number);
      return [`${63 - x!},${y}`, pixel];
    })
  );
  expect(expected.delete('19,19')).toBe(true);
  expect(posOf(hook)).toEqual({ x: 14, y: 10, width: 36, height: 20 });
  expect(shownPixels(hook)).toEqual(expected);
  expect(await durableDifference(hook, id)).toEqual([]);
});

/** The size of every raster the paint replay makes: a replay that never starts leaves this empty. */
function watchPaintReplays() {
  const processor = toolProcessors['paint-bucket'];
  const actual = processor.imageProcessor;
  const made: Array<[number, number]> = [];
  vi.spyOn(processor, 'imageProcessor').mockImplementation((params) => {
    const process = actual(params);
    return (args) => {
      const result = process(args);
      made.push([result[0].width, result[0].height]);
      return result;
    };
  });
  return made;
}

// PEWORK-2036, OPEN DEFECT: a switch replays the paint before anything asks whether another producer holds the page,
// and one that is allowed is taken while it does. Drop `.fails` as the repair lands.
describe('a switch asked for while another producer holds the page (PEWORK-2036)', () => {
  /** A growth to the right under a later edit out in the new pixels (refused) or in the old ones (allowed). */
  async function arrange(id: string, later: 'outside' | 'inside') {
    const hook = mount(id, BASE);
    const grow = await selectionMove(hook, { x: 49, y: 10 }, { x: 6, y: 0 });
    await commit(hook, fill('paint-bucket', later === 'outside' ? 35 : 1, 0));
    const replays = watchPaintReplays();
    const release = pageView().holdHeavy('independent held producer');
    if (!release) throw new Error('the fixture was not admitted');
    return { hook, grow, replays, release };
  }

  async function switchWhileHeld(hook: Hook, entry: string, release: () => void) {
    try {
      await toggle(hook, entry);
    } finally {
      release();
    }
  }

  it('leaves the document alone when the switch is refused anyway', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { hook, grow, release } = await arrange('held-refused-state', 'outside');
    const before = accepted(hook);
    const pixels = shownPixels(hook);
    await switchWhileHeld(hook, grow, release);
    expect(accepted(hook).history).toBe(before.history);
    expect(accepted(hook).layers).toBe(before.layers);
    expect(shownPixels(hook)).toEqual(pixels);
  });

  it.fails('starts no paint replay for it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { hook, grow, replays, release } = await arrange('held-refused-replay', 'outside');
    await switchWhileHeld(hook, grow, release);
    expect(replays).toEqual([]);
  });

  it('replays, and refuses for its own reason, once the page is free', async () => {
    const { hook, grow, replays, release } = await arrange('free-refused', 'outside');
    release();
    await expectRefused(hook, grow);
    expect(replays.length).toBeGreaterThan(0);
  });

  it.fails('does not switch an allowed step off while the page is held', async () => {
    const { hook, grow, release } = await arrange('held-allowed', 'inside');
    const before = accepted(hook);
    await switchWhileHeld(hook, grow, release);
    expect(accepted(hook).history).toBe(before.history);
  });

  it('switches that step off once the page is free', async () => {
    const { hook, grow, replays, release } = await arrange('free-allowed', 'inside');
    release();
    await toggle(hook, grow);
    expect(isDisabled(hook, grow)).toBe(true);
    expect(replays.length).toBeGreaterThan(0);
  });
});
