import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors, type ToolResult } from '../../tools/toolProcessors.ts';
import { keepForCache } from '../../util/release-canvas.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas, installTrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * PEWORK-2427: the raster a creator tool builds for a new layer, or for a replacement of a layer's source, is private staging until
 * the store accepts it. When the store refuses the write, or something throws before the store has taken it, the raster is given
 * back. The real store and hooks run, with the shape processor answering a tracked canvas the test controls. A refusal is made
 * by a command that takes the page while the raster is built, so the store refuses the commit; a throw is made by the history
 * entry that the write needs. A raster a cache keeps handing out, and one the accepted layer already holds, are never reset.
 * The rows that state that a raster which will not empty stays owed to the page are `it.fails` until the refusal retires it
 * through the page's receipt instead of the best-effort release; the controls beside them pin the schedule each row relies on.
 */

type Mode = 'healthy' | 'ignored' | 'thrown';
const plan = {
  /** What emptying each side does while the raster is not healed. */
  reset: { width: 'healthy' as Mode, height: 'healthy' as Mode },
  healed: false,
  /** Takes the page for a command while the raster is built, so the store refuses the commit that follows. */
  command: null as (() => void) | null,
  commandArmed: false,
  /** Makes the history entry of the write throw. */
  throwHistory: false,
};

vi.mock('../history-utils.ts', async (importActual) => {
  const actual = await importActual<typeof import('../history-utils.ts')>();
  return {
    ...actual,
    createHistoryItem: ((...args: Parameters<typeof actual.createHistoryItem>) => {
      if (plan.throwHistory) throw new Error('the history entry of the write cannot be made');
      return actual.createHistoryItem(...args);
    }) as typeof actual.createHistoryItem,
  };
});

/** A raster whose sides take or refuse being emptied as the plan says. */
class Surface extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const mode = value === 0 && !plan.healed ? plan.reset[side] : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`the raster refused ${side}`);
        },
      });
    }
  }
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const pos = { x: 5, y: 6, width: 20, height: 10 };

function shapeArgs(overrides: Partial<ToolArgs> = {}): ToolArgs {
  return {
    toolName: 'shape',
    figure: 'rectangle',
    alpha: 1,
    color: '#000000',
    backgroundColor: null,
    lineWidth: 2,
    ...overrides,
  } as ToolArgs;
}

function shapeLayer(id: string, raster: OffscreenCanvas): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: raster,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { ...pos },
    presentationBounds: null,
    operations: [],
    source: { kind: 'tool', args: shapeArgs(), pos: { ...pos } } as Layer['source'],
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function setup(layers: LayersRecord, activeLayerId: string | null) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return result;
}

let raster: Surface;
let accepted: Surface;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.reset = { width: 'healthy', height: 'healthy' };
  plan.healed = false;
  plan.command = null;
  plan.commandArmed = false;
  plan.throwHistory = false;
  installTrackedCanvas();
  accepted = new Surface(20, 10);
  raster = new Surface(20, 10);
  vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue((() => {
    if (plan.commandArmed && !plan.command) {
      const held = openPhysicalScope().holdOperation('a command that holds the page while the raster is built');
      if ('held' in held) plan.command = held.held.owner;
    }
    return [raster] as unknown as ToolResult;
  }) as never);
});

