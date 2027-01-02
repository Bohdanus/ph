import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource, drawLayersToCanvas } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  TrackedCanvas,
  installTrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * PEWORK-2377: a retained shape is drawn sharp through one temporary surface, and a shape whose raster is made again is
 * drawn through the raster the shape tool made for that draw. Each is the renderer's own. One that will not empty still
 * holds its pixels, so it stays owed to the page as an exact receipt (the page refuses heavy work beside it until a
 * retry confirms it) and this draw allocates nothing more beside it: no stand-in canvas for a surface that has no
 * context, no raster made again after a sharp render that failed. It draws what the layer already holds, or nothing.
 * Whatever a reset does, the picture and the answer of the draw are the ones the unharmed renderer gives.
 *
 * The renderer is the real one, drawing onto the pixel double; the canvases are the tracked double, which refuses the
 * assignments a case names by side and kind of refusal, and writes every assignment down.
 */

const WIDTH = 10;
const HEIGHT = 6;
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

/** What assigning zero to one side of a surface does. */
type Mode = 'healthy' | 'ignored' | 'thrown' | 'effective-then-thrown';
type Side = 'width' | 'height';

const plan = {
  /** `${surface}:${side}`, for the surfaces made since the test began, in the order they were made. */
  modes: new Map<string, Mode>(),
  /** A healed surface takes every assignment. */
  healed: false,
  noContext: new Set<number>(),
  noDrawImage: new Set<number>(),
  fillThrows: new Set<number>(),
  /** `${surface}:${side}`: taking a size on that side throws. */
  sizeRefused: new Set<string>(),
  /** The next this many fills, on any surface, throw. */
  failFills: 0,
  /** What emptying a surface that has been filled does: the surface a shape was drawn on. */
  refuseFilled: null as Mode | null,
};

const refusing = (surface: number, sides: readonly Side[], mode: Mode) => {
  for (const side of sides) plan.modes.set(`${surface}:${side}`, mode);
};

class Surface extends TrackedCanvas {
  filled = false;

  constructor(width: number, height: number) {
    super(width, height);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value !== 0 && plan.sizeRefused.has(`${this.index}:${side}`)) {
            this.record(`set-${side}:${value}`);
            throw new Error(`surface ${this.index} refused a ${side} of ${value}`);
          }
          const refusal = plan.modes.get(`${this.index}:${side}`) ?? (this.filled ? plan.refuseFilled : null);
          const mode = value === 0 && !plan.healed ? (refusal ?? 'healthy') : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          if (mode === 'effective-then-thrown') {
            own.set!.call(this, value);
            throw new Error(`surface ${this.index} refused ${side} after it took it`);
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`surface ${this.index} refused ${side}`);
        },
      });
    }
    const fill = this.ctx.fillRect.bind(this.ctx);
    this.ctx.fillRect = (...args: Parameters<typeof fill>) => {
      this.filled = true;
      if (plan.fillThrows.has(this.index) || plan.failFills-- > 0) throw new Error('draw refused');
      fill(...args);
    };
  }

  override getContext() {
    if (plan.noContext.has(this.index)) return null as never;
    const context = super.getContext();
    if (!plan.noDrawImage.has(this.index)) return context;
    return Object.create(context, { drawImage: { value: undefined } }) as never;
  }
}

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.modes.clear();
  plan.healed = false;
  plan.noContext.clear();
  plan.noDrawImage.clear();
  plan.fillThrows.clear();
  plan.sizeRefused.clear();
  plan.failFills = 0;
  plan.refuseFilled = null;
  // The pixel double draws a filled rectangle but has no `strokeRect`, which a rectangle shape also calls.
  Object.defineProperty(PixelContext.prototype, 'strokeRect', { configurable: true, value: () => undefined });
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', Surface);
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    return new Surface(WIDTH, HEIGHT) as unknown as HTMLCanvasElement;
  }) as typeof createElement);
});

