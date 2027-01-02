import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeDocumentSample, drawLayerSource, drawLayersToCanvas, prepareLayersPaint } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas, installTrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A layer draw that succeeds can still leave a surface owed to the page: the shape was drawn, and the surface it was
 * drawn through would not empty. The paint or the sample that drew it must not go on to the next layer, or to the private
 * copy of the target, as if nothing were owed: each of those allocates beside the surface the page still holds. The paint
 * is refused with the target untouched (an export refuses rather than leaves the layer out), and the sample is refused and
 * given back. The rule is the page's, not the work's: a paint or a sample that meets memory the page already owes, after
 * the one retry every allocating producer asks for first, makes nothing at all; when that retry settles the debt it goes on.
 */

const WIDTH = 10;
const HEIGHT = 6;
const RED = [255, 0, 0, 255];

type Mode = 'healthy' | 'ignored' | 'thrown';

const plan = {
  /** What emptying a surface that a shape was drawn on does, until it is healed. */
  refuseFilled: null as Mode | null,
  /** `${surface}:${side}` of the surfaces made since the test began. */
  modes: new Map<string, Mode>(),
  healed: false,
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
          const refusal = plan.modes.get(`${this.index}:${side}`) ?? (this.filled ? plan.refuseFilled : null);
          const mode = value === 0 && !plan.healed ? (refusal ?? 'healthy') : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`surface ${this.index} refused ${side}`);
        },
      });
    }
    const fill = this.ctx.fillRect.bind(this.ctx);
    this.ctx.fillRect = (...args: Parameters<typeof fill>) => {
      this.filled = true;
      fill(...args);
    };
  }
}

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.refuseFilled = null;
  plan.modes.clear();
  plan.healed = false;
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

const position = { x: 0, y: 0, width: WIDTH, height: HEIGHT };

function shapeLayer(id: string): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: [],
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

const frame = documentFrameFromSize({ width: WIDTH, height: HEIGHT });
/** A target that takes the renderer's staging and restore, and does not have to be a DOM canvas. */
const target = () =>
  Object.assign(new Surface(WIDTH, HEIGHT), {
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    style: {},
  }) as unknown as HTMLCanvasElement;
const isFlat = (canvas: HTMLCanvasElement, colour: number[]) => {
  const { pixels } = (canvas as unknown as { ctx: { pixels: Uint8ClampedArray } }).ctx;
  return pixels.every((value, index) => value === colour[index % 4]);
};

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the surface');
  release?.();
  return release === null;
};
const heal = () => {
  plan.healed = true;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  expect(owed()).toBe(false);
};

/** An earlier draw left its surface owed, and it stays owed until the surface is healed. */
const owePreviously = () => {
  plan.modes.set('0:width', 'ignored');
  plan.modes.set('0:height', 'ignored');
  const destination = new PixelContext(WIDTH, HEIGHT);
  expect(drawLayerSource(destination as unknown as CanvasRenderingContext2D, shapeLayer('earlier'))).toBe(true);
  expect(owed()).toBe(true);
};

const REFUSALS = ['ignored', 'thrown'] as const;
const PURPOSES = ['display', 'export'] as const;

// Surfaces made by a paint, in order: the target, the staging canvas, then one sharp surface per shape, then the private copy.
describe('a paint whose layer draw left a surface owed', () => {
  const paint = (layers: readonly Layer[], purpose: 'display' | 'export') => {
    const canvas = target();
    return { done: drawLayersToCanvas(canvas, layers, frame, undefined, 1, false, purpose), canvas };
  };

  it.each(PURPOSES)(
    'control (%s): paints two shapes through a surface each and a private copy, and owes nothing',
    (purpose) => {
      const { done, canvas } = paint([shapeLayer('a'), shapeLayer('b')], purpose);

      expect(done).toBe(true);
      expect(isFlat(canvas, RED)).toBe(true);
      expect(made).toHaveLength(5);
      expect(owed()).toBe(false);
    }
  );

  describe.each(PURPOSES)('%s', (purpose) => {
    it.each(REFUSALS)(
      "makes nothing beside the first shape's surface and writes nothing when it %s on emptying",
      (mode) => {
        plan.refuseFilled = mode;

        const { done, canvas } = paint([shapeLayer('a'), shapeLayer('b')], purpose);

        expect(done).toBe(false);
        expect(isFlat(canvas, RED)).toBe(false);
        expect(canvas.width).toBe(WIDTH);
        // The target, the staging canvas and the one surface that is owed: no second shape surface, no private copy.
        expect(made).toHaveLength(3);
        expect(made[0]!.events).toEqual([]);
        expect(made.map(zeroings)[1]).toBe('1w/1h');
        expect(owed()).toBe(true);
        expect(pageView().retirementStarted(made[2]!)).toBe(true);
        expect(pageRefusesHeavyWork()).toBe(true);

        heal();
        const again = paint([shapeLayer('a'), shapeLayer('b')], purpose);
        expect(again.done).toBe(true);
        expect(isFlat(again.canvas, RED)).toBe(true);
      }
    );

    it.each(REFUSALS)('takes no private copy after the last layer when it %s on emptying', (mode) => {
      plan.refuseFilled = mode;

      const { done, canvas } = paint([shapeLayer('a')], purpose);

      expect(done).toBe(false);
      expect(made).toHaveLength(3);
      expect(made[0]!.events).toEqual([]);
      expect(isFlat(canvas, RED)).toBe(false);
      expect(owed()).toBe(true);
      heal();
    });

    it('is refused before anything is made while the page owes memory that one retry does not settle', () => {
      owePreviously();
      const before = made.length;

      const { done, canvas } = paint([shapeLayer('a'), shapeLayer('b')], purpose);

      expect(done).toBe(false);
      expect(isFlat(canvas, RED)).toBe(false);
      // Only the target the test made: no staging canvas, no shape surface, no private copy.
      expect(made.length - before).toBe(1);
      expect(made[before]!.events).toEqual([]);
      expect(owed()).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      heal();
      const again = paint([shapeLayer('a'), shapeLayer('b')], purpose);
      expect(again.done).toBe(true);
      expect(isFlat(again.canvas, RED)).toBe(true);
    });

    it('goes on when the one retry it asks for settles the memory that was owed', () => {
      owePreviously();
      // What made the surface refuse has passed: the page's retry at the start empties it.
      plan.healed = true;
      const before = made.length;

      const { done, canvas } = paint([shapeLayer('a'), shapeLayer('b')], purpose);

      expect(done).toBe(true);
      expect(isFlat(canvas, RED)).toBe(true);
      expect(made.length - before).toBe(5);
      expect(owed()).toBe(false);
    });
  });
});

