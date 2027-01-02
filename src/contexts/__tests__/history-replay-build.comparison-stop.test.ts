/**
 * How far a History switch's replay goes once one of its comparisons has failed or left memory owed to the page (PEWORK-2187,
 * PEWORK-1672). The two comparisons of a switch, `isIdleOnSmallerRaster` on the new timeline and `worksOnlyOutside` on the one before
 * it, are decided here and the timelines are scripted, so that a step after the compared one is there to be run or not. The tile
 * custody of the comparisons themselves, with the real canvases, is pinned in `history-comparison-tile.physical-settlement`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { TOOL_ACTION } from '../../util/constants.ts';
import { buildHistoryReplay, type ReplayBasis } from '../history-replay-build.ts';
import { HistoryReplayEntryError, type replayHistory as ReplayHistory } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { RasterFrameMismatchError } from '../raster-frame.ts';
import { retireScratch } from '../retire-scratch.ts';

const script = vi.hoisted(() => ({
  timelines: new Map<unknown, (deps: Parameters<typeof ReplayHistory>[3]) => ReturnType<typeof ReplayHistory>>(),
  idleOnSmallerRaster: vi.fn<(step: { historyId: string }) => boolean>(),
  worksOnlyOutside: vi.fn<(step: { historyId: string }) => boolean>(),
}));

vi.mock('../history-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-replay.ts')>();
  return {
    ...actual,
    replayHistory: (...args: Parameters<typeof actual.replayHistory>) =>
      script.timelines.get(args[0])?.(args[3]) ?? actual.replayHistory(...args),
  };
});
vi.mock('../raster-frame.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../raster-frame.ts')>();
  return {
    ...actual,
    isIdleOnSmallerRaster: script.idleOnSmallerRaster,
    worksOnlyOutside: script.worksOnlyOutside,
  };
});

const size = { width: 10, height: 10 };
const frame = { x: 0, y: 0, ...size };
const rasterFrame = { ...frame, baseWidth: size.width, baseHeight: size.height };

/** The steps whose processor ran, in the order they ran: `<timeline>:<step>`. */
let ran: string[] = [];

/** A tile whose reset never takes: retiring it leaves it owed to the page until `free` and a retry. */
function stuckTile() {
  const sides = { width: 8, height: 8 };
  let stuck = true;
  return {
    canvas: {
      get width() {
        return sides.width;
      },
      set width(value: number) {
        if (!stuck) sides.width = value;
      },
      get height() {
        return sides.height;
      },
      set height(value: number) {
        if (!stuck) sides.height = value;
      },
    },
    free: () => {
      stuck = false;
    },
  };
}

let tile = stuckTile();
const oweMemory = () => void retireScratch(tile.canvas);

/** A timeline of raster steps, each observed by the builder as it is applied, as the replay itself would. */
function timeline(name: string, steps: readonly string[]) {
  return (deps: Parameters<typeof ReplayHistory>[3]): ReturnType<typeof ReplayHistory> => {
    let layer: Layer = {
      ...createMockLayer({ id: 'layer-1', pos: frame }),
      tmpCanvas: new OffscreenCanvas(size.width, size.height),
    };
    for (const historyId of steps) {
      const processor = {
        imageProcessor: () => () => {
          ran.push(`${name}:${historyId}`);
          return [new OffscreenCanvas(size.width, size.height)];
        },
      };
      try {
        layer = deps.applyRasterTool(layer, { toolName: 'paint-bucket' } as never, {
          layers: { [layer.id]: layer },
          documentFrame: frame,
          processor: processor as never,
          historyId,
          rasterFrame,
        });
      } catch (error) {
        // The replay names the row whose step threw and wraps what it threw, whatever that was.
        throw new HistoryReplayEntryError(historyId, TOOL_ACTION, error);
      }
    }
    return {
      layers: { [layer.id]: layer },
      totalSize: size,
      documentFrame: frame,
      documentResolution: null,
      selections: [],
      activeSelectionId: null,
      diagnostics: [],
    } as unknown as ReturnType<typeof ReplayHistory>;
  };
}

const newTimeline: HistoryItem[] = [];
const oldTimeline: HistoryItem[] = [];

function basis(): ReplayBasis {
  return Object.freeze({
    history: oldTimeline,
    totalSize: size,
    documentFrame: frame,
    documentResolution: null,
    deletedLayers: {},
    activeLayerId: 'layer-1',
  });
}

const build = () =>
  buildHistoryReplay({ accepted: basis(), entries: newTimeline, targetIndex: 1, switched: true, dpr: 1 });

function refusal() {
  try {
    build();
  } catch (error) {
    return error;
  }
  return undefined;
}

