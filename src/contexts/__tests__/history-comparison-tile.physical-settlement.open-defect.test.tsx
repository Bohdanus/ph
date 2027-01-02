/**
 * A History comparison tile is native scratch. A failed reset must remain in the page's custody ledger and stop the
 * comparison/replay that follows it, even when releaseCanvas swallows the reset exception.
 *
 * A switch is compared twice: by isIdleOnSmallerRaster while the new timeline is replayed, and by worksOnlyOutside while the
 * timeline before it is replayed. Both run here through the real History hook, and worksOnlyOutside once more as a direct
 * helper probe. All use the harness software canvas and prove controlled callback behavior only; they make no native-memory or
 * browser-OOM claim.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import type { ToolArgs } from '../tool-types.ts';
import {
  DOC,
  bytesOf,
  installCanvasGlobals,
  installPaintStubs,
  mount,
  releaseAll,
  run,
  setDensity,
  shownRaster,
  toggle,
  type Hook,
  SoftCanvas,
} from './pixel-history.harness.ts';
import { RasterFrameMismatchError, worksOnlyOutside, type ReplayedRasterStep } from '../raster-frame.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

const BASE = { x: 20, y: 10, w: 30, h: 20 };
type Caller = 'isIdleOnSmallerRaster' | 'worksOnlyOutside';
type ResetMode = 'throw' | 'ignore';
const resetModes: ResetMode[] = ['throw', 'ignore'];
const scenarios = (['isIdleOnSmallerRaster', 'worksOnlyOutside'] as const).flatMap((caller) =>
  resetModes.map((mode) => ({ caller, mode }))
);

beforeEach(() => {
  installCanvasGlobals();
  installPaintStubs();
});
afterEach(() => {
  setDensity(1);
  releaseAll();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function commit(hook: Hook, args: unknown) {
  let accepted = false;
  await run(async () => {
    accepted = await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: args as ToolArgs });
  });
  if (!accepted) throw new Error('The history fixture could not commit its raster step');
  return hook.result.current.store.history.at(-1)!.id;
}

const onePixelMask = (x: number, y: number) => ({
  points: [],
  rasterMask: { ...encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!, x, y },
  featherRadius: 0,
  antiAlias: false,
});

async function selectOnePixel(hook: Hook, id: string, x: number, y: number) {
  const selection = createCommittedRectangleSelection({
    id,
    rect: { x1: x, y1: y, x2: x + 1, y2: y + 1 },
    imageSize: DOC,
  })!;
  await run(() => hook.result.current.selection.commitSelection(selection, 'create'));
}

async function grow(hook: Hook, direction: 'left' | 'right') {
  const at = hook.result.current.store.layers.raster!.pos;
  const from = direction === 'left' ? { x: 20, y: 10 } : { x: 49, y: 10 };
  const delta = direction === 'left' ? { x: -6, y: 0 } : { x: 6, y: 0 };
  await selectOnePixel(hook, 'grow', from.x, from.y);
  return commit(hook, {
    toolName: 'reposition',
    selectionMove: {
      selectionId: 'grow',
      selection: onePixelMask(from.x - at.x, from.y - at.y),
      delta,
      layerBounds: at,
      outlineOrigin: { x: from.x + delta.x, y: from.y + delta.y },
    },
  });
}

const fill = (x: number, y: number) => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#ff0000',
  pos: { x, y },
});

function watchPaintReplays() {
  const processor = vi.mocked(toolProcessors['paint-bucket'].imageProcessor);
  const start = processor.mock.calls.length;
  return {
    get length() {
      return processor.mock.calls.length - start;
    },
  };
}

type TileRecord = {
  canvas: SoftCanvas;
  reads: number;
  resetAttempts: string[];
  readsAtFirstReset: number | null;
  paintsAtFirstReset: number | null;
};

/** Faults only the first compare tile reached through the requested real caller. */
function installResetFault(caller: Caller, mode: ResetMode, paintCount: () => number) {
  const tiles: TileRecord[] = [];
  let armed = true;
  let targetedConstructions = 0;

  class TrackedOffscreenCanvas {
    constructor(width: number, height: number) {
      const target = new SoftCanvas(width, height);
      const stack = new Error().stack ?? '';
      if (!stack.includes('changesWithin') || !stack.includes(caller))
        return target as unknown as TrackedOffscreenCanvas;

      targetedConstructions += 1;
      const record: TileRecord = {
        canvas: target,
        reads: 0,
        resetAttempts: [],
        readsAtFirstReset: null,
        paintsAtFirstReset: null,
      };
      const proxy = new Proxy(target, {
        get(canvas, property, receiver) {
          if (property === 'getContext') {
            return () => {
              const context = canvas.getContext();
              return new Proxy(context, {
                get(ctx, key, ctxReceiver) {
                  if (key === 'getImageData') {
                    const read = Reflect.get(ctx, key, ctxReceiver) as (...args: unknown[]) => unknown;
                    return (...args: unknown[]) => {
                      record.reads += 1;
                      return read.apply(ctx, args);
                    };
                  }
                  return Reflect.get(ctx, key, ctxReceiver);
                },
              });
            };
          }
          return Reflect.get(canvas, property, receiver);
        },
        set(canvas, property, value, receiver) {
          if ((property === 'width' || property === 'height') && value === 0) {
            record.resetAttempts.push(String(property));
            if (targetedConstructions === 1 && armed) {
              record.readsAtFirstReset ??= tiles.reduce((sum, tile) => sum + tile.reads, 0);
              record.paintsAtFirstReset ??= paintCount();
              if (mode === 'throw') throw new Error('injected compare tile reset failure');
              return true; // Model a native setter that silently ignores zero.
            }
          }
          return Reflect.set(canvas, property, value, receiver);
        },
      });
      record.canvas = proxy as unknown as SoftCanvas;
      tiles.push(record);
      return proxy as unknown as TrackedOffscreenCanvas;
    }
  }

  vi.stubGlobal('OffscreenCanvas', TrackedOffscreenCanvas);
  return {
    tiles,
    get targetedConstructions() {
      return targetedConstructions;
    },
    disarm() {
      armed = false;
    },
  };
}

