/**
 * A seeded model of the retained-affine replay contract, run through the real provider (Move-tool resize,
 * Transform, History row toggles, undo, redo), with an independent oracle written from the contract and not
 * from the production code:
 *
 * - a replay is refused exactly when the transform's output area at the size the replay rebuilds exceeds the
 *   cap (the cap is lowered to 300 pixels so inputs stay small, the guard code is the real one);
 * - a refusal keeps every observable of the last accepted state and names the entry that failed, which can
 *   lie before the row the navigation was aiming at;
 * - an accepted replay presents the expected bounds and the expected bytes, computed here by sampling the
 *   original backing at output pixel centres;
 * - retained transforms compose in the order they were committed, from a layer that may sit away from the
 *   document origin, and the area guard has no slack either way.
 *
 * Heavier seed counts can be requested with REV_BE_AFFINE_SEEDS.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getLayerPresentationBounds } from '../affine-transform.ts';
import { stageProcessorInput } from '../presentation-evaluator.ts';
import { retireCanvas } from '../retire-canvas.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';

vi.mock('../../util/raster-limits.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/raster-limits.ts')>()),
  MAX_AFFINE_PIXELS: 300,
}));

const CAP = 300;

function pattern(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([index, 255 - index, index * 3, 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

type Origin = { x: number; y: number };

/** A photo of `width` x `height` at `origin`, shrunk to a `shrunk` x `shrunk` square with the Move tool. */
async function shrunkPhoto(width: number, height: number, shrunk: number, origin: Origin = { x: 0, y: 0 }) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: pattern(width, height), name: 'photo', pos: { ...origin, width, height }, isBedrock: false },
      true
    );
  });
  const id = result.current.store.activeLayerId!;
  const commit = (toolArgs: ToolArgs) =>
    act(async () => {
      expect(result.current.layers.tempUpdateLayer({ id, toolArgs })).toBe(true);
      result.current.layers.commitDirtyTool();
    });
  await commit({ toolName: 'reposition', resize: { ...origin, width: shrunk, height: shrunk } } as ToolArgs);
  return { result, id, commit };
}

type Scale = { resizeX: number; resizeY: number };

const transformArgs = (overrides: Partial<Record<string, number>>) =>
  ({
    toolName: 'transform',
    rotate: 0,
    skewX: 0,
    skewY: 0,
    trapezoid: 0,
    resizeX: 100,
    resizeY: 100,
    ...overrides,
  }) as ToolArgs;

async function scaledPhoto(width: number, height: number, shrunk: number, scale: Scale, origin?: Origin) {
  const photo = await shrunkPhoto(width, height, shrunk, origin);
  await photo.commit(transformArgs(scale));
  expect(photo.result.current.store.history).toHaveLength(3);
  return photo;
}

type Harness = Awaited<ReturnType<typeof shrunkPhoto>>;

/** Everything a user can tell about the document: cursor, row switches, geometry, operations and pixels. */
function accepted({ result, id }: Harness) {
  const { documentId, history, historyIndex, layers, totalSize, documentFrame, hasUnsavedChanges, branchRevision } =
    result.current.store;
  const layer = layers[id]!;
  const pixels = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return {
    documentId,
    historyIndex,
    rows: history.map((entry) => entry.id),
    disabled: history.map((entry) => Boolean(entry.disabled)),
    totalSize,
    documentFrame,
    hasUnsavedChanges,
    branchRevision,
    pos: layer.pos,
    presented: getLayerPresentationBounds(layer),
    operations: layer.operations.map((operation) => ({ ...operation, id: undefined })),
    pixels: { width: pixels.width, height: pixels.height, data: Array.from(pixels.data) },
  };
}

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const toggle = ({ result }: Harness, index: number) =>
  run(() => result.current.history.toggleDisabled(result.current.store.history[index]!.id));

/** What the presentation evaluator stages for the layer: its bounds and its pixels. */
function presentation({ result, id }: Harness) {
  const layer = result.current.store.layers[id]!;
  const bitmap = layer.tmpCanvas ?? layer.bitmap;
  if (!bitmap) throw new Error('Expected the replayed raster to have a bitmap');
  const staged = stageProcessorInput(layer, bitmap);
  try {
    return { bounds: staged.bounds, width: staged.bitmap.width, pixels: readPixelSource(staged.bitmap)!.data };
  } finally {
    if (staged.bitmap !== bitmap && 'getContext' in staged.bitmap) retireCanvas(staged.bitmap);
  }
}

