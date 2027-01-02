/**
 * PEWORK-2412 witness: selected painting does not look at whether its private canvases emptied.
 *
 * With a selection, the Brush and Pencil arms draw the stroke on one canvas, the selection's coverage on a second
 * and, over an existing layer, the result on a third. The first two are given back with `releaseCanvas`, which
 * swallows what the assignments throw and reads nothing back. A canvas that will not empty is then held by nobody,
 * the page is not told, and the result canvas is allocated beside it.
 *
 * The registered processors over canvas doubles whose setters are made to fail. No browser has been seen to refuse
 * these assignments, no History or preview step is driven, and the doubles rasterize no stroke. Each `it.fails`
 * states the behaviour wanted and turns into an unexpected pass once it holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { toolProcessors } from '../toolProcessors.ts';

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';
type Step = 'putImageData' | 'drawImage';

/** Which canvas, by order of making, refuses to empty, and which fails one step of its use. */
let spoiled: { ordinal: number; mode: Mode; sides: readonly Side[] } | null;
let failing: { ordinal: number; step: Step } | null;
let made: Surface[] = [];
/** The size of every earlier canvas at the moment each one was made. */
let beside: [number, number][][] = [];

class Surface extends TrackedCanvas {
  /** Lets the canvas empty again. */
  heal: () => void = () => {};

  constructor(width: number, height: number) {
    super(width, height);
    beside.push(made.map((earlier) => [earlier.width, earlier.height]));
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

const SIZE = { width: 4, height: 3 };
const [STROKE, MASK, RESULT] = [0, 1, 2];
const TOOLS = ['brush', 'pencil'] as const;

let layer: TrackedCanvas;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = [];
  beside = [];
  spoiled = null;
  failing = null;
  vi.stubGlobal('OffscreenCanvas', Surface);
  // The layer is the caller's: made outside the count.
  layer = new TrackedCanvas(SIZE.width, SIZE.height);
});
afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
});

const selection = () => ({
  points: [],
  rasterMask: {
    ...encodeRasterSelectionMask(Uint8Array.from([1, 1]), 2, 1, { x: 0, y: 0, width: 2, height: 1 })!,
    x: 1,
    y: 1,
  },
  featherRadius: 0,
  antiAlias: false,
  maskAlgorithmVersion: 2,
});

type Options = { tool?: (typeof TOOLS)[number]; onLayer?: boolean; selected?: boolean };

/** One stroke: over the layer, as a processor, or alone, as the creator of a new layer. */
function paint({ tool = 'brush', onLayer = true, selected = true }: Options = {}) {
  const params = onLayer ? { bitmap: layer as unknown as BitmapSource, size: SIZE } : { size: SIZE };
  return toolProcessors[tool].imageProcessor(params as never)({
    toolName: tool,
    color: '#000000',
    lineWidth: 2,
    alpha: 1,
    points: [
      { x: 1, y: 1 },
      { x: 3, y: 2 },
    ],
    ...(selected ? { selection: selection() } : {}),
  } as never);
}
const attempt = (run: () => unknown) => {
  try {
    return { result: run() as unknown[], error: undefined };
  } catch (error) {
    return { result: undefined, error };
  }
};
const whole = (surface: { width: number; height: number }) => surface.width > 0 || surface.height > 0;