function acceptedSnapshot(hook: Hook) {
  const { history, historyIndex, branchRevision, layers, selections, hasUnsavedChanges, durableStatus } =
    hook.result.current.store;
  return { history, historyIndex, branchRevision, layers, selections, hasUnsavedChanges, durableStatus };
}

type SelectedRasterSnapshot = { x: number; y: number; width: number; height: number; bytes: Uint8ClampedArray };

function selectedRasterSnapshot(hook: Hook): SelectedRasterSnapshot {
  const layer = hook.result.current.store.layers.raster!;
  const raster = shownRaster(layer);
  const origin = layer.presentationBounds ?? layer.pos;
  return { x: origin.x, y: origin.y, width: raster.width, height: raster.height, bytes: bytesOf(raster).slice() };
}

/** Compare only document-space pixels present in both raster snapshots; different backing strides alone cannot count. */
function sharedRasterPixelsAreEqual(before: SelectedRasterSnapshot, after: SelectedRasterSnapshot): boolean | null {
  const left = Math.max(before.x, after.x);
  const top = Math.max(before.y, after.y);
  const right = Math.min(before.x + before.width, after.x + after.width);
  const bottom = Math.min(before.y + before.height, after.y + after.height);
  if (right <= left || bottom <= top) return null;

  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const beforeAt = ((y - before.y) * before.width + (x - before.x)) * 4;
      const afterAt = ((y - after.y) * after.width + (x - after.x)) * 4;
      for (let channel = 0; channel < 4; channel++) {
        if (before.bytes[beforeAt + channel] !== after.bytes[afterAt + channel]) return false;
      }
    }
  }
  return true;
}