/** The photo's own bytes, from the contract: pixel i is [i, 255 - i, 3i, 255]. */
function photoBytes(width: number, height: number) {
  const data: number[] = [];
  for (let index = 0; index < width * height; index += 1)
    data.push(index & 255, (255 - index) & 255, (index * 3) & 255, 255);
  return data;
}

/**
 * The source columns an output column may legitimately take: the one at its centre. A centre that lands exactly on
 * a pixel edge is a tie, and either neighbour is a correct answer (the matrix arithmetic decides it).
 */
function sourceIndexes(sourceSize: number, outSize: number, index: number) {
  const numerator = (2 * index + 1) * sourceSize;
  const denominator = 2 * outSize;
  const nearest = Math.floor(numerator / denominator);
  return numerator % denominator === 0 && nearest > 0 ? [nearest - 1, nearest] : [nearest];
}

/**
 * The presented raster from the contract: the backing photo, scaled by the retained transform on top of the
 * Move-tool size, sampled nearest-neighbour at output pixel centres. `acceptable` lists the photo pixels an
 * output pixel may show.
 */
function expectedPresented(
  backing: { width: number; height: number },
  logical: { width: number; height: number },
  scale: Scale | null
) {
  const outWidth = (logical.width * (scale?.resizeX ?? 100)) / 100;
  const outHeight = (logical.height * (scale?.resizeY ?? 100)) / 100;
  const acceptable = (x: number, y: number) =>
    sourceIndexes(backing.height, outHeight, y).flatMap((row) =>
      sourceIndexes(backing.width, outWidth, x).map((column) => row * backing.width + column)
    );
  return { outWidth, outHeight, acceptable };
}

/** Whether the presented bytes show, at every output pixel, one of the photo pixels the contract allows. */
function bytesMatch(
  got: ArrayLike<number>,
  want: { outWidth: number; outHeight: number; acceptable: (x: number, y: number) => number[] }
) {
  for (let y = 0; y < want.outHeight; y += 1) {
    for (let x = 0; x < want.outWidth; x += 1) {
      const at = (y * want.outWidth + x) * 4;
      const shown = [got[at], got[at + 1], got[at + 2], got[at + 3]].join();
      const allowed = want
        .acceptable(x, y)
        .map((index) => [index & 255, (255 - index) & 255, (index * 3) & 255, 255].join());
      if (!allowed.includes(shown)) return false;
    }
  }
  return true;
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the area cap on a replayed transform has no slack', () => {
  it('replays an output of exactly 300 pixels and refuses 310 and 375', async () => {
    // A 4x5 photo shrunk to 2x2, then enlarged 500% x 300%: 10x6 now, 20x15 = 300 once the resize is off.
    const exact = await scaledPhoto(4, 5, 2, { resizeX: 500, resizeY: 300 });
    expect(accepted(exact).presented).toEqual({ x: -4, y: -2, width: 10, height: 6 });
    await toggle(exact, 1);
    expect(accepted(exact).disabled).toEqual([false, true, false]);
    // The retained matrix keeps the pivot it was committed with, so the output grows from (1, 1) in layer space.
    expect(accepted(exact).presented).toEqual({ x: -4, y: -2, width: 20, height: 15 });
    expect(20 * 15).toBe(CAP);
    expect(exact.result.current.store.durableStatus).toBe('current');
    expect(consoleError).not.toHaveBeenCalled();

    // 20 x 15.5 = 310 is over the cap: the replay is refused and the accepted state stays.
    const over = await scaledPhoto(4, 5, 2, { resizeX: 500, resizeY: 310 });
    const before = accepted(over);
    await toggle(over, 1);
    expect(accepted(over)).toEqual(before);
    expect(over.result.current.store.durableStatus).toBe('unavailable');

    // 25 x 15 = 375 as well.
    const far = await scaledPhoto(5, 5, 2, { resizeX: 500, resizeY: 300 });
    const farBefore = accepted(far);
    await toggle(far, 1);
    expect(accepted(far)).toEqual(farBefore);
    expect(far.result.current.store.durableStatus).toBe('unavailable');
  });
});

