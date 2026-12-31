/**
 * PEWORK-1489. Staging gives its own surfaces back when a later step fails, but only by trying: where the reset fails too,
 * nothing remembers the surface. The page's retirement receipts (`pageView().retire`) are what a memory gate consults and
 * what a retry can finish, so a surface staging could not reset has to be owed there.
 *
 * Each fault has an ordinary test of what already holds (the first error comes out, the borrowed bitmap is untouched, and a
 * reset that works leaves nothing owed) and an `it.fails` for the debt that is not recorded yet. The pins go through the
 * page's public questions only, so they assume neither the number of receipts nor where the fix registers them. When a pin
 * starts passing, make it `it`.
 *
 * Canvas and context are fakes: this shows which obligations are recorded, not what a browser has reclaimed. Not
 * covered: the backing that the replay path in `materialization.ts` discards after its processor has run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layer } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { stageProcessorInput } from '../presentation-evaluator.ts';

type Step = 'draw' | 'read';

/** Surfaces in the order staging made them: the logical one first, the physical backing second. */
let surfaces: Fake[] = [];
/** The step that fails, on which surface. */
let fault: { at: Step; surface: number } | null = null;
/** The surfaces, by number, of which neither side can be set to zero. */
let stuck: number[] = [];
const ALL = [1, 2];
/** While set, an element refuses the size staging asks for. */
let sizingFails = false;

class Fake {
  private side = { width: 0, height: 0 };
  readonly id: number;
  constructor(width: number, height: number) {
    this.side = { width, height };
    this.id = surfaces.push(this);
  }
  private write(side: 'width' | 'height', value: number) {
    if (value === 0 && stuck.includes(this.id)) throw new Error(`${side} cannot be reset`);
    if (value !== 0 && sizingFails) throw new RangeError(`${side} refused`);
    this.side[side] = value;
  }
  get width() {
    return this.side.width;
  }
  set width(value: number) {
    this.write('width', value);
  }
  get height() {
    return this.side.height;
  }
  set height(value: number) {
    this.write('height', value);
  }
  getContext() {
    const step = (at: Step) => () => {
      if (fault?.at === at && fault.surface === this.id) throw new Error(`${at} failed`);
    };
    const methods: Record<string, unknown> = {
      drawImage: step('draw'),
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        step('read')();
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
    };
    return new Proxy(methods, { get: (target, key: string) => target[key] ?? (() => {}), set: () => true });
  }
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  surfaces = [];
  fault = null;
  stuck = [];
  sizingFails = false;
  vi.stubGlobal('OffscreenCanvas', Fake);
});
afterEach(() => {
  // The scope's test reset keeps retirements, so anything a test left owed is settled here.
  stuck = [];
  pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenPhysicalScopeForTests();
});

const borrowed = (width: number, height: number) => ({ width, height }) as unknown as ImageBitmap;
const layer = (over: Partial<Layer> = {}) =>
  ({
    id: 'a',
    pos: { x: 0, y: 0, width: 20, height: 10 },
    tmpCanvas: null,
    bitmap: null,
    presentationBounds: null,
    operations: [],
    ...over,
  }) as unknown as Layer;
const sizes = () => surfaces.map(({ width, height }) => [width, height]);
const released = (count: number) => Array.from({ length: count }, () => [0, 0]);
const thrownBy = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return 'nothing thrown';
};

/** A high-density bitmap staged with its backing: a logical surface, a physical one and a baseline read. */
const own = borrowed(40, 20);
const stage = () => stageProcessorInput(layer(), own, { preserveBacking: true });

/** An element exists before it has a size, so a refused size leaves it at the browser's default. */
const stageOnElement = () => {
  vi.stubGlobal('OffscreenCanvas', undefined);
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    tag === 'canvas' ? (new Fake(300, 150) as unknown as HTMLCanvasElement) : createElement(tag)
  );
  return stageProcessorInput(layer(), own);
};

const faults: [string, () => void, () => unknown, string, number][] = [
  ['the logical draw', () => (fault = { at: 'draw', surface: 1 }), stage, 'draw failed', 1],
  ['the physical draw', () => (fault = { at: 'draw', surface: 2 }), stage, 'draw failed', 2],
  ['the baseline read', () => (fault = { at: 'read', surface: 1 }), stage, 'read failed', 2],
  ['sizing an element', () => (sizingFails = true), stageOnElement, 'width refused', 1],
];