afterEach(() => {
  plan.healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (PixelContext.prototype as unknown as Record<string, unknown>).strokeRect;
});

const pixels = (colour: number[]) => {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) data.set(colour, index * 4);
  return data;
};
const position = { x: 0, y: 0, width: WIDTH, height: HEIGHT };

/** A raster the layer lends: a reset of it would show as a size that is not the one it was made with. */
const lent = (colour: number[]) => ({ width: WIDTH, height: HEIGHT, pixels: pixels(colour) });
const untouched = (raster: { width: number; height: number }) => [raster.width, raster.height];

/** A cached bitmap that holds the shape and nothing else: two surfaces check it, then a third draws the shape. */
const lentBitmap = (colour: number[]) => ({ ...lent(colour), close() {} });

function shapeLayer(cache: { tmpCanvas?: object; bitmap?: object; moved?: boolean } = {}): Layer {
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: cache.bitmap ?? null,
    tmpCanvas: cache.tmpCanvas ?? null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    // A move leaves the sharp path: the shape tool makes its raster again for this draw.
    operations: cache.moved
      ? [{ id: 'move', kind: 'affine-transform', enabled: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }]
      : [],
    source: {
      kind: 'tool',
      pos: position,
      args: {
        toolName: 'shape',
        figure: 'rectangle',
        alpha: 1,
        color: '#000000',
        backgroundColor: '#ff0000',
        hasFill: true,
        lineWidth: 2,
        start: { x: 0, y: 0 },
        end: { x: WIDTH, y: HEIGHT },
      },
    },
  } as unknown as Layer;
}

/** Draws the layer on a destination of its own and reports what came back. */
function draw(layer: Layer) {
  const destination = new PixelContext(WIDTH, HEIGHT);
  const drawn = drawLayerSource(destination as unknown as CanvasRenderingContext2D, layer);
  const picture = Array.from(destination.pixels);
  const flat = (colour: number[]) => picture.every((value, index) => value === colour[index % 4]);
  return { drawn, isRed: flat(RED), isBlue: flat(BLUE), isBlank: picture.every((value) => !value) };
}

const SIDES: readonly (readonly [string, readonly Side[]])[] = [
  ['its width', ['width']],
  ['its height', ['height']],
  ['both sides', ['width', 'height']],
];
const REFUSED = (['ignored', 'thrown'] as const).flatMap((mode) =>
  SIDES.map(([label, sides]) => [mode, label, sides] as const)
);
const CONFIRMED = SIDES.map(([label, sides]) => [label, sides] as const);

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the surface');
  release?.();
  return release === null;
};

/**
 * Heals the surface and lets the page retry: the one retry confirms it, and a second one has nothing left to do.
 * Returns the assignments the surface saw while the page settled.
 */
function healAndSettle(surface: TrackedCanvas) {
  plan.healed = true;
  const before = surface.events.length;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  const attempts = surface.events.length - before;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  expect(surface.events.length - before).toBe(attempts);
  expect([surface.width, surface.height]).toEqual([0, 0]);
  expect(owed()).toBe(false);
  expect(pageRefusesHeavyWork()).toBe(false);
  return attempts;
}

describe('the surface a retained shape is drawn through', () => {
  it('control: draws the shape, gives the surface back, and owes nothing', () => {
    const lender = lent(BLUE);

    expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
    expect(pageRefusesHeavyWork()).toBe(false);
    expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
  });

  it.each(REFUSED)(
    'keeps the drawn shape and owes the surface when it %s refuses %s to empty',
    (mode, _label, sides) => {
      const lender = lent(BLUE);
      refusing(0, sides, mode);

      expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isRed: true });

      expect(made).toHaveLength(1);
      // Each side was tried once, whatever the other side did.
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(made[0]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);
      expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);

      healAndSettle(made[0]!);
      // A later draw is ordinary again.
      expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isRed: true });
      expect(made).toHaveLength(2);
      expect(owed()).toBe(false);
      expect(usesAfterRelease(made)).toEqual([]);
    }
  );

  it.each(CONFIRMED)('owes nothing when emptying %s took and then threw', (_label, sides) => {
    refusing(0, sides, 'effective-then-thrown');

    expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(1);
    expect(owed()).toBe(false);
    expect(pageRefusesHeavyWork()).toBe(false);
  });
});

