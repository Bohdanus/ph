import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPresentationCanvas } from '../presentation-canvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { TrackedCanvas, installTrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * PEWORK-2398: the canvas a document transform, the Small Caps draft and a Background conversion make for their raster. Where
 * the browser has no offscreen canvas it is a DOM canvas sized in two steps. One that took part of its size and then refused
 * the rest is never returned, so nobody else can give it back: it goes back through the exact receipt before the failure
 * goes on, and one that will not empty stays owed to the page until a retry confirms it. The canvases are the tracked double.
 */

const receipt = vi.hoisted(() => ({ refused: false }));
vi.mock('../retire-scratch.ts', async (importActual) => {
  const actual = await importActual<typeof import('../retire-scratch.ts')>();
  return {
    ...actual,
    retireScratch: ((...args: Parameters<typeof actual.retireScratch>) => {
      if (receipt.refused) throw new Error('the page cannot take a receipt');
      return actual.retireScratch(...args);
    }) as typeof actual.retireScratch,
  };
});

type Mode = 'healthy' | 'ignored' | 'thrown';

const plan = {
  /** `${surface}:${side}` whose size assignment throws. */
  sizeRefused: new Set<string>(),
  /** `${surface}:${side}` whose size assignment is ignored without an error. */
  sizeIgnored: new Set<string>(),
  /** What emptying a surface does, by side. */
  reset: new Map<string, Mode>(),
  healed: false,
};

class Surface extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const key = `${this.index}:${side}`;
          if (value !== 0 && plan.sizeRefused.has(key)) {
            this.record(`set-${side}:${value}`);
            throw new Error(`surface ${this.index} refused a ${side} of ${value}`);
          }
          if (value !== 0 && plan.sizeIgnored.has(key)) {
            this.record(`set-${side}:${value}`);
            return;
          }
          const mode = value === 0 && !plan.healed ? (plan.reset.get(key) ?? 'healthy') : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`surface ${this.index} refused ${side}`);
        },
      });
    }
  }
}

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.sizeRefused.clear();
  plan.sizeIgnored.clear();
  plan.reset.clear();
  plan.healed = false;
  receipt.refused = false;
  made = installTrackedCanvas();
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    return new Surface(300, 150) as unknown as HTMLCanvasElement;
  }) as typeof createElement);
});

afterEach(() => {
  plan.healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the canvas');
  release?.();
  return release === null;
};
const refuseReset = (surface: number, sides: readonly ('width' | 'height')[], mode: Mode) => {
  for (const side of sides) plan.reset.set(`${surface}:${side}`, mode);
};
const attempt = (width: number, height: number) => {
  try {
    return { canvas: createPresentationCanvas(width, height), error: null as unknown };
  } catch (error) {
    return { canvas: null, error };
  }
};

const SIDES = [
  ['its width', ['width']],
  ['its height', ['height']],
  ['both sides', ['width', 'height']],
] as const;
const REFUSED = (['ignored', 'thrown'] as const).flatMap((mode) =>
  SIDES.map(([label, sides]) => [mode, label, sides] as const)
);

describe('a renderer that has an offscreen canvas', () => {
  it('makes one of the size asked for, rounded up, and makes no DOM canvas', () => {
    vi.stubGlobal('OffscreenCanvas', Surface);
    const canvas = createPresentationCanvas(200.2, 99.1);

    expect([canvas.width, canvas.height]).toEqual([201, 100]);
    expect(made).toHaveLength(1);
    expect(document.createElement).not.toHaveBeenCalled();
    expect(owed()).toBe(false);
  });

  it('asks for at least one pixel on each side', () => {
    vi.stubGlobal('OffscreenCanvas', Surface);
    const canvas = createPresentationCanvas(0, -4);

    expect([canvas.width, canvas.height]).toEqual([1, 1]);
  });
});

describe('a renderer with no offscreen canvas', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', undefined);
  });

  it('control: returns a DOM canvas of the size asked for and owes nothing', () => {
    const { canvas, error } = attempt(200, 100);

    expect(error).toBeNull();
    expect([canvas!.width, canvas!.height]).toEqual([200, 100]);
    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['0w/0h']);
    expect(owed()).toBe(false);
  });

  describe.each(['width', 'height'] as const)('a canvas that refuses its %s when it is sized', (refused) => {
    it('gives the canvas back, owing nothing, and the failure goes on when it empties', () => {
      plan.sizeRefused.add(`0:${refused}`);

      const { canvas, error } = attempt(200, 100);

      expect(canvas).toBeNull();
      expect((error as Error).message).toBe(`surface 0 refused a ${refused} of ${refused === 'width' ? 200 : 100}`);
      expect(made).toHaveLength(1);
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(false);
    });

    it.each(REFUSED)('owes the canvas to the page when %s refuses %s to empty', (mode, _label, sides) => {
      plan.sizeRefused.add(`0:${refused}`);
      refuseReset(0, sides, mode);

      const { canvas, error } = attempt(200, 100);

      expect(canvas).toBeNull();
      expect((error as Error).message).toContain('refused');
      expect(error).not.toBeInstanceOf(AggregateError);
      expect(made).toHaveLength(1);
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(made[0]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      plan.healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(owed()).toBe(false);
      expect(pageRefusesHeavyWork()).toBe(false);
      expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
      // The next work succeeds.
      expect(attempt(200, 100).canvas).not.toBeNull();
    });
  });

  it('goes on with the failure it was reporting when the page cannot take the receipt', () => {
    plan.sizeRefused.add('0:height');
    receipt.refused = true;

    const { canvas, error } = attempt(200, 100);

    expect(canvas).toBeNull();
    expect((error as Error).message).toBe('surface 0 refused a height of 100');
    expect(owed()).toBe(false);
  });

  describe.each(['width', 'height'] as const)('a canvas that ignores a %s it was given', (ignored) => {
    it('does not return it: it is given back and the failure says so', () => {
      plan.sizeIgnored.add(`0:${ignored}`);

      const { canvas, error } = attempt(200, 100);

      expect(canvas).toBeNull();
      expect((error as Error).message).toBe('The canvas did not take the size it was asked for');
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(false);
    });

    it.each(REFUSED)('owes it to the page when %s refuses %s to empty', (mode, _label, sides) => {
      plan.sizeIgnored.add(`0:${ignored}`);
      refuseReset(0, sides, mode);

      const { canvas } = attempt(200, 100);

      expect(canvas).toBeNull();
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(made[0]!)).toBe(true);
      plan.healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(owed()).toBe(false);
    });
  });
});