describe('a sample whose layer draw left a surface owed', () => {
  // Surfaces made by a sample, in order: the sample, then one sharp surface per shape.
  it('control: composes two shapes and owes nothing', () => {
    const sample = composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame);

    expect(sample).not.toBeNull();
    expect(made).toHaveLength(3);
    expect(owed()).toBe(false);
  });

  it.each(REFUSALS)("is refused, and given back, when the first shape's surface %s on emptying", (mode) => {
    plan.refuseFilled = mode;

    const sample = composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame);

    expect(sample).toBeNull();
    // The sample and the one surface that is owed: no second shape surface.
    expect(made).toHaveLength(2);
    expect(made.map(zeroings)[0]).toBe('1w/1h');
    expect(owed()).toBe(true);
    expect(pageView().retirementStarted(made[1]!)).toBe(true);
    expect(pageRefusesHeavyWork()).toBe(true);

    heal();
    expect(composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame)).not.toBeNull();
  });

  it.each(REFUSALS)("is refused, and given back, when its last shape's surface %s on emptying", (mode) => {
    plan.refuseFilled = mode;

    expect(composeDocumentSample([shapeLayer('a')], frame)).toBeNull();

    expect(made).toHaveLength(2);
    expect(made.map(zeroings)[0]).toBe('1w/1h');
    expect(owed()).toBe(true);
    heal();
  });

  it('is refused before anything is made while the page owes memory that one retry does not settle', () => {
    owePreviously();
    const before = made.length;

    expect(composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame)).toBeNull();

    expect(made.length).toBe(before);
    expect(owed()).toBe(true);
    heal();
    expect(composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame)).not.toBeNull();
  });

  it('goes on when the one retry it asks for settles the memory that was owed', () => {
    owePreviously();
    plan.healed = true;
    const before = made.length;

    expect(composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame)).not.toBeNull();

    expect(made.length - before).toBe(3);
    expect(owed()).toBe(false);
  });
});

describe('the one retry a paint or a sample asks the page for', () => {
  it('is asked once at the start of a paint of two shapes, not again for each layer', () => {
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');

    expect(
      drawLayersToCanvas(target(), [shapeLayer('a'), shapeLayer('b')], frame, undefined, 1, false, 'display')
    ).toBe(true);

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('is asked once at the start of a sample of two shapes, not again for each layer', () => {
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');

    expect(composeDocumentSample([shapeLayer('a'), shapeLayer('b')], frame)).not.toBeNull();

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('is asked once by a refused paint, which does not call the owner to admit it', () => {
    owePreviously();
    const retry = vi.spyOn(openPhysicalScope(), 'retryUnsettledMemory');
    const admit = vi.fn(() => true);

    expect(prepareLayersPaint(target(), [shapeLayer('a')], frame, undefined, 1, false, { admit })).toBeNull();

    expect(retry).toHaveBeenCalledTimes(1);
    expect(admit).not.toHaveBeenCalled();
    heal();
  });
});

describe('a paint whose owner admits it and leaves memory owed in doing so', () => {
  it('makes no staging canvas, draws nothing and touches nothing', () => {
    const canvas = target();
    const before = made.length;
    const admit = () => {
      // The owner's own code drew something and its surface will not empty.
      plan.modes.set(`${made.length}:width`, 'ignored');
      plan.modes.set(`${made.length}:height`, 'ignored');
      drawLayerSource(new PixelContext(WIDTH, HEIGHT) as unknown as CanvasRenderingContext2D, shapeLayer('owner'));
      return true;
    };

    const result = prepareLayersPaint(canvas, [shapeLayer('a')], frame, undefined, 1, false, { admit });

    expect(result).toBeNull();
    // The target the test made, and the one surface the owner's draw left owed: no staging canvas, no shape surface.
    expect(made.length - before).toBe(1);
    expect(made[before - 1]!.events).toEqual([]);
    expect(owed()).toBe(true);
    heal();
  });
});
