/**
 * PEWORK-2425 witness: a Move of selected pixels does not look at whether the canvases it gives back emptied.
 *
 * The registered Move processor makes up to three canvases: one the region is read through, one for the cut
 * pixels and one for the result. It gives them back with `releaseCanvas`, which swallows what the assignments
 * throw and reads nothing back. A canvas that will not empty is then held by nobody, the page is not told, and
 * the call carries on to allocate and return.
 *
 * The registered processor and the real cut and placing over canvas doubles whose setters are made to fail. No
 * browser has been seen to refuse these assignments, and no History, preview or native step is driven. Each
 * `it.fails` states the behaviour wanted and turns into an unexpected pass once it holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { BitmapSource, Point } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { LiftOnce, SelectionLift } from '../moveSelection.ts';
import { toolProcessors } from '../toolProcessors.ts';

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';
type Step = 'getImageData' | 'putImageData' | 'drawImage';

/** Which canvas, by order of making, refuses to empty, and which fails one step of its use. */
let spoiled: { ordinal: number; mode: Mode; sides: readonly Side[] } | null;
let failing: { ordinal: number; step: Step } | null;
let made: Surface[] = [];

class Surface extends TrackedCanvas {
  /** Lets the canvas empty again. */
  heal: () => void = () => {};

  constructor(width: number, height: number) {
    super(width, height);
    const ordinal = made.push(this) - 1;
    if (failing?.ordinal === ordinal) {
      (this.ctx as unknown as Record<Step, () => never>)[failing.step] = () => {
        throw new Error('the step was refused');
      };
    }
    if (spoiled?.ordinal !== ordinal) return;
    const { mode, sides } = spoiled;
    const originals = sides.map((side) => [side, Object.getOwnPropertyDescriptor(this, side)!] as const);
    this.heal = () => originals.forEach(([side, own]) => Object.defineProperty(this, side, own));
    for (const [side, own] of originals) {
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value !== 0) return own.set!.call(this, value);
          if (mode === 'takes and then throws on') own.set!.call(this, value);
          if (mode !== 'ignores') throw new Error(`the canvas refused its ${side}`);
        },
      });
    }
  }
}

const SIZE = { width: 6, height: 4 };
const BOUNDS = { x: 0, y: 0, ...SIZE };
const [READ, MOVED, RESULT] = [0, 1, 2];

let bitmap: TrackedCanvas;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = [];
  spoiled = null;
  failing = null;
  vi.stubGlobal('OffscreenCanvas', Surface);
  // The source is the caller's: made outside the count, with every pixel its own opaque colour.
  bitmap = new TrackedCanvas(SIZE.width, SIZE.height);
  for (let i = 0; i < SIZE.width * SIZE.height; i += 1)
    bitmap.getContext()!.pixels.set([i + 1, 100, 200 - i, i === 8 ? 128 : 255], i * 4);
});
afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
});

/** Two neighbouring pixels of one row. */
const selection = () => ({
  points: [],
  rasterMask: {
    ...encodeRasterSelectionMask(Uint8Array.from([1, 1]), 2, 1, { x: 0, y: 0, width: 2, height: 1 })!,
    x: 1,
    y: 1,
  },
  featherRadius: 0,
  antiAlias: false,
});

function move(delta: Point = { x: 2, y: 1 }, liftOnce?: LiftOnce) {
  const processor = toolProcessors.reposition.imageProcessor;
  return processor({ bitmap: bitmap as unknown as BitmapSource, size: SIZE, liftOnce })({
    toolName: 'reposition',
    selectionMove: { selectionId: 's', selection: selection(), delta, layerBounds: BOUNDS, outlineOrigin: delta },
  } as never);
}
const attempt = (run: () => unknown) => {
  try {
    return { result: run(), error: undefined };
  } catch (error) {
    return { result: undefined, error };
  }
};
const whole = (surface: { width: number; height: number }) => surface.width > 0 || surface.height > 0;
const pixelAt = (canvas: unknown, x: number, y: number) => {
  const { pixels } = (canvas as TrackedCanvas).getContext()!;
  const at = (y * (canvas as TrackedCanvas).width + x) * 4;
  return [...pixels.subarray(at, at + 4)];
};

