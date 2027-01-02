import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import {
  TrackedCanvas,
  installTrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A retained shape is drawn through up to three temporary surfaces: the two that check a cached bitmap holds the shape
 * and nothing else, then the one it is drawn into. This file lists every way a surface can refuse a resize and holds the
 * renderer to four things for each of them, on the tracked canvas double (so a surface read after it was given back is
 * transparent, and every assignment is written down):
 *
 *  - every surface the renderer made is given back: each side is set to zero once, whatever the other side did, and
 *    whatever the other surfaces did;
 *  - a side that refused to be set to zero is the only one left standing;
 *  - the picture is the one the unharmed renderer draws: the shape where it can be drawn, otherwise the cached raster,
 *    and a refusal to release never replaces either with its error;
 *  - a surface that was never handed on is given back by whoever made it and by nobody else.
 */

const WIDTH = 10;
const HEIGHT = 6;
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const GREEN = [0, 255, 0, 255];

type Dimension = 'width' | 'height';
/** `size` is an assignment of the surface's size, `release` the assignment of zero. */
type Phase = 'size' | 'release' | 'any';
type Refusal = { surface: number; dimension: Dimension; phase: Phase };

let refusals: Refusal[] = [];
let withoutContext: number[] = [];

/** The tracked canvas, refusing the assignments the case names and answering no context where it is told to. */
class Surface extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    for (const dimension of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, dimension)!;
      Object.defineProperty(this, dimension, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const phase = value === 0 ? 'release' : 'size';
          const refused = refusals.some(
            (entry) =>
              entry.surface === this.index &&
              entry.dimension === dimension &&
              (entry.phase === 'any' || entry.phase === phase)
          );
          if (refused) {
            this.record(`set-${dimension}:${value}`);
            throw new Error(`surface ${this.index} refused ${dimension} ${value}`);
          }
          own.set!.call(this, value);
        },
      });
    }
  }

  override getContext() {
    return withoutContext.includes(this.index) ? (null as never) : super.getContext();
  }
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  refusals = [];
  withoutContext = [];
  // The pixel double draws a filled rectangle but has no `strokeRect`, which a rectangle shape also calls.
  Object.defineProperty(PixelContext.prototype, 'strokeRect', { configurable: true, value: () => undefined });
});

afterEach(() => {
  refusals = [];
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (PixelContext.prototype as unknown as Record<string, unknown>).strokeRect;
});

function install(options: { domOnly?: boolean; standInFails?: boolean } = {}) {
  const made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', options.domOnly ? undefined : Surface);
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    if (options.standInFails) throw new Error('no canvas can be made');
    return new Surface(WIDTH, HEIGHT) as unknown as HTMLCanvasElement;
  }) as typeof createElement);
  return made;
}

const pixels = (colour: number[]) => {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) data.set(colour, index * 4);
  return data;
};

const position = { x: 0, y: 0, width: WIDTH, height: HEIGHT };