describe.each(faults)('PEWORK-1489 staging debt: %s fails', (_name, arm, run, message, made) => {
  it('reports that failure, and owes nothing when the surfaces can be reset', () => {
    arm();

    expect(thrownBy(run)).toBe(message);

    expect(sizes()).toEqual(released(made));
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect([own.width, own.height]).toEqual([40, 20]);
  });

  it('reports that failure when the surfaces cannot be reset either', () => {
    arm();
    stuck = ALL;

    expect(thrownBy(run)).toBe(message);

    expect(surfaces.length).toBe(made);
    expect(sizes()).not.toContainEqual([0, 0]);
    expect([own.width, own.height]).toEqual([40, 20]);
  });

  it.fails('owes the surfaces it could not reset until a retry resets them', () => {
    arm();
    stuck = ALL;
    thrownBy(run);

    expect(pageView().retryUnsettledMemory()).toBe(true);
    stuck = [];
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizes()).toEqual(released(made));
  });
});

/** With two surfaces, a receipt that settles once either of them is reset would lose the other. */
describe.each<[string, string, Step, number, number]>([
  ['the physical draw', 'the logical', 'draw', 2, 1],
  ['the physical draw', 'the physical', 'draw', 2, 2],
  ['the baseline read', 'the logical', 'read', 1, 1],
  ['the baseline read', 'the physical', 'read', 1, 2],
])('PEWORK-1489 staging debt: %s fails and only %s surface is stuck', (_name, _which, at, surface, id) => {
  const arm = () => {
    fault = { at, surface };
    stuck = [id];
  };

  it('reports that failure and resets the other one', () => {
    arm();

    expect(thrownBy(stage)).toBe(`${at} failed`);

    expect(sizes().map(([width]) => width === 0)).toEqual([id !== 1, id !== 2]);
  });

  it.fails('owes the stuck one until a retry resets it', () => {
    arm();
    thrownBy(stage);

    expect(pageView().retryUnsettledMemory()).toBe(true);
    stuck = [];
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizes()).toEqual(released(2));
  });
});

/**
 * A backing no larger than the logical raster is not kept. Today staging still returns when it cannot be reset, and the
 * release model test requires that; a fix that refuses instead has to change that test too. These pins accept either:
 * the physical surface, which nobody keeps, stays owed while it cannot be reset.
 */
describe('PEWORK-1489 staging debt: a discarded backing cannot be reset', () => {
  const shrunk = layer({
    pos: { x: 0, y: 0, width: 100, height: 100 },
    operations: [
      { kind: 'affine-transform', enabled: true, transform: { a: 0.1, b: 0, c: 0, d: 0.1, e: 0, f: 0 } },
    ] as unknown as Layer['operations'],
  });
  const attempt = () => {
    stuck = ALL;
    try {
      return stageProcessorInput(shrunk, borrowed(101, 100), { preserveBacking: true });
    } catch {
      return null;
    }
  };

  it('leaves no backing on a result, and leaves a handed-over logical surface alone', () => {
    const staged = attempt();

    expect(surfaces.length).toBe(2);
    expect(sizes()[1]).toEqual([10, 10]);
    expect(staged?.backing).toBeUndefined();
    if (staged) expect([staged.bitmap.width, staged.bitmap.height]).toEqual([10, 10]);
  });

  it.fails('owes the backing until a retry resets it', () => {
    const staged = attempt();

    expect(pageView().retryUnsettledMemory()).toBe(true);
    stuck = [];
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizes()[1]).toEqual([0, 0]);
    // A refused staging gives its logical surface back too; a result that was handed over keeps it.
    expect(sizes()[0]).toEqual(staged ? [10, 10] : [0, 0]);
  });
});

describe('PEWORK-1489 control: what staging hands over is neither reset nor owed', () => {
  it('a borrowed bitmap, where no surface is needed', () => {
    const bitmap = borrowed(20, 10);

    expect(stageProcessorInput(layer(), bitmap, { preserveBacking: true }).bitmap).toBe(bitmap);

    expect(surfaces).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each<[string, boolean, number[][]]>([
    ['a logical surface', false, [[20, 10]]],
    [
      'a logical surface and its backing',
      true,
      [
        [20, 10],
        [40, 20],
      ],
    ],
  ])('%s', (_name, preserveBacking, expected) => {
    const staged = stageProcessorInput(layer(), own, { preserveBacking });

    expect(staged.bitmap).toBe(surfaces[0]);
    expect(sizes()).toEqual(expected);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