/** The same canvas is owed, nothing heavy is admitted beside it, and once it behaves one retry empties it. */
function expectOwedUntilRetried(owed: Surface) {
  const page = pageView();
  expect(page.retirementStarted(owed)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  owed.heal();
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([owed.width, owed.height]).toEqual([0, 0]);
}

describe('a Move whose canvases empty', () => {
  it('control: gives back all but the result, and draws the moved pixels over what is there', () => {
    const [canvas] = move();

    expect(made).toHaveLength(3);
    expect(canvas).toBe(made[RESULT]);
    expect([made[READ]!, made[MOVED]!].filter(whole)).toEqual([]);
    expect(pixelAt(canvas, 3, 2)).toEqual([8, 100, 193, 255]);
    // The half-transparent pixel is drawn over the opaque one where it lands.
    expect(pixelAt(canvas, 4, 2)).toEqual([13, 100, 188, 255]);
    expect(pixelAt(canvas, 1, 1)).toEqual([0, 0, 0, 0]);
    expect(pixelAt(canvas, 2, 1)).toEqual([0, 0, 0, 0]);
    expect(whole(bitmap)).toBe(true);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('control: with nothing visible selected returns the source itself', () => {
    bitmap.getContext()!.pixels.fill(0);

    expect(move()).toEqual([bitmap]);
    expect(made).toHaveLength(1);
    expect(made.filter(whole)).toEqual([]);
  });

  it('control: never empties a cut that its holder keeps, or the source', () => {
    let held: SelectionLift | null = null;
    const keep: LiftOnce = (_, cut) => (held ??= cut());

    move({ x: 2, y: 1 }, keep);
    move({ x: 1, y: 0 }, keep);

    expect(whole(held!.moved)).toBe(true);
    expect(whole(bitmap)).toBe(true);
  });
});

const MODES = ['ignores', 'throws on'] as const;
const SIDES = [
  ['width', ['width']],
  ['height', ['height']],
  ['width and height', ['width', 'height']],
] as const;

describe.each(MODES)('a canvas that %s an emptying', (mode) => {
  describe.each(SIDES)('of its %s, used to read the region', (_, sides) => {
    beforeEach(() => {
      spoiled = { ordinal: READ, mode, sides };
    });

    it('control: stays whole while the Move still returns a result', () => {
      const { error } = attempt(() => move());

      expect(error).toBeUndefined();
      expect(made).toHaveLength(3);
      expect(whole(made[READ]!)).toBe(true);
    });

    it.fails('is owed until retried, and a fresh Move then works', () => {
      attempt(() => move());

      expectOwedUntilRetried(made[READ]!);
      spoiled = null;
      expect(move()[0]).toBeInstanceOf(Surface);
    });

    it.fails('stops the Move before any other canvas is made', () => {
      attempt(() => move());

      expect(made).toHaveLength(1);
    });
  });

  describe.each(SIDES)('of its %s, holding the pixels cut for one call', (_, sides) => {
    beforeEach(() => {
      spoiled = { ordinal: MOVED, mode, sides };
    });

    it('control: stays whole while the Move still returns a result', () => {
      const { error } = attempt(() => move());

      expect(error).toBeUndefined();
      expect(whole(made[MOVED]!)).toBe(true);
    });

    it.fails('is owed until retried', () => {
      attempt(() => move());

      expectOwedUntilRetried(made[MOVED]!);
    });

    it.fails('lets no result out while it is owed', () => {
      expect(attempt(() => move()).error).toBeDefined();
    });
  });
});

/** Each failing step, the canvas it fails on, and how many canvases exist by then. */
const FAILURES: [string, number, Step][] = [
  ['reading the region', READ, 'getImageData'],
  ['writing the cut pixels', MOVED, 'putImageData'],
  ['drawing the result', RESULT, 'drawImage'],
];

describe.each(FAILURES)('a failure %s', (_, ordinal, step) => {
  beforeEach(() => {
    failing = { ordinal, step };
  });

  it('control: throws that failure and gives the canvas back', () => {
    expect(() => move()).toThrow('the step was refused');
    expect(made.filter(whole)).toEqual([]);
  });

  describe.each(MODES)('when the canvas %s emptying', (mode) => {
    beforeEach(() => {
      spoiled = { ordinal, mode, sides: ['width', 'height'] };
    });

    it('control: keeps the first failure', () => {
      expect(() => move()).toThrow('the step was refused');
      expect(whole(made[ordinal]!)).toBe(true);
    });

    it.fails('is owed until retried', () => {
      attempt(() => move());

      expectOwedUntilRetried(made[ordinal]!);
    });
  });
});

describe.each(['width', 'height'] as const)('a canvas that takes its %s and then throws', (side) => {
  it.each([READ, MOVED])('control: leaves nothing held for canvas %i', (ordinal) => {
    spoiled = { ordinal, mode: 'takes and then throws on', sides: [side] };

    expect(attempt(() => move()).error).toBeUndefined();
    expect(made[ordinal]![side]).toBe(0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