function shapeLayer(cache: { bitmap?: number[]; tmpCanvas?: number[] }): Layer {
  const raster = (colour: number[]) => ({ width: WIDTH, height: HEIGHT, pixels: pixels(colour) });
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: cache.bitmap ? { ...raster(cache.bitmap), close() {} } : null,
    tmpCanvas: cache.tmpCanvas ? raster(cache.tmpCanvas) : null,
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

/** Draws the layer on a destination of its own and reports what came back. */
function draw(layer: Layer) {
  const destination = new PixelContext(WIDTH, HEIGHT);
  const drawn = drawLayerSource(destination as unknown as CanvasRenderingContext2D, layer);
  const picture = Array.from(destination.pixels);
  const flat = (colour: number[]) => picture.every((value, index) => value === colour[index % 4]);
  return {
    drawn,
    picture,
    isRed: flat(RED),
    isBlue: flat(BLUE),
    isGreen: flat(GREEN),
    isBlank: picture.every((v) => !v),
  };
}

const given = (made: readonly TrackedCanvas[]) => made.map(zeroings);

/** Whether each side of each surface was left standing: only a side that refused to be released is. */
function leftStanding(made: readonly TrackedCanvas[]) {
  return made.map((canvas) => [canvas.width !== 0, canvas.height !== 0]);
}

/** What `leftStanding` must say for these refusals. */
function expectedStanding(count: number, list: Refusal[]) {
  const refused = (surface: number, dimension: Dimension) =>
    list.some((entry) => entry.surface === surface && entry.dimension === dimension && entry.phase !== 'size');
  return Array.from({ length: count }, (_, surface) => [refused(surface, 'width'), refused(surface, 'height')]);
}

const REFUSE_RELEASE = [
  [],
  [{ dimension: 'width' }],
  [{ dimension: 'height' }],
  [{ dimension: 'width' }, { dimension: 'height' }],
] as const;
const NAMES = ['releases', 'refuses its width', 'refuses its height', 'refuses both'];

/** Every way each of `count` surfaces can refuse its release: 4 ** count lists. */
function releaseRefusals(count: number): { name: string; list: Refusal[] }[] {
  const out: { name: string; list: Refusal[] }[] = [];
  for (let code = 0; code < 4 ** count; code += 1) {
    const list: Refusal[] = [];
    const names: string[] = [];
    for (let surface = 0; surface < count; surface += 1) {
      const option = Math.floor(code / 4 ** surface) % 4;
      names.push(`#${surface} ${NAMES[option]}`);
      for (const entry of REFUSE_RELEASE[option]!) list.push({ surface, dimension: entry.dimension, phase: 'release' });
    }
    out.push({ name: names.join(', '), list });
  }
  return out;
}

describe('the surface the shape is drawn into, with a cached raster beside it', () => {
  it.each(releaseRefusals(1))('draws the shape and gives the surface back when it %#: $name', ({ list }) => {
    const made = install();
    refusals = list;

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isRed: true });
    expect(made).toHaveLength(1);
    expect(given(made)).toEqual(['1w/1h']);
    expect(leftStanding(made)).toEqual(expectedStanding(made.length, list));
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it.each(releaseRefusals(1))('keeps the cached raster when the shape fails and the surface %#: $name', ({ list }) => {
    const made = install();
    refusals = list;
    vi.spyOn(PixelContext.prototype, 'fillRect').mockImplementation(() => {
      throw new Error('draw refused');
    });

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isBlue: true });
    expect(given(made)).toEqual(['1w/1h']);
    expect(leftStanding(made)).toEqual(expectedStanding(made.length, list));
  });

  it('keeps the cached raster when the destination refuses the shape, and still gives the surface back', () => {
    const made = install();
    refusals = [{ surface: 0, dimension: 'height', phase: 'release' }];
    const destination = new PixelContext(WIDTH, HEIGHT);
    const drawImage = destination.drawImage.bind(destination);
    let calls = 0;
    vi.spyOn(destination, 'drawImage').mockImplementation((source: unknown, ...rest: number[]) => {
      calls += 1;
      if (calls === 1) throw new Error('destination refused the shape');
      drawImage(source, ...rest);
    });

    const drawn = drawLayerSource(destination as unknown as CanvasRenderingContext2D, shapeLayer({ tmpCanvas: BLUE }));

    expect(drawn).toBe(true);
    expect(calls).toBe(2);
    expect(Array.from(destination.pixels).every((value, index) => value === BLUE[index % 4])).toBe(true);
    expect(given(made)).toEqual(['1w/1h']);
  });
});