/** The same canvas is owed, nothing heavy is admitted beside it, and once it behaves one retry empties it. */
function expectOwedUntilRetried(owed: Surface) {
  const page = pageView();
  expect(page.retirementStarted(owed)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  owed.heal();
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([owed.width, owed.height]).toEqual([0, 0]);
}

describe.each(TOOLS)('selected %s painting whose canvases empty', (tool) => {
  it('control: over a layer, empties the coverage before the result is made and keeps only the result', () => {
    const [canvas] = paint({ tool });

    expect(made).toHaveLength(3);
    expect(canvas).toBe(made[RESULT]);
    expect(beside[RESULT]![MASK]).toEqual([0, 0]);
    expect([made[STROKE]!, made[MASK]!].filter(whole)).toEqual([]);
    expect(whole(layer)).toBe(true);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('control: alone, hands over the stroke and empties the coverage', () => {
    const [canvas] = paint({ tool, onLayer: false });

    expect(made).toHaveLength(2);
    expect(canvas).toBe(made[STROKE]);
    expect(whole(made[MASK]!)).toBe(false);
  });

  it('control: without a selection makes the stroke alone', () => {
    const [canvas] = paint({ tool, selected: false });

    expect(made).toHaveLength(1);
    expect(canvas).toBe(made[STROKE]);
  });
});

const MODES = ['ignores', 'throws on'] as const;
const SIDES = [
  ['width', ['width']],
  ['height', ['height']],
  ['width and height', ['width', 'height']],
] as const;

describe.each(MODES)('a canvas that %s an emptying', (mode) => {
  describe.each(SIDES)('of its %s, holding the selection coverage', (_, sides) => {
    beforeEach(() => {
      spoiled = { ordinal: MASK, mode, sides };
    });

    it('control: stays whole while the result is still made and returned', () => {
      const { result } = attempt(() => paint());

      expect(result![0]).toBe(made[RESULT]);
      expect(whole(made[MASK]!)).toBe(true);
    });

    it.fails('is owed until retried, and a fresh stroke then works', () => {
      attempt(() => paint());

      expectOwedUntilRetried(made[MASK]!);
      spoiled = null;
      expect(paint()[0]).toBeInstanceOf(Surface);
    });

    it.fails('stops the stroke before a result canvas is made', () => {
      attempt(() => paint());

      expect(made).toHaveLength(2);
    });

    it.fails('lets no new stroke out as settled', () => {
      expect(attempt(() => paint({ onLayer: false })).error).toBeDefined();
    });
  });

  describe.each(SIDES)('of its %s, holding the stroke already drawn into the result', (_, sides) => {
    beforeEach(() => {
      spoiled = { ordinal: STROKE, mode, sides };
    });

    it('control: stays whole and the result is returned', () => {
      const { result } = attempt(() => paint());

      expect(result![0]).toBe(made[RESULT]);
      expect(whole(made[STROKE]!)).toBe(true);
    });

    it.fails('is owed until retried, the accepted result kept', () => {
      const { result } = attempt(() => paint());

      expect(whole(result![0] as Surface)).toBe(true);
      expectOwedUntilRetried(made[STROKE]!);
    });
  });
});

/** Each failing step and the canvas it fails on. */
const FAILURES: [string, number, Step][] = [
  ['writing the selection coverage', MASK, 'putImageData'],
  ['drawing the result', RESULT, 'drawImage'],
];

describe.each(FAILURES)('a failure %s', (_, ordinal, step) => {
  beforeEach(() => {
    failing = { ordinal, step };
  });

  it('control: throws that failure and gives every canvas back', () => {
    expect(() => paint()).toThrow('the step was refused');
    expect(made.filter(whole)).toEqual([]);
  });

  describe.each(MODES)('when the canvas %s emptying', (mode) => {
    beforeEach(() => {
      spoiled = { ordinal, mode, sides: ['width', 'height'] };
    });

    it('control: keeps the first failure', () => {
      expect(() => paint()).toThrow('the step was refused');
      expect(whole(made[ordinal]!)).toBe(true);
    });

    it.fails('is owed until retried', () => {
      attempt(() => paint());

      expectOwedUntilRetried(made[ordinal]!);
    });
  });
});

describe.each(['width', 'height'] as const)('a canvas that takes its %s and then throws', (side) => {
  it.each([STROKE, MASK])('control: leaves nothing held for canvas %i', (ordinal) => {
    spoiled = { ordinal, mode: 'takes and then throws on', sides: [side] };

    expect(attempt(() => paint()).error).toBeUndefined();
    expect(made[ordinal]![side]).toBe(0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