beforeEach(() => {
  ran = [];
  tile = stuckTile();
  script.timelines.clear();
  script.idleOnSmallerRaster.mockReset().mockReturnValue(false);
  script.worksOnlyOutside.mockReset().mockReturnValue(false);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  script.timelines.set(newTimeline, timeline('new', ['a', 'b']));
  script.timelines.set(oldTimeline, timeline('old', ['a', 'b']));
});

afterEach(() => {
  tile.free();
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('buildHistoryReplay: a switch whose comparison failed', () => {
  it('control: both timelines are replayed to their end when nothing fails and nothing is owed', () => {
    script.idleOnSmallerRaster.mockImplementation(({ historyId }) => historyId === 'a');
    expect(() => build()).not.toThrow();
    expect(ran).toEqual(['new:a', 'new:b', 'old:a', 'old:b']);
  });

  it('ends the replay at a comparison that threw and refuses with the comparison refusal, not the entry error around it', () => {
    script.idleOnSmallerRaster.mockImplementation(() => {
      throw new Error('the comparison could not read');
    });
    const error = refusal();
    expect(error).toBeInstanceOf(RasterFrameMismatchError);
    expect(error).toMatchObject({ unchecked: true });
    expect(ran).toEqual(['new:a']);
  });

  it('ends the replay at a comparison that returned but left memory owed to the page', () => {
    script.idleOnSmallerRaster.mockImplementation(() => {
      oweMemory();
      return false;
    });
    expect(pageView().hasUnsettledMemory()).toBe(false);
    const error = refusal();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(error).toBeInstanceOf(RasterFrameMismatchError);
    expect(error).toMatchObject({ unchecked: true });
    expect(ran).toEqual(['new:a']);
  });

  it('ends the replay of the timeline before the switch at a comparison that left memory owed, and refuses', () => {
    script.idleOnSmallerRaster.mockImplementation(({ historyId }) => historyId === 'a');
    script.worksOnlyOutside.mockImplementation(() => {
      oweMemory();
      return false;
    });
    const error = refusal();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(error).toBeInstanceOf(RasterFrameMismatchError);
    expect(error).toMatchObject({ unchecked: true });
    expect(ran).toEqual(['new:a', 'new:b', 'old:a']);
  });

  it('ends the replay of the timeline before the switch at the first step that would be lost, and refuses as lost, not unchecked', () => {
    script.timelines.set(oldTimeline, timeline('old', ['a', 'b', 'c']));
    script.idleOnSmallerRaster.mockImplementation(({ historyId }) => historyId !== 'c');
    script.worksOnlyOutside.mockImplementation(({ historyId }) => historyId === 'a');
    const error = refusal();
    expect(error).toBeInstanceOf(RasterFrameMismatchError);
    expect(error).toMatchObject({ unchecked: false });
    expect(script.worksOnlyOutside).toHaveBeenCalledTimes(1);
    expect(ran).toEqual(['new:a', 'new:b', 'old:a']);
    // Ending it was the answer, not a failure to report.
    expect(console.error).not.toHaveBeenCalled();
  });

  it('still reports a comparison that left memory owed when its own answer was that the step would be lost', () => {
    script.timelines.set(oldTimeline, timeline('old', ['a', 'b']));
    script.idleOnSmallerRaster.mockImplementation(() => true);
    script.worksOnlyOutside.mockImplementation(() => {
      oweMemory();
      return true;
    });
    const error = refusal();
    expect(error).toMatchObject({ unchecked: false });
    expect(ran).toEqual(['new:a', 'new:b', 'old:a']);
    // A failure that is not the deliberate end is not swallowed because an answer was found before it.
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('keeps comparing the steps before a lost one, and a step that is not lost does not end the replay', () => {
    script.timelines.set(newTimeline, timeline('new', ['a', 'b', 'c']));
    script.timelines.set(oldTimeline, timeline('old', ['a', 'b', 'c']));
    script.idleOnSmallerRaster.mockImplementation(() => true);
    script.worksOnlyOutside.mockImplementation(({ historyId }) => historyId === 'c');
    const error = refusal();
    expect(error).toMatchObject({ unchecked: false });
    expect(script.worksOnlyOutside).toHaveBeenCalledTimes(3);
    expect(ran).toEqual(['new:a', 'new:b', 'new:c', 'old:a', 'old:b', 'old:c']);
  });

  it('does not hold up a switch that compares nothing for memory that was owed before it', () => {
    oweMemory();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(() => build()).not.toThrow();
    expect(script.idleOnSmallerRaster).toHaveBeenCalled();
    expect(ran).toEqual(['new:a', 'new:b']);
  });
});