afterEach(() => {
  plan.command?.();
  plan.healed = true;
  // A debt that the heal does not settle is a finding of the row, not something to hide by resetting the scope.
  const unsettled = pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  expect(unsettled).toBe(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the raster');
  release?.();
  return release === null;
};
const pixelsOf = (canvas: TrackedCanvas) => Array.from(readPixelSource(canvas)!.data);
const REFUSED = ['ignored', 'thrown'] as const;

/** How the write fails: the store refuses it, or its history entry cannot be made. */
type Failure = 'the store refuses the write' | 'the history entry cannot be made';
const FAILURES = ['the store refuses the write', 'the history entry cannot be made'] as const;
const arm = (failure: Failure) => {
  if (failure === 'the store refuses the write') plan.commandArmed = true;
  else plan.throwHistory = true;
};
/** Ends what the failure armed, as the test's own cleanup after the attempt. */
const disarm = () => {
  plan.throwHistory = false;
  plan.commandArmed = false;
  plan.command?.();
  plan.command = null;
};

describe('a new layer built by a creator tool', () => {
  const create = (result: ReturnType<typeof setup>, failure: Failure | null) => {
    if (failure) arm(failure);
    let created: Layer | null = null;
    let thrown: unknown;
    act(() => {
      try {
        created = result.current.layers.createLayerFromTool({ args: shapeArgs(), pos: { ...pos } });
      } catch (error) {
        thrown = error;
      }
    });
    disarm();
    return { created: created as Layer | null, thrown };
  };

  it('control: is accepted with the raster it built, which is not emptied, and owes nothing', () => {
    const result = setup({}, null);

    const { created } = create(result, null);

    expect(created?.tmpCanvas).toBe(raster);
    expect(result.current.store.history).toHaveLength(1);
    expect(zeroings(raster)).toBe('0w/0h');
    expect(owed()).toBe(false);
  });

  describe.each(FAILURES)('when %s', (failure) => {
    const refusedAttempt = () => {
      const result = setup({}, null);
      const layersBefore = result.current.store.layers;
      const historyBefore = result.current.store.history;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const attempt = create(result, failure);
      return { result, layersBefore, historyBefore, ...attempt };
    };

    it('control: publishes nothing and reaches the write, and the raster it built is emptied once on each side', () => {
      const { result, layersBefore, historyBefore, created, thrown } = refusedAttempt();

      expect(created).toBeNull();
      expect(thrown !== undefined).toBe(failure === 'the history entry cannot be made');
      expect(result.current.store.layers).toBe(layersBefore);
      expect(result.current.store.history).toBe(historyBefore);
      expect(zeroings(raster)).toBe('1w/1h');
      expect(owed()).toBe(false);
    });

    it('control: a raster a cache keeps handing out is not reset', () => {
      keepForCache(raster);
      const before = pixelsOf(raster);
      const { created } = refusedAttempt();

      expect(created).toBeNull();
      expect(zeroings(raster)).toBe('0w/0h');
      expect([raster.width, raster.height]).toEqual([20, 10]);
      expect(pixelsOf(raster)).toEqual(before);
      expect(owed()).toBe(false);
    });

    it.each(REFUSED)('control: both sides are tried when the raster %s on emptying', (mode) => {
      plan.reset = { width: mode, height: mode };

      refusedAttempt();

      expect(zeroings(raster)).toBe('1w/1h');
    });

    it.fails.each(REFUSED)(
      'owes the raster to the page through its receipt when it %s on emptying, and the page takes no work beside it',
      (mode) => {
        plan.reset = { width: mode, height: mode };

        refusedAttempt();

        expect(owed()).toBe(true);
        expect(pageView().retirementStarted(raster)).toBe(true);
        expect(pageRefusesHeavyWork()).toBe(true);
      }
    );

    it.fails.each(REFUSED)('empties the raster on the retry, and the next creation goes through', (mode) => {
      plan.reset = { width: mode, height: mode };
      const { result } = refusedAttempt();
      plan.healed = true;

      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect([raster.width, raster.height]).toEqual([0, 0]);

      raster = new Surface(20, 10);
      const { created } = create(result, null);
      expect(created).not.toBeNull();
      expect(result.current.store.history).toHaveLength(1);
    });
  });
});

describe('a replacement of a layer\u2019s source built by a creator tool', () => {
  const replacement = () => ({ kind: 'tool' as const, args: shapeArgs({ color: '#ff0000' }), pos: { ...pos } });
  const replace = (result: ReturnType<typeof setup>, failure: Failure | null) => {
    if (failure) arm(failure);
    let replaced: Layer | null = null;
    let thrown: unknown;
    act(() => {
      try {
        replaced = result.current.layers.replaceLayerSource('shape', replacement());
      } catch (error) {
        thrown = error;
      }
    });
    disarm();
    return { replaced: replaced as Layer | null, thrown };
  };
  const mount = () => {
    const layer = shapeLayer('shape', accepted as unknown as OffscreenCanvas);
    return { layer, result: setup({ shape: layer }, 'shape') };
  };

  it('control: is accepted with the new raster, which is not emptied, and the old one is left to the history', () => {
    const { result } = mount();

    const { replaced } = replace(result, null);

    expect(replaced?.tmpCanvas).toBe(raster);
    expect(result.current.store.history).toHaveLength(1);
    expect(zeroings(raster)).toBe('0w/0h');
    expect(zeroings(accepted)).toBe('0w/0h');
    expect(owed()).toBe(false);
  });

  describe.each(FAILURES)('when %s', (failure) => {
    const refusedAttempt = () => {
      const { layer, result } = mount();
      const historyBefore = result.current.store.history;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const attempt = replace(result, failure);
      return { layer, result, historyBefore, ...attempt };
    };

    it('control: keeps the accepted layer and its raster, and empties the new raster once on each side', () => {
      const { layer, result, historyBefore, replaced, thrown } = refusedAttempt();

      expect(replaced).toBeNull();
      expect(thrown !== undefined).toBe(failure === 'the history entry cannot be made');
      expect(result.current.store.layers.shape).toBe(layer);
      expect(result.current.store.history).toBe(historyBefore);
      expect(zeroings(accepted)).toBe('0w/0h');
      expect(zeroings(raster)).toBe('1w/1h');
      expect(owed()).toBe(false);
    });

    it('control: a new raster a cache keeps handing out is not reset', () => {
      keepForCache(raster);

      const { replaced } = refusedAttempt();

      expect(replaced).toBeNull();
      expect(zeroings(raster)).toBe('0w/0h');
      expect(owed()).toBe(false);
    });

    it('control: a new raster that is the accepted layer\u2019s own is never reset', () => {
      vi.mocked(toolProcessors.shape.imageProcessor).mockReturnValue(
        (() => [accepted] as unknown as ToolResult) as never
      );
      plan.reset = { width: 'ignored', height: 'ignored' };

      refusedAttempt();

      expect(zeroings(accepted)).toBe('0w/0h');
      expect(owed()).toBe(false);
    });

    it.fails.each(REFUSED)(
      'owes the new raster to the page through its receipt when it %s on emptying, and the accepted raster is untouched',
      (mode) => {
        plan.reset = { width: mode, height: mode };

        refusedAttempt();

        expect(zeroings(accepted)).toBe('0w/0h');
        expect(owed()).toBe(true);
        expect(pageView().retirementStarted(raster)).toBe(true);
        expect(pageRefusesHeavyWork()).toBe(true);
      }
    );

    it.fails.each(REFUSED)('empties the new raster on the retry, and the next replacement goes through', (mode) => {
      plan.reset = { width: mode, height: mode };
      const { result } = refusedAttempt();
      plan.healed = true;

      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect([raster.width, raster.height]).toEqual([0, 0]);

      raster = new Surface(20, 10);
      const { replaced } = replace(result, null);
      expect(replaced).not.toBeNull();
      expect(result.current.store.history).toHaveLength(1);
    });
  });
});