describe('the two surfaces that check a cached bitmap, and the one the shape is drawn into', () => {
  it.each(releaseRefusals(3))('draws the shape and gives all three back when %#: $name', ({ list }) => {
    const made = install();
    refusals = list;

    const result = draw(shapeLayer({ bitmap: RED }));

    expect(result).toMatchObject({ drawn: true, isRed: true });
    expect(made).toHaveLength(3);
    expect(given(made)).toEqual(['1w/1h', '1w/1h', '1w/1h']);
    expect(leftStanding(made)).toEqual(expectedStanding(made.length, list));
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it.each(releaseRefusals(2))(
    'draws the cached bitmap that is not only the shape and gives both back when %#: $name',
    ({ list }) => {
      const made = install();
      refusals = list;

      const result = draw(shapeLayer({ bitmap: GREEN }));

      expect(result).toMatchObject({ drawn: true, isGreen: true });
      expect(made).toHaveLength(2);
      expect(given(made)).toEqual(['1w/1h', '1w/1h']);
      expect(leftStanding(made)).toEqual(expectedStanding(made.length, list));
    }
  );

  it('gives the first surface back when the second has no way to be drawn on', () => {
    const made = install();
    withoutContext = [1, 2];
    refusals = [{ surface: 0, dimension: 'width', phase: 'release' }];

    const result = draw(shapeLayer({ bitmap: RED }));

    // Source #0, compare #1 without a context, its stand-in #2 without one either: no check, so no shape either.
    expect(result.drawn).toBe(true);
    expect(given(made)).toEqual(['1w/1h', '1w/1h', '1w/1h']);
    expect(leftStanding(made)).toEqual(expectedStanding(made.length, refusals));
  });

  it('gives both back when drawing the shape for the check throws', () => {
    const made = install();
    refusals = [{ surface: 1, dimension: 'height', phase: 'release' }];
    vi.spyOn(PixelContext.prototype, 'fillRect').mockImplementation(() => {
      throw new Error('draw refused');
    });

    const result = draw(shapeLayer({ bitmap: RED }));

    expect(result.drawn).toBe(true);
    expect(given(made)).toEqual(['1w/1h', '1w/1h']);
  });
});

describe('a stand-in canvas for a surface that has no 2d context', () => {
  /** The first surface answers no context, so the DOM canvas is #1. */
  const PLAN = [
    ['it takes its size and releases', []],
    ['the stand-in refuses its width on release', [{ surface: 1, dimension: 'width', phase: 'release' }]],
    ['the stand-in refuses its height on release', [{ surface: 1, dimension: 'height', phase: 'release' }]],
  ] as const;
  /** A first surface that will not empty is still held: no stand-in is made beside it. */
  const FIRST_OWED = [
    ['its width', [{ surface: 0, dimension: 'width', phase: 'release' }]],
    ['its height', [{ surface: 0, dimension: 'height', phase: 'release' }]],
    [
      'both sides',
      [
        { surface: 0, dimension: 'width', phase: 'release' },
        { surface: 0, dimension: 'height', phase: 'release' },
      ],
    ],
  ] as const;

  it.each(PLAN)('draws the shape on it when %s', (_label, list) => {
    const made = install();
    withoutContext = [0];
    refusals = [...list];

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isRed: true });
    expect(made).toHaveLength(2);
    // The stand-in is the one that is handed on and the first surface the one that is dropped: each once, neither twice.
    expect(given(made)).toEqual(['1w/1h', '1w/1h']);
    expect(leftStanding(made)).toEqual(expectedStanding(made.length, [...list]));
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it.each(FIRST_OWED)(
    'makes no stand-in while the first surface refuses %s on release, draws the cached raster, and owes the surface',
    (_label, list) => {
      const made = install();
      withoutContext = [0];
      refusals = [...list];

      const result = draw(shapeLayer({ tmpCanvas: BLUE }));

      expect(result).toMatchObject({ drawn: true, isBlue: true });
      expect(made).toHaveLength(1);
      expect(given(made)).toEqual(['1w/1h']);
      expect(leftStanding(made)).toEqual(expectedStanding(1, [...list]));
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('a producer beside the surface')).toBeNull();

      // Healed, the one retry settles it, and the page takes heavy work again.
      refusals = [];
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      pageView().holdHeavy('a producer after the retry')?.();
    }
  );

  it.each([
    ['its width is refused', 'width'],
    ['its height is refused, after it took the width', 'height'],
  ] as const)('is given back, and the cached raster drawn, when %s', (_label, dimension) => {
    const made = install();
    withoutContext = [0];
    refusals = [{ surface: 1, dimension, phase: 'size' }];

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isBlue: true });
    expect(made).toHaveLength(2);
    expect(given(made)).toEqual(['1w/1h', '1w/1h']);
    // Whatever the stand-in had taken is gone: it is zero on both sides.
    expect(made.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    const sizes = made[1]!.events
      .filter(({ kind }) => !kind.startsWith('set-') || !kind.endsWith(':0'))
      .map(({ kind }) => kind);
    expect(sizes).toEqual(dimension === 'width' ? ['set-width:10'] : ['set-width:10', 'set-height:6']);
  });

  it.each([
    ['its width is refused', 'width'],
    ['its height is refused', 'height'],
  ] as const)('is given back once, with every release refused too, when %s', (_label, dimension) => {
    const made = install();
    withoutContext = [0];
    refusals = [
      { surface: 1, dimension, phase: 'size' },
      { surface: 1, dimension: 'width', phase: 'release' },
    ];

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isBlue: true });
    expect(given(made)).toEqual(['1w/1h', '1w/1h']);
  });

  it('is given back once when it answers no context either', () => {
    const made = install();
    withoutContext = [0, 1];
    refusals = [{ surface: 1, dimension: 'height', phase: 'release' }];

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isBlue: true });
    expect(made).toHaveLength(2);
    expect(given(made)).toEqual(['1w/1h', '1w/1h']);
    expect(made[1]!.width).toBe(0);
    expect(made[1]!.height).toBe(6);
  });
});

describe('a surface that has no 2d context and no stand-in to take its place', () => {
  it.each(releaseRefusals(1))('is given back once, and the cached raster drawn, when it %#: $name', ({ list }) => {
    const made = install({ standInFails: true });
    withoutContext = [0];
    refusals = [...list];

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(result).toMatchObject({ drawn: true, isBlue: true });
    expect(made).toHaveLength(1);
    expect(given(made)).toEqual(['1w/1h']);
    expect(usesAfterRelease(made)).toEqual([]);
  });
});

describe('a renderer with no offscreen canvas at all', () => {
  it.each([
    ['takes its size', []],
    ['refuses its width', [{ surface: 0, dimension: 'width', phase: 'size' }]],
    ['takes its width and refuses its height', [{ surface: 0, dimension: 'height', phase: 'size' }]],
    ['takes its size and refuses its release', [{ surface: 0, dimension: 'width', phase: 'release' }]],
  ] as const)('gives the DOM canvas back exactly once when it %s', (_label, list) => {
    const made = install({ domOnly: true });
    refusals = [...list];
    const sized = list.length === 0 || list[0]!.phase === 'release';

    const result = draw(shapeLayer({ tmpCanvas: BLUE }));

    expect(made).toHaveLength(1);
    expect(given(made)).toEqual(['1w/1h']);
    expect(result).toMatchObject(sized ? { drawn: true, isRed: true } : { drawn: true, isBlue: true });
  });
});