async function runFaultedToggle(scenario: { caller: Caller; mode: ResetMode }, id: string) {
  const hook = mount(id, BASE);
  const growth = await grow(hook, 'right');
  await commit(hook, fill(21, 10));
  // A later sentinel edit would run a processor if the replay went on after the comparison that failed.
  await commit(hook, fill(22, 11));
  const paints = watchPaintReplays();
  const before = acceptedSnapshot(hook);
  const pixelsBefore = selectedRasterSnapshot(hook);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  let observation:
    | {
        tileCount: number;
        targetedConstructions: number;
        firstResetAttempts: string[];
        firstSize: number[] | null;
        readsAfterDebt: number;
        paintsAfterDebt: number;
        unsettledMemory: boolean;
        extraHeavyAdmitted: boolean;
        refusedAsUnchecked: boolean;
        stateUnchanged: boolean;
        stateDetails: Record<string, boolean>;
        sharedRasterPixelsUnchanged: boolean | null;
      }
    | undefined;
  let cleanup:
    | {
        unsettledAfterRetry: boolean;
        firstTileSizeAfterRetry: number[] | null;
        tileSizesAfterRetry: Array<number[] | null>;
      }
    | undefined;
  const fault = installResetFault(scenario.caller, scenario.mode, () => paints.length);
  try {
    await toggle(hook, growth);

    const firstTile = fault.tiles[0];
    const firstSize = firstTile ? [firstTile.canvas.width, firstTile.canvas.height] : null;
    const firstResetAttempts = firstTile?.resetAttempts.slice() ?? [];
    const readsAtFirstReset = firstTile?.readsAtFirstReset ?? null;
    const paintsAtFirstReset = firstTile?.paintsAtFirstReset ?? null;
    const totalReads = fault.tiles.reduce((sum, tile) => sum + tile.reads, 0);
    const totalPaints = paints.length;
    const unsettledMemory = pageView().hasUnsettledMemory();
    const extraHeavy = pageView().holdHeavy('independent operation after comparison');
    const extraHeavyAdmitted = extraHeavy !== null;
    extraHeavy?.();
    const after = acceptedSnapshot(hook);
    const stateDetails = {
      historySame: after.history === before.history,
      cursorSame: after.historyIndex === before.historyIndex,
      branchSame: after.branchRevision === before.branchRevision,
      layersSame: after.layers === before.layers,
      selectionsSame: after.selections === before.selections,
      dirtySame: after.hasUnsavedChanges === before.hasUnsavedChanges,
      // A refused comparison is not a broken replay: the accepted durable document still stands.
      durableStatusSame: after.durableStatus === before.durableStatus,
    };
    const stateUnchanged = Object.values(stateDetails).every(Boolean);
    const sharedRasterPixelsUnchanged = sharedRasterPixelsAreEqual(pixelsBefore, selectedRasterSnapshot(hook));
    observation = {
      tileCount: fault.tiles.length,
      targetedConstructions: fault.targetedConstructions,
      firstResetAttempts,
      firstSize,
      readsAfterDebt: readsAtFirstReset === null ? 0 : totalReads - readsAtFirstReset,
      paintsAfterDebt: paintsAtFirstReset === null ? 0 : totalPaints - paintsAtFirstReset,
      unsettledMemory,
      extraHeavyAdmitted,
      // Refused because the comparison could not be made, not because something else failed on the way.
      refusedAsUnchecked: logged.mock.calls
        .flat()
        .some((value) => value instanceof RasterFrameMismatchError && value.unchecked),
      stateUnchanged,
      stateDetails,
      sharedRasterPixelsUnchanged,
    };
  } finally {
    fault.disarm();
    pageView().retryUnsettledMemory();
    cleanup = {
      unsettledAfterRetry: pageView().hasUnsettledMemory(),
      firstTileSizeAfterRetry: fault.tiles[0] ? [fault.tiles[0].canvas.width, fault.tiles[0].canvas.height] : null,
      tileSizesAfterRetry: fault.tiles.map(({ canvas }) => [canvas.width, canvas.height]),
    };
  }

  if (!observation || !cleanup) throw new Error('The comparison fixture did not produce an observation');
  return {
    caller: scenario.caller,
    mode: scenario.mode,
    ...observation,
    ...cleanup,
  };
}