describe('a layer away from the document origin keeps its place through a replay', () => {
  it('presents the transform around the layer centre, before and after the resize is switched off', async () => {
    const harness = await scaledPhoto(5, 5, 4, { resizeX: 300, resizeY: 300 }, { x: 3, y: 2 });
    // 4x4 at (3,2) enlarged to 12x12 about its centre (5,4).
    expect(accepted(harness).presented).toEqual({ x: -1, y: -2, width: 12, height: 12 });
    await toggle(harness, 1);
    // 5x5 at (3,2), the matrix still turning about the old 4x4 centre (2,2) in layer space: x = 3 + 2 - 3 * 2.
    expect(accepted(harness).presented).toEqual({ x: -1, y: -2, width: 15, height: 15 });
    await toggle(harness, 1);
    expect(accepted(harness).presented).toEqual({ x: -1, y: -2, width: 12, height: 12 });
  });
});

describe('retained transforms compose in the order they were committed', () => {
  it('scales first and rotates second, not the other way round', async () => {
    const { result, id, commit } = await shrunkPhoto(4, 4, 3);
    await commit(transformArgs({ resizeX: 200 }));
    await commit(transformArgs({ rotate: 90 }));
    const harness = { result, id, commit } as Harness;
    // 3x3 -> 6x3 (scale) -> 3x6 (quarter turn), all about the centre (1.5, 1.5).
    expect(accepted(harness).presented).toEqual({ x: 0, y: -1.5, width: 3, height: 6 });
    const bytes = presentation(harness);
    expect(bytes.bounds).toEqual({ x: 0, y: -1.5, width: 3, height: 6 });

    // Switching the first one off leaves the rotation alone, and back on restores the composition.
    await toggle(harness, 2);
    expect(accepted(harness).presented).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    await toggle(harness, 2);
    expect(accepted(harness).presented).toEqual({ x: 0, y: -1.5, width: 3, height: 6 });
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('a refusal names the entry that failed and keeps everything else', () => {
  it('names the transform row when the cursor is on a later row', async () => {
    const harness = await scaledPhoto(8, 8, 4, { resizeX: 300, resizeY: 300 });
    await run(() => harness.result.current.layers.toggleVisibility(harness.id));
    expect(harness.result.current.store.history).toHaveLength(4);
    const before = accepted(harness);

    await toggle(harness, 1);

    expect(accepted(harness)).toEqual(before);
    expect(harness.result.current.store.durableStatus).toBe('unavailable');
    expect(harness.result.current.store.durableDiagnostics).toEqual([
      {
        historyId: before.rows[2],
        actionName: 'tool',
        severity: 'error',
        code: 'conversion-failed',
        message: 'Affine transform exceeds raster bounds',
      },
    ]);
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      'History replay is unavailable',
      expect.objectContaining({ name: 'HistoryReplayEntryError', historyId: before.rows[2], actionName: 'tool' })
    );

    // The refusal changed nothing, so the same toggle is refused again for the same entry.
    await toggle(harness, 1);
    expect(harness.result.current.store.durableDiagnostics.map((diagnostic) => diagnostic.historyId)).toEqual([
      before.rows[2],
    ]);
    expect(accepted(harness)).toEqual(before);

    // A navigation that does not meet the refused entry paints a valid state and recovers the status.
    await run(() => harness.result.current.history.undo());
    expect(harness.result.current.store.durableStatus).toBe('current');
    expect(harness.result.current.store.durableDiagnostics).toEqual([]);
    expect(accepted(harness).disabled).toEqual([false, false, false, false]);
  });

  it('names the rotated crop row when the cursor is on a later row', async () => {
    const { result, id, commit } = await shrunkPhoto(30, 1, 4);
    await act(async () => {
      expect(result.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 16, y2: 16 }, 45)).toBe(true);
    });
    const harness = { result, id, commit } as Harness;
    await run(() => result.current.layers.toggleVisibility(id));
    expect(result.current.store.history).toHaveLength(4);
    const before = accepted(harness);

    await toggle(harness, 1);

    expect(accepted(harness)).toEqual(before);
    expect(result.current.store.durableStatus).toBe('unavailable');
    expect(result.current.store.durableDiagnostics).toEqual([
      {
        historyId: before.rows[2],
        actionName: 'set document frame',
        severity: 'error',
        code: 'conversion-failed',
        message: 'Affine transform exceeds raster bounds',
      },
    ]);
  });
});

describe('a toggle replays where the cursor is, and counts as an edit only when accepted', () => {
  it('keeps the cursor on an earlier row, advances the branch revision once, and leaves it alone on a refusal', async () => {
    const harness = await scaledPhoto(5, 5, 4, { resizeX: 300, resizeY: 300 });
    await run(() => harness.result.current.history.undo());
    const start = accepted(harness);
    expect(start.historyIndex).toBe(1);

    await toggle(harness, 1);
    const toggled = accepted(harness);
    expect(toggled.historyIndex).toBe(1);
    expect(toggled.disabled).toEqual([false, true, false]);
    expect(toggled.branchRevision).toBe(start.branchRevision + 1);
    expect(toggled.pos).toEqual({ x: 0, y: 0, width: 5, height: 5 });

    await run(() => harness.result.current.history.redo());
    expect(accepted(harness).presented).toEqual({ x: -4, y: -4, width: 15, height: 15 });
    expect(accepted(harness).historyIndex).toBe(2);
    expect(consoleError).not.toHaveBeenCalled();

    // A refused toggle is no edit: same branch revision, same rows.
    const refusing = await scaledPhoto(8, 8, 4, { resizeX: 300, resizeY: 300 });
    const refusedBefore = accepted(refusing);
    await toggle(refusing, 1);
    expect(accepted(refusing).branchRevision).toBe(refusedBefore.branchRevision);
  });
});

describe('a replay whose paint is refused restores the last accepted state', () => {
  it('rolls the cursor, rows and pixels back and reports the document as unavailable until a replay is painted', async () => {
    const harness = await scaledPhoto(5, 4, 4, { resizeX: 300, resizeY: 300 });
    const before = accepted(harness);
    const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);
    const original = getContext.getMockImplementation();
    getContext.mockImplementation(() => null);
    await toggle(harness, 1);
    if (original) getContext.mockImplementation(original);

    expect(accepted(harness)).toEqual(before);
    expect(harness.result.current.store.durableStatus).toBe('unavailable');
    expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(Error));

    await toggle(harness, 1);
    expect(accepted(harness).disabled).toEqual([false, true, false]);
    expect(harness.result.current.store.durableStatus).toBe('current');
  });
});

