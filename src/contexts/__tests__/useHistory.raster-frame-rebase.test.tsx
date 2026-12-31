/**
 * A raster step records coordinates in the raster the layer had then. Switching an earlier History step off (or on) can
 * give the layer a raster with another origin, size or scale by the time the step replays (PEWORK-2027). The step must
 * then land at the same place in the document, or the switch must be refused with nothing changed.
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
  mount,
  redo,
  releaseAll,
  run,
  sameDoc,
  shownRaster,
  toggle,
  undo,
  type Hook,
} from './pixel-history.harness.ts';
import { RasterFrameMismatchError } from '../raster-frame.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

beforeEach(() => installCanvasGlobals());
afterEach(() => {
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
  await toggle(hook, entry);
  const after = accepted(hook);
  expect(after.history).toBe(before.history);
  expect(after.historyIndex).toBe(before.historyIndex);
  expect(after.layers).toBe(before.layers);
  expect(after.selections).toBe(before.selections);
  expect(shownPixels(hook)).toEqual(pixels);
  // Refused because the step would not fit, not because something else failed on the way.
  const causes = logged.mock.calls.flat().map((value) => (value as { cause?: unknown } | null)?.cause);
  expect(causes.some((cause) => cause instanceof RasterFrameMismatchError)).toBe(true);
}

describe('a switch that would cut or misplace a later edit is refused (PEWORK-2027)', () => {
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

  it.each([
    { name: 'evenly', width: 60, height: 40 },
    { name: 'on one axis', width: 60, height: 20 },
  ])('refuses to switch off a resize that scaled the raster $name under a point edit', async ({ width, height }) => {
    const hook = mount(`rebase-refuse-resize-${width}-${height}`, BASE);
    const resize = await commit(hook, { toolName: 'reposition', resize: { x: 20, y: 10, width, height } });
    await commit(hook, fill('magic-eraser', 40, 10));
    await expectRefused(hook, resize);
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

  it('refuses to switch a growth off under an edit made after a later resize', async () => {
    const hook = mount('rebase-growth-then-resize', BASE);
    const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
    await commit(hook, { toolName: 'reposition', resize: { x: 14, y: 10, width: 72, height: 40 } });
    await commit(hook, fill('magic-eraser', 54, 20));
    await expectRefused(hook, grow);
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

  it('refuses to switch off an Image Size under a point edit', async () => {
    const hook = mount('rebase-refuse-image-size', BASE);
    await run(() => {
      hook.result.current.layers.applyImageSize({ width: 120, height: 120 }, 'nearest');
    });
    const imageSize = hook.result.current.store.history.at(-1)!.id;
    await commit(hook, fill('magic-eraser', 42, 20));
    await expectRefused(hook, imageSize);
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

it('keeps an edit made after Image Size in place when the growth before both is switched off', async () => {
  const id = 'rebase-growth-image-size';
  const hook = mount(id, BASE);
  const grow = await selectionMove(hook, { x: 20, y: 10 }, { x: -6, y: 0 });
  await resample(hook, 120, 120);
  expect(posOf(hook)).toEqual({ x: 28, y: 20, width: 72, height: 40 });
  await commit(hook, fill('magic-eraser', 54, 20));
  const erased = '82,40';
  expect(shownPixels(hook).has(erased)).toBe(false);
  await toggle(hook, grow);
  expect(posOf(hook)).toEqual({ x: 40, y: 20, width: 60, height: 40 });
  const shown = shownPixels(hook);
  // Image Size alone turns each base pixel into a block of four; the erase takes the block at (82, 40).
  expect(shown.size).toBe(BASE.w * BASE.h * 4 - 4);
  expect([erased, '83,40', '82,41', '83,41'].filter((at) => shown.has(at))).toEqual([]);
  expect(await durableDifference(hook, id)).toEqual([]);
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