function outsideOnlyRasterStep(): { step: ReplayedRasterStep; oldFrame: ReplayedRasterStep['present'] } {
  const before = new SoftCanvas(4, 4);
  const after = new SoftCanvas(4, 4);
  after.data.set([255, 0, 0, 255], 3 * 4);
  const oldFrame = { x: 0, y: 0, width: 2, height: 4, baseWidth: 2, baseHeight: 4 } as const;
  const present = { x: 0, y: 0, width: 4, height: 4, baseWidth: 2, baseHeight: 4 } as const;
  return {
    oldFrame,
    step: {
      historyId: 'later-edit',
      recorded: oldFrame,
      present,
      dense: false,
      before: before as never,
      after: after as never,
    },
  };
}

function runFaultedWorksOnlyOutside(mode: ResetMode) {
  const { step, oldFrame } = outsideOnlyRasterStep();
  const fault = installResetFault('worksOnlyOutside', mode, () => 0);
  let observation:
    | {
        result: boolean | undefined;
        failure: unknown;
        targetCount: number;
        tileCount: number;
        firstSize: number[] | null;
        firstResetAttempts: string[];
        readsAfterDebt: number;
        unsettledMemory: boolean;
        extraHeavyAdmitted: boolean;
      }
    | undefined;
  let cleanup:
    | {
        unsettledAfterRetry: boolean;
        firstTileSizeAfterRetry: number[] | null;
        tileSizesAfterRetry: Array<number[] | null>;
      }
    | undefined;
  try {
    const comparisonOwner = pageView().holdHeavy('History comparison witness');
    if (!comparisonOwner) throw new Error('The comparison fixture owner was not admitted');
    let result: boolean | undefined;
    let failure: unknown;
    try {
      result = worksOnlyOutside(step, oldFrame);
    } catch (error) {
      failure = error;
    } finally {
      comparisonOwner();
    }
    const firstTile = fault.tiles[0];
    const readsAtFirstReset = firstTile?.readsAtFirstReset ?? null;
    const totalReads = fault.tiles.reduce((sum, tile) => sum + tile.reads, 0);
    const unsettledMemory = pageView().hasUnsettledMemory();
    const extraHeavy = pageView().holdHeavy('independent operation after comparison');
    const extraHeavyAdmitted = extraHeavy !== null;
    extraHeavy?.();
    observation = {
      result,
      failure,
      targetCount: fault.targetedConstructions,
      tileCount: fault.tiles.length,
      firstSize: firstTile ? [firstTile.canvas.width, firstTile.canvas.height] : null,
      firstResetAttempts: firstTile?.resetAttempts.slice() ?? [],
      readsAfterDebt: readsAtFirstReset === null ? 0 : totalReads - readsAtFirstReset,
      unsettledMemory,
      extraHeavyAdmitted,
    };
  } finally {
    fault.disarm();
    pageView().retryUnsettledMemory();
    cleanup = {
      unsettledAfterRetry: pageView().hasUnsettledMemory(),
      firstTileSizeAfterRetry: fault.tiles[0] ? [fault.tiles[0].canvas.width, fault.tiles[0].canvas.height] : null,
      tileSizesAfterRetry: fault.tiles.map(({ canvas }) => [canvas.width, canvas.height]),
    };
  }

  if (!observation || !cleanup) throw new Error('The comparison fixture did not produce an observation');
  return { ...observation, ...cleanup };
}