describe('seeded interleavings of undo, redo and row toggles match the model', () => {
  const SEEDS = (() => {
    const configured = Number(process.env.REV_BE_AFFINE_SEEDS);
    return Number.isInteger(configured) && configured > 0 ? configured : 30;
  })();

  function random(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it(`${SEEDS} seeded documents: refusals, accepted bounds and bytes, cursor and rows`, async () => {
    const failures: string[] = [];
    const tally = { refused: 0, accepted: 0 };
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const next = random(seed);
      const photo = { width: 3 + Math.floor(next() * 4), height: 3 + Math.floor(next() * 4) };
      const shrunk = 2 + Math.floor(next() * (Math.min(photo.width, photo.height) - 2));
      const scale: Scale = {
        resizeX: [100, 200, 300, 400, 500][Math.floor(next() * 5)]!,
        resizeY: [200, 300, 400, 500][Math.floor(next() * 4)]!,
      };
      // The commit itself must fit under the cap at the shrunk size, or the transform could never be recorded.
      if (((shrunk * scale.resizeX) / 100) * ((shrunk * scale.resizeY) / 100) > CAP) {
        scale.resizeX = 200;
        scale.resizeY = 200;
      }
      const harness = await scaledPhoto(photo.width, photo.height, shrunk, scale);
      const areaAt = (width: number, height: number) =>
        ((width * scale.resizeX) / 100) * ((height * scale.resizeY) / 100);
      // The model: [cursor, resize row off, transform row off].
      let cursor = 2;
      let resizeOff = false as boolean;
      let transformOff = false as boolean;
      const log: string[] = [];
      for (let step = 0; step < 6; step += 1) {
        const action = ['undo', 'redo', 'toggle-resize', 'toggle-transform'][Math.floor(next() * 4)]!;
        const prior = accepted(harness);
        let wantCursor = cursor;
        let wantResizeOff = resizeOff;
        let wantTransformOff = transformOff;
        if (action === 'undo') wantCursor = Math.max(cursor - 1, 0);
        if (action === 'redo') wantCursor = Math.min(cursor + 1, 2);
        if (action === 'toggle-resize') wantResizeOff = !resizeOff;
        if (action === 'toggle-transform') wantTransformOff = !transformOff;
        const logicalWidth = wantCursor >= 1 && !wantResizeOff ? shrunk : photo.width;
        const logicalHeight = wantCursor >= 1 && !wantResizeOff ? shrunk : photo.height;
        const transformApplies = wantCursor >= 2 && !wantTransformOff;
        const refused = transformApplies && areaAt(logicalWidth, logicalHeight) > CAP;
        log.push(`${action}${refused ? ' (refused)' : ''}`);

        if (action === 'undo') await run(() => harness.result.current.history.undo());
        else if (action === 'redo') await run(() => harness.result.current.history.redo());
        else await toggle(harness, action === 'toggle-resize' ? 1 : 2);

        const now = accepted(harness);
        if (refused || (action === 'undo' && cursor === 0) || (action === 'redo' && cursor === 2)) {
          if (refused) tally.refused += 1;
          // Refused, or nothing to move to: the accepted state is exactly the prior one.
          if (JSON.stringify(now) !== JSON.stringify(prior))
            failures.push(`seed ${seed} ${log.join(',')}: state moved on a refusal or no-op`);
          if (refused && harness.result.current.store.durableStatus !== 'unavailable')
            failures.push(`seed ${seed} ${log.join(',')}: refusal not reported`);
          continue;
        }
        cursor = wantCursor;
        resizeOff = wantResizeOff;
        transformOff = wantTransformOff;
        if (now.historyIndex !== cursor)
          failures.push(`seed ${seed} ${log.join(',')}: cursor ${now.historyIndex}, want ${cursor}`);
        if (JSON.stringify(now.disabled) !== JSON.stringify([false, resizeOff, transformOff]))
          failures.push(`seed ${seed} ${log.join(',')}: rows ${now.disabled.join()}`);
        const presented = presentation(harness);
        const logical = {
          width: cursor >= 1 && !resizeOff ? shrunk : photo.width,
          height: cursor >= 1 && !resizeOff ? shrunk : photo.height,
        };
        const withTransform = cursor >= 2 && !transformOff;
        const want = expectedPresented(photo, logical, withTransform ? scale : null);
        if (presented.bounds.width !== want.outWidth || presented.bounds.height !== want.outHeight) {
          failures.push(
            `seed ${seed} ${log.join(',')}: presented ${presented.bounds.width}x${presented.bounds.height}, want ${want.outWidth}x${want.outHeight}`
          );
        } else if (!bytesMatch(presented.pixels, want)) {
          failures.push(`seed ${seed} ${log.join(',')}: presented bytes differ from the nearest-neighbour oracle`);
        }
        if (JSON.stringify(now.pixels.data) !== JSON.stringify(photoBytes(photo.width, photo.height)))
          failures.push(`seed ${seed} ${log.join(',')}: the backing bytes changed`);
        // The durable fold covers every row, so an unreplayable transform past the cursor makes the status partial.
        tally.accepted += 1;
        const wantStatus =
          resizeOff && !transformOff && areaAt(photo.width, photo.height) > CAP ? 'partial' : 'current';
        if (harness.result.current.store.durableStatus !== wantStatus)
          failures.push(
            `seed ${seed} ${log.join(',')}: status ${harness.result.current.store.durableStatus}, want ${wantStatus}`
          );
      }
      if (failures.length >= 4) break;
    }
    expect(failures.slice(0, 4)).toEqual([]);
    // The sweep has to reach both outcomes of the area guard, or it proves nothing about it.
    expect(tally.refused).toBeGreaterThan(0);
    expect(tally.accepted).toBeGreaterThan(SEEDS);
  }, 120_000);
});