describe('a sharp render that fails', () => {
  it('control: draws the cached raster and gives the surface back', () => {
    plan.fillThrows.add(0);

    expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isBlue: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
  });

  it('control: makes the raster again when nothing is cached and the surface emptied', () => {
    plan.fillThrows.add(0);

    expect(draw(shapeLayer())).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(2);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)('draws the cached raster and owes the surface when it %s refuses %s to empty', (mode, _l, sides) => {
    const lender = lent(BLUE);
    plan.fillThrows.add(0);
    refusing(0, sides, mode);

    expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

    expect(made).toHaveLength(1);
    expect(owed()).toBe(true);
    expect(pageRefusesHeavyWork()).toBe(true);
    expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
    healAndSettle(made[0]!);
  });

  it.each(REFUSED)(
    'makes no raster beside the surface and draws nothing when it %s refuses %s to empty and nothing is cached',
    (mode, _label, sides) => {
      plan.fillThrows.add(0);
      refusing(0, sides, mode);

      expect(draw(shapeLayer())).toMatchObject({ drawn: false, isBlank: true });

      expect(made).toHaveLength(1);
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      healAndSettle(made[0]!);
      // The next draw makes the raster again.
      expect(draw(shapeLayer())).toMatchObject({ drawn: true, isRed: true });
      expect(owed()).toBe(false);
    }
  );
});

describe.each([
  ['has no 2d context', (index: number) => plan.noContext.add(index)],
  ['has no drawImage', (index: number) => plan.noDrawImage.add(index)],
] as const)('a first surface that %s', (_kind, break_) => {
  it('control: a stand-in canvas takes its place once it is empty', () => {
    break_(0);

    expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(2);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)('makes no stand-in and owes the surface when it %s refuses %s to empty', (mode, _l, sides) => {
    const lender = lent(BLUE);
    break_(0);
    refusing(0, sides, mode);

    expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(true);
    expect(pageView().retirementStarted(made[0]!)).toBe(true);
    expect(pageRefusesHeavyWork()).toBe(true);
    expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);

    healAndSettle(made[0]!);
    expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isRed: true });
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)(
    'draws nothing and makes nothing more when it %s refuses %s to empty and nothing is cached',
    (mode, _label, sides) => {
      break_(0);
      refusing(0, sides, mode);

      expect(draw(shapeLayer())).toMatchObject({ drawn: false, isBlank: true });

      expect(made).toHaveLength(1);
      expect(owed()).toBe(true);
      healAndSettle(made[0]!);
    }
  );

  it.each(REFUSED)(
    'owes a stand-in that will not take its size and will not empty (%s refuses %s), and makes nothing more',
    (mode, _label, sides) => {
      const lender = lent(BLUE);
      break_(0);
      plan.sizeRefused.add('1:width');
      refusing(1, sides, mode);

      expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

      expect(made).toHaveLength(2);
      expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(made[1]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);
      expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
      healAndSettle(made[1]!);
    }
  );

  it.each(REFUSED)(
    'draws nothing and makes no raster when the stand-in will not take its size or empty (%s refuses %s)',
    (mode, _label, sides) => {
      break_(0);
      plan.sizeRefused.add('1:width');
      refusing(1, sides, mode);

      expect(draw(shapeLayer())).toMatchObject({ drawn: false, isBlank: true });

      expect(made).toHaveLength(2);
      expect(owed()).toBe(true);
      healAndSettle(made[1]!);
    }
  );

  it.each(CONFIRMED)('goes on to the stand-in when emptying %s took and then threw', (_label, sides) => {
    break_(0);
    refusing(0, sides, 'effective-then-thrown');

    expect(draw(shapeLayer({ tmpCanvas: lent(BLUE) }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(2);
    expect(owed()).toBe(false);
  });
});

describe('the raster the shape tool makes again for one draw', () => {
  it('control: is drawn and given back, and owes nothing', () => {
    expect(draw(shapeLayer({ moved: true }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
    expect(pageRefusesHeavyWork()).toBe(false);
  });

  it.each(REFUSED)('keeps the picture and owes the raster when it %s refuses %s to empty', (mode, _label, sides) => {
    refusing(0, sides, mode);

    expect(draw(shapeLayer({ moved: true }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(true);
    expect(pageView().retirementStarted(made[0]!)).toBe(true);
    expect(pageRefusesHeavyWork()).toBe(true);

    healAndSettle(made[0]!);
    expect(draw(shapeLayer({ moved: true }))).toMatchObject({ drawn: true, isRed: true });
    expect(owed()).toBe(false);
  });

  it.each(CONFIRMED)('owes nothing when emptying %s took and then threw', (_label, sides) => {
    refusing(0, sides, 'effective-then-thrown');

    expect(draw(shapeLayer({ moved: true }))).toMatchObject({ drawn: true, isRed: true });

    expect(owed()).toBe(false);
    expect(pageRefusesHeavyWork()).toBe(false);
  });

  it('never gives back a raster the layer lends, whatever a reset would do', () => {
    const lender = lent(BLUE);
    refusing(0, ['width', 'height'], 'ignored');

    expect(draw(shapeLayer({ moved: true, tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

    expect(made).toHaveLength(0);
    expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
    expect(owed()).toBe(false);
  });
});

describe('a cached bitmap that holds the shape and nothing else', () => {
  it('control: is checked by two surfaces, the shape is drawn through a third, and all are given back', () => {
    const lender = lentBitmap(RED);

    expect(draw(shapeLayer({ bitmap: lender }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(3);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h', '1w/1h']);
    expect(owed()).toBe(false);
    expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
  });

  it.each(REFUSED)(
    'draws the bitmap itself and owes the surface when the shape surface %s refuses %s',
    (mode, _l, sides) => {
      const lender = lentBitmap(RED);
      // The third surface is the one the shape is drawn through, after the two that check the bitmap.
      plan.fillThrows.add(2);
      refusing(2, sides, mode);

      expect(draw(shapeLayer({ bitmap: lender }))).toMatchObject({ drawn: true, isRed: true });

      expect(made).toHaveLength(3);
      expect(owed()).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);
      expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
      healAndSettle(made[2]!);
    }
  );

  it('control: draws the bitmap when the sharp render fails and its surface emptied', () => {
    plan.fillThrows.add(2);

    expect(draw(shapeLayer({ bitmap: lentBitmap(RED) }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(3);
    expect(owed()).toBe(false);
  });
});

/** A target that takes the renderer's staging and restore, and does not have to be a DOM canvas. */
const exportTarget = () =>
  Object.assign(new Surface(WIDTH, HEIGHT), {
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    style: {},
  }) as unknown as HTMLCanvasElement;
const frame = documentFrameFromSize({ width: WIDTH, height: HEIGHT });

const blankLayer = (): Layer => ({ ...shapeLayer(), id: 'blank', source: undefined, bitmap: null, tmpCanvas: null });
const isFlat = (target: HTMLCanvasElement, colour: number[]) => {
  const { pixels: written } = (target as unknown as { ctx: { pixels: Uint8ClampedArray } }).ctx;
  return written.every((value, index) => value === colour[index % 4]);
};

describe('a file written while the surface of a sharp render is owed', () => {
  const render = (purpose: 'display' | 'export', layers: readonly Layer[] = [shapeLayer()]) => {
    const target = exportTarget();
    return { done: drawLayersToCanvas(target, layers, frame, undefined, 1, false, purpose), target };
  };

  it('control: makes the raster again and writes the layer when the surface emptied', () => {
    plan.failFills = 1;

    const { done, target } = render('export');

    expect(done).toBe(true);
    expect(isFlat(target, RED)).toBe(true);
    expect(owed()).toBe(false);
  });

  it.each(['ignored', 'thrown'] as const)(
    'is refused rather than written without the layer when the surface %s on emptying',
    (mode) => {
      plan.failFills = 1;
      plan.refuseFilled = mode;

      const refused = render('export');

      expect(refused.done).toBe(false);
      expect(isFlat(refused.target, RED)).toBe(false);
      expect(owed()).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      plan.healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(owed()).toBe(false);
      // Asked again, the file is written with the layer.
      const again = render('export');
      expect(again.done).toBe(true);
      expect(isFlat(again.target, RED)).toBe(true);
    }
  );

  it.each(['ignored', 'thrown'] as const)(
    'stops the paint and leaves the display as it was when the surface %s on emptying',
    (mode) => {
      plan.failFills = 1;
      plan.refuseFilled = mode;

      const { done, target } = render('display');

      expect(done).toBe(false);
      expect(isFlat(target, RED)).toBe(false);
      expect(owed()).toBe(true);
    }
  );

  /** An earlier draw left its surface owed, and it stays owed through the paint that follows: not this paint's own debt. */
  const owePreviously = () => {
    refusing(0, ['width', 'height'], 'ignored');
    expect(draw(shapeLayer())).toMatchObject({ drawn: true });
    expect(owed()).toBe(true);
  };

  it.each(['ignored', 'thrown'] as const)(
    'keeps what it can on the display when the page owed memory before and the surface %s on emptying',
    (mode) => {
      owePreviously();
      plan.failFills = 1;
      plan.refuseFilled = mode;

      expect(render('display').done).toBe(true);

      expect(owed()).toBe(true);
    }
  );

  it.each(['ignored', 'thrown'] as const)(
    'is refused in a file when the page owed memory before and the surface %s on emptying',
    (mode) => {
      owePreviously();
      plan.failFills = 1;
      plan.refuseFilled = mode;

      const { done, target } = render('export');

      expect(done).toBe(false);
      expect(isFlat(target, RED)).toBe(false);
    }
  );

  it('control: writes a file whose shape has no geometry to draw while the page owes nothing', () => {
    const base = shapeLayer();
    const unusable = {
      ...base,
      source: { ...base.source!, args: { ...(base.source as { args: object }).args, end: { x: Number.NaN, y: 0 } } },
    } as Layer;

    const { done } = render('export', [unusable]);

    expect(done).toBe(true);
    expect(owed()).toBe(false);
  });

  it.each(['ignored', 'thrown'] as const)(
    'still writes a file whose other layers are not shapes when the page owed memory before and the surface %s on emptying',
    (mode) => {
      owePreviously();
      plan.failFills = 1;
      plan.refuseFilled = mode;
      // The shape holds a raster it can draw; the blank layer has nothing, as it never did.
      const held = shapeLayer({ tmpCanvas: lent(BLUE) });

      const { done, target } = render('export', [held, blankLayer()]);

      expect(done).toBe(true);
      expect(isFlat(target, BLUE)).toBe(true);
      expect(owed()).toBe(true);
    }
  );
});

describe('a renderer with no offscreen canvas, where a DOM canvas takes its size in two steps', () => {
  const SIZE_REFUSED = ['width', 'height'] as const;
  const withoutOffscreen = () => vi.stubGlobal('OffscreenCanvas', undefined);

  it('control: draws the shape through a DOM canvas, gives it back, and owes nothing', () => {
    withoutOffscreen();
    const lender = lent(BLUE);

    expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(SIZE_REFUSED)(
    'gives the canvas back and goes on, owing nothing, when it refuses its %s and empties',
    (side) => {
      withoutOffscreen();
      plan.sizeRefused.add(`0:${side}`);
      const lender = lent(BLUE);

      expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

      expect(made).toHaveLength(1);
      expect(made.map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(false);
      expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
    }
  );

  /** The class is missing when the first surface is asked for and there for whatever is made after it. */
  const offscreenFromTheSecondRead = () => {
    let reads = 0;
    Object.defineProperty(globalThis, 'OffscreenCanvas', {
      configurable: true,
      get: () => (reads++ === 0 ? undefined : Surface),
    });
  };

  it.each(SIZE_REFUSED)('makes the raster again when it refuses its %s, empties, and nothing is cached', (side) => {
    offscreenFromTheSecondRead();
    plan.sizeRefused.add(`0:${side}`);

    expect(draw(shapeLayer())).toMatchObject({ drawn: true, isRed: true });

    expect(made).toHaveLength(2);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(owed()).toBe(false);
  });

  describe.each(SIZE_REFUSED)('a canvas that refuses its %s when it is sized', (refused) => {
    it.each(REFUSED)(
      'owes the canvas and makes nothing beside it when %s refuses %s to empty',
      (mode, _label, sides) => {
        withoutOffscreen();
        plan.sizeRefused.add(`0:${refused}`);
        refusing(0, sides, mode);
        const lender = lent(BLUE);

        expect(draw(shapeLayer({ tmpCanvas: lender }))).toMatchObject({ drawn: true, isBlue: true });

        expect(made).toHaveLength(1);
        expect(made.map(zeroings)).toEqual(['1w/1h']);
        expect(owed()).toBe(true);
        expect(pageView().retirementStarted(made[0]!)).toBe(true);
        expect(pageRefusesHeavyWork()).toBe(true);
        expect(untouched(lender)).toEqual([WIDTH, HEIGHT]);
        healAndSettle(made[0]!);
      }
    );

    it.each(REFUSED)(
      'draws nothing and makes nothing when %s refuses %s to empty and nothing is cached',
      (mode, _label, sides) => {
        withoutOffscreen();
        plan.sizeRefused.add(`0:${refused}`);
        refusing(0, sides, mode);

        expect(draw(shapeLayer())).toMatchObject({ drawn: false, isBlank: true });

        expect(made).toHaveLength(1);
        expect(owed()).toBe(true);
        healAndSettle(made[0]!);
      }
    );
  });
});

describe('the private copy a paint keeps of its target in a renderer with no offscreen canvas', () => {
  // The target is the first canvas, the staging surface the second, the private copy the third.
  it('control: takes the copy, paints, and owes nothing', () => {
    vi.stubGlobal('OffscreenCanvas', undefined);

    expect(drawLayersToCanvas(exportTarget(), [], frame, undefined, 1, false, 'display')).toBe(true);

    expect(made).toHaveLength(3);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)(
    'paints nothing and owes a copy that took its width, refused its height and will not empty (%s refuses %s)',
    (mode, _label, sides) => {
      vi.stubGlobal('OffscreenCanvas', undefined);
      plan.sizeRefused.add('2:height');
      refusing(2, sides, mode);
      const target = exportTarget();

      expect(drawLayersToCanvas(target, [], frame, undefined, 1, false, 'display')).toBe(false);

      expect(made).toHaveLength(3);
      expect(made[0]!.events).toEqual([]);
      expect(made.map(zeroings)[2]).toBe('1w/1h');
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(made[2]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);
      healAndSettle(made[2]!);
    }
  );

  it('paints nothing and owes nothing when the copy that refused its height empties', () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    plan.sizeRefused.add('2:height');
    const target = exportTarget();

    expect(drawLayersToCanvas(target, [], frame, undefined, 1, false, 'display')).toBe(false);

    expect(made).toHaveLength(3);
    expect(made[0]!.events).toEqual([]);
    expect(made.map(zeroings)[2]).toBe('1w/1h');
    expect(owed()).toBe(false);
  });
});