describe('History comparison tile physical settlement (PEWORK-2187)', () => {
  it('control: a complete raster comparison releases both tiles', () => {
    const before = new SoftCanvas(4, 4);
    const after = new SoftCanvas(4, 4);
    after.data.set([255, 0, 0, 255], 3 * 4);
    const oldFrame = { x: 0, y: 0, width: 2, height: 4, baseWidth: 2, baseHeight: 4 } as const;
    const present = { x: 0, y: 0, width: 4, height: 4, baseWidth: 2, baseHeight: 4 } as const;
    const step: ReplayedRasterStep = {
      historyId: 'later-edit',
      recorded: oldFrame,
      present,
      dense: false,
      before: before as never,
      after: after as never,
    };
    const fault = installResetFault('worksOnlyOutside', 'ignore', () => 0);
    fault.disarm();

    expect(worksOnlyOutside(step, oldFrame)).toBe(true);
    expect(fault.tiles).toHaveLength(2);
    expect(fault.tiles.every(({ canvas }) => canvas.width === 0 && canvas.height === 0)).toBe(true);
    expect(fault.tiles.every(({ reads }) => reads >= 2)).toBe(true);
  });

  for (const scenario of scenarios) {
    it(`keeps a tile whose ${scenario.mode} reset failed in ${scenario.caller} owed, compares nothing more and refuses the switch`, async () => {
      const result = await runFaultedToggle(scenario, `pework-2187-stop-${scenario.caller}-${scenario.mode}`);
      expect(result.targetedConstructions).toBe(1);
      expect(result.tileCount).toBe(1);
      expect(result.firstResetAttempts).toEqual(['width', 'height']);
      expect(result.firstSize?.[0]).toBeGreaterThan(0);
      expect(result.readsAfterDebt).toBe(0);
      expect(result.unsettledMemory).toBe(true);
      expect(result.extraHeavyAdmitted).toBe(false);
      expect(result.refusedAsUnchecked).toBe(true);
      expect(result.stateDetails).toEqual({
        historySame: true,
        cursorSame: true,
        branchSame: true,
        layersSame: true,
        selectionsSame: true,
        dirtySame: true,
        durableStatusSame: true,
      });
      expect(result.sharedRasterPixelsUnchanged).toBe(true);
      expect(result.unsettledAfterRetry).toBe(false);
      expect(result.firstTileSizeAfterRetry).toEqual([0, 0]);
    });
  }

  // A later step runs after a comparison only on the new timeline here; the same stop on the timeline before the switch is
  // pinned with scripted timelines in history-replay-build.comparison-stop.
  for (const scenario of scenarios.filter(({ caller }) => caller === 'isIdleOnSmallerRaster')) {
    it(`runs no later processor after a ${scenario.mode} reset failed in ${scenario.caller}: the replay ends at the comparison that left memory owed`, async () => {
      const result = await runFaultedToggle(scenario, `pework-2187-stop-paints-${scenario.caller}-${scenario.mode}`);
      expect(result.firstSize?.[0], 'the tile is still owed').toBeGreaterThan(0);
      expect(result.paintsAfterDebt).toBe(0);
    });
  }

  for (const mode of resetModes) {
    it(`refuses worksOnlyOutside before a second tile when the first ${mode} reset fails`, () => {
      const result = runFaultedWorksOnlyOutside(mode);
      expect(result.failure).toMatchObject({ name: 'RasterFrameMismatchError', unchecked: true });
      expect(result.result).toBeUndefined();
      expect(result.tileCount).toBe(1);
      expect(result.readsAfterDebt).toBe(0);
      expect(result.unsettledMemory).toBe(true);
      expect(result.extraHeavyAdmitted).toBe(false);
      expect(result.unsettledAfterRetry).toBe(false);
      expect(result.firstTileSizeAfterRetry).toEqual([0, 0]);
    });

    it(`compares again once a retry has cleared the ${mode} reset`, () => {
      runFaultedWorksOnlyOutside(mode);
      const { step, oldFrame } = outsideOnlyRasterStep();
      expect(worksOnlyOutside(step, oldFrame)).toBe(true);
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });
  }

  it('lets the read failure stand when the tile then cannot be reset', () => {
    const { step, oldFrame } = outsideOnlyRasterStep();
    const sides = { width: 0, height: 0 };
    let refuse = true;
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          Object.assign(sides, { width, height });
        }
        get width() {
          return sides.width;
        }
        set width(value: number) {
          if (!refuse) sides.width = value;
        }
        get height() {
          return sides.height;
        }
        set height(value: number) {
          if (!refuse) sides.height = value;
        }
        getContext() {
          return {
            clearRect: () => {},
            drawImage: () => {},
            getImageData: () => {
              throw new Error('the pixels cannot be read');
            },
          };
        }
      }
    );

    expect(() => worksOnlyOutside(step, oldFrame)).toThrow('the pixels cannot be read');
    expect(pageView().hasUnsettledMemory()).toBe(true);
    refuse = false;
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect([sides.width, sides.height]).toEqual([0, 0]);
  });
});
