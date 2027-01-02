/**
 * PEWORK-2230: the scratch canvases of a shape are emptied without looking. In the strict paint (`prepareLayersPaint`)
 * one that will not empty is not recorded, and the paint goes on to allocate, compare, copy and write. A verdict from a
 * finished comparison is right whatever the reset does. The one from a thrown read is a separate defect, stated in (b).
 *
 * `it.fails` states what is wanted; make each ordinary once it holds. Every one has a `[setup]` companion that runs the
 * same schedule and stays green after a fix. The `it.fails` body returns early when the setup breaks, so only its own
 * comparison can satisfy it.
 *
 * The refused reset (throwing or ignored), the failed read and the failed fill are set by hand: no real browser is shown
 * here to refuse a zero. A canvas with no 2D context does happen, but not together with such a refusal as far as known.
 *
 * A row that holds is an ordinary test (`fixedDefect`). `drawLayerSource` now gives back the surface it draws a sharp shape
 * through with an exact receipt: one that will not empty stays owed to the page, and nothing is allocated beside it (no
 * stand-in canvas, no rematerialised raster), so it draws the raster the layer already holds, or nothing. A paint whose
 * layer draw left a surface owed stops there, before the next layer or the copy of the target, and writes nothing.
 * `layer-renderer.shape-scratch*.test.ts` pin the rest: a reset that is refused never changes the picture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prepareLayersPaint } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { installPixelCanvasElement, PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

const WIDTH = 10;
const HEIGHT = 6;
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];
const HOWS = ['throw', 'are ignored'] as const;

/** What the next paint is made to do, by the order the offscreen surfaces are made. */
const fault = {
  how: 'throw' as (typeof HOWS)[number],
  refused: new Set<number>(),
  noContext: new Set<number>(),
  readThrows: new Set<number>(),
  fillThrows: new Set<number>(),
};
const fired: string[] = [];
/** Surfaces that took a copy of the target. */
const copies: number[] = [];
/** Every source drawn onto any context. */
const drawn: unknown[] = [];
const dom: HTMLCanvasElement[] = [];
const create = document.createElement.bind(document);
let surfaces: readonly TrackedCanvas[] = [];
let target: HTMLCanvasElement;
let reads = 0;

class Surface extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    for (const axis of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, axis)!;
      Object.defineProperty(this, axis, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value === 0 && fault.refused.has(this.index)) {
            this.record(`set-${axis}:0`);
            fired.push(`reset#${this.index}`);
            if (fault.how === 'throw') throw new Error('cannot empty');
            return;
          }
          own.set!.call(this, value);
        },
      });
    }
    const context = this.ctx;
    const read = context.getImageData.bind(context);
    context.getImageData = (...args: Parameters<typeof read>) => {
      reads += 1;
      if (fault.readThrows.has(this.index)) {
        fired.push(`read#${this.index}`);
        throw new Error('read refused');
      }
      return read(...args);
    };
    const fill = context.fillRect.bind(context);
    context.fillRect = (...args: Parameters<typeof fill>) => {
      if (fault.fillThrows.has(this.index)) {
        fired.push(`fill#${this.index}`);
        throw new Error('fill refused');
      }
      fill(...args);
    };
    const draw = context.drawImage.bind(context);
    context.drawImage = (source: unknown, ...rest: number[]) => {
      if (source === target) copies.push(this.index);
      draw(source, ...rest);
    };
  }

  override getContext() {
    if (fault.noContext.has(this.index)) {
      fired.push(`context#${this.index}`);
      return null as never;
    }
    return super.getContext();
  }
}

const proto = PixelContext.prototype as unknown as Record<string, unknown>;

beforeEach(() => {
  fault.how = 'throw';
  for (const set of [fault.refused, fault.noContext, fault.readThrows, fault.fillThrows]) set.clear();
  fired.length = copies.length = drawn.length = dom.length = 0;
  reads = 0;
  // The pixel double has no `strokeRect`, and no `getTransform` for the renderer to take the output scale from.
  proto.strokeRect = () => undefined;
  proto.getTransform = function (this: { matrix: number[] }) {
    const [a, b, c, d, e, f] = this.matrix;
    return { a, b, c, d, e, f };
  };
  const draw = PixelContext.prototype.drawImage;
  vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (
    this: PixelContext,
    source: unknown,
    ...rest: number[]
  ) {
    drawn.push(source);
    draw.call(this, source, ...rest);
  });
  surfaces = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', Surface);
  installPixelCanvasElement();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const element = create(tag);
    if (element instanceof HTMLCanvasElement) dom.push(element);
    return element;
  }) as typeof document.createElement);
});

afterEach(() => {
  fault.refused.clear();
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  clearTextRasterCache();
  delete proto.strokeRect;
  delete proto.getTransform;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A raster the layer lends to the paint. Every write of its size is listed. */
function borrowed(colour: readonly number[], closable = false) {
  const pixels = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set(colour, index);
  const writes: string[] = [];
  const raster = { pixels, writes, ...(closable ? { close: () => writes.push('close') } : {}) };
  for (const [axis, size] of [
    ['width', WIDTH],
    ['height', HEIGHT],
  ] as const) {
    Object.defineProperty(raster, axis, { get: () => size, set: (value) => writes.push(`${axis}:${value}`) });
  }
  return raster as unknown as ImageBitmap & { writes: string[] };
}

const shapeArgs = {
  toolName: 'shape',
  figure: 'rectangle',
  alpha: 1,
  color: '#000000',
  backgroundColor: '#ff0000',
  hasFill: true,
  lineWidth: 2,
  start: { x: 0, y: 0 },
  end: { x: WIDTH, y: HEIGHT },
};

function shapeLayer(overrides: Partial<Layer> = {}): Layer {
  const pos = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'tool', pos, args: shapeArgs },
    ...overrides,
  } as unknown as Layer;
}

/** A layer whose cache holds the shape and nothing else: checked by two surfaces, then drawn through a third. */
const checked = (colour = RED) => shapeLayer({ bitmap: borrowed(colour, true) });
/** A layer with a working raster and no bitmap: drawn sharp through one surface. */
const sharp = () => shapeLayer({ tmpCanvas: borrowed(BLUE) as never });
/** A layer with a move and no cache: the shape tool makes its raster again. */
const rematerialised = () =>
  shapeLayer({
    operations: [
      { id: 'move', kind: 'affine-transform', enabled: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } },
    ] as never,
  });

const pixelAt = (x: number, y: number) =>
  Array.from(target.getContext('2d')!.getImageData(x, y, 1, 1).data as Uint8ClampedArray);

/** One strict paint of `layers` over a BLUE 4x3 target, accepted if it stands. */
function paint(layers: Layer[], scale = 1) {
  target = create('canvas');
  target.width = 4;
  target.height = 3;
  const context = target.getContext('2d')!;
  context.fillStyle = 'rgb(0,0,255)';
  context.fillRect(0, 0, 4, 3);
  const result = prepareLayersPaint(
    target,
    layers,
    documentFrameFromSize({ width: 10, height: 6 }),
    undefined,
    scale,
    true
  );
  const kind = result?.kind ?? null;
  if (result?.kind === 'prepared') result.accept();
  const data = target.getContext('2d')!.getImageData(0, 0, target.width, target.height).data;
  const retained = surfaces.filter((surface) => surface.width > 0 || surface.height > 0);
  return {
    kind,
    untouched: target.width === 4 && target.height === 3 && data.every((value, index) => value === BLUE[index % 4]),
    retained,
    unrecorded: retained.filter((surface) => !openPhysicalScope().retirementStarted(surface)).map(({ index }) => index),
  };
}

type Painted = ReturnType<typeof paint>;

/** Surfaces made to check or draw layers: all but the copy of the target. */
const layerSurfaces = () => surfaces.filter(({ index }) => !copies.includes(index)).length;

/**
 * One open defect. `run` arranges and paints, `reached` says the schedule happened, `read` is what is compared. An error
 * in `run` or `reached` fails the `[setup]` case and makes the `it.fails` case return, which reports it as failed too.
 */
function openDefect<T>(
  name: string,
  run: () => T,
  reached: (seen: T) => void,
  read: (seen: T) => unknown,
  wanted: unknown
) {
  it(`[setup] ${name}`, () => {
    reached(run());
  });
  it.fails(name, () => {
    let actual: unknown;
    try {
      const seen = run();
      reached(seen);
      actual = read(seen);
    } catch {
      return;
    }
    expect(actual).toEqual(wanted);
  });
}

/** A row that holds now: the same schedule as an open one, as an ordinary test. */
function fixedDefect<T>(
  name: string,
  run: () => T,
  reached: (seen: T) => void,
  read: (seen: T) => unknown,
  wanted: unknown
) {
  it(name, () => {
    const seen = run();
    reached(seen);
    expect(read(seen)).toEqual(wanted);
  });
}

describe('PEWORK-2230 (a): the first surface has no context and will not empty', () => {
  describe.each(HOWS)('its setters %s on emptying', (how) => {
    describe.each([
      ['the comparison surface', checked],
      ['the sharp render surface', sharp],
    ] as const)('%s', (_label, layer) => {
      const run = () => {
        fault.how = how;
        fault.noContext.add(0);
        fault.refused.add(0);
        return paint([layer()]);
      };
      const reached = (seen: Painted) => {
        expect(fired).toContain('context#0');
        expect(fired).toContain('reset#0');
        expect(seen.retained.map(({ index }) => index)).toEqual([0]);
      };
      fixedDefect('allocates no stand-in canvas', run, reached, () => dom.length, 1);
      fixedDefect('copies nothing of the target', run, reached, () => copies, []);
      fixedDefect('writes nothing to the target', run, reached, (seen) => seen.untouched, true);
      fixedDefect('leaves the page owing that surface', run, reached, (seen) => seen.unrecorded, []);
    });

    fixedDefect(
      'makes no comparison',
      () => {
        fault.how = how;
        fault.noContext.add(0);
        fault.refused.add(0);
        return paint([checked()]);
      },
      () => expect(fired).toContain('reset#0'),
      () => reads,
      0
    );
  });
});

describe('PEWORK-2230 (b): a comparison surface will not empty', () => {
  const schedules = HOWS.flatMap((how) =>
    (
      [
        ['the source surface', [0]],
        ['the tile surface', [1]],
        ['both surfaces', [0, 1]],
      ] as const
    ).map(([which, refused]) => ({ how, which, refused }))
  );

  describe.each(schedules)('$which: setters $how', ({ how, refused }) => {
    const first = () => {
      fault.how = how;
      for (const index of refused) fault.refused.add(index);
      return paint([checked()]);
    };
    const reached = (seen: Painted) => {
      expect(seen.retained.map(({ index }) => index)).toEqual(refused);
      expect(seen.retained.every(({ width, height }) => width > 0 && height > 0)).toBe(true);
    };

    openDefect('records every canvas it could not empty', first, reached, (seen) => seen.unrecorded, []);

    openDefect(
      'frees every retained canvas on the page retry',
      first,
      reached,
      (seen) => {
        fault.refused.clear();
        openPhysicalScope().retryUnsettledMemory();
        return seen.retained.map(({ width, height }) => width * height * 4);
      },
      refused.map(() => 0)
    );
  });

  describe.each(HOWS.flatMap((how) => [0, 1].map((failed) => ({ how, failed, which: failed ? 'tile' : 'source' }))))(
    'the $which read throws and both setters $how',
    ({ how, failed }) => {
      openDefect(
        'records every canvas it could not empty',
        () => {
          fault.how = how;
          fault.refused.add(0).add(1);
          fault.readThrows.add(failed);
          return paint([checked()]);
        },
        (seen) => {
          expect(fired).toContain(`read#${failed}`);
          expect(seen.retained.map(({ index }) => index)).toEqual([0, 1]);
        },
        (seen) => seen.unrecorded,
        []
      );
    }
  );

  /** Apart from the reset: a check that threw is stored as "the cache is more than the shape" for that bitmap. */
  describe.each([0, 1])('the read of comparison surface %i throws and every canvas empties', (failed) => {
    openDefect(
      'caches no verdict: the next paint compares again',
      () => {
        fault.readThrows.add(failed);
        const layer = checked();
        return { layer, painted: paint([layer]) };
      },
      (seen) => {
        expect(fired).toContain(`read#${failed}`);
        expect(seen.painted.retained).toEqual([]);
      },
      (seen) => {
        fault.readThrows.clear();
        reads = 0;
        paint([seen.layer]);
        return reads > 0;
      },
      true
    );
  });
});

describe('PEWORK-2230 (c): a refused reset does not stop the next stage', () => {
  describe.each(HOWS)('the setters %s on emptying', (how) => {
    const refusing = (indexes: number[], layers: () => Layer[]) => () => {
      fault.how = how;
      for (const index of indexes) fault.refused.add(index);
      return paint(layers());
    };
    const retains = (indexes: number[]) => (seen: Painted) => {
      for (const index of indexes) expect(fired).toContain(`reset#${index}`);
      expect(seen.retained.map(({ index }) => index)).toEqual(indexes);
    };

    describe.each([
      ['a sharp render', sharp],
      ['a rematerialised raster', rematerialised],
    ] as const)('after %s', (_label, layer) => {
      const run = refusing([0], () => [layer()]);
      fixedDefect('copies nothing of the target', run, retains([0]), () => copies, []);
      fixedDefect('writes nothing to the target', run, retains([0]), (seen) => seen.untouched, true);
      fixedDefect('leaves the page owing that surface', run, retains([0]), (seen) => seen.unrecorded, []);
      // A second layer of the same kind would take surface #1.
      fixedDefect(
        'makes no surface for the next layer',
        refusing([0], () => [layer(), layer()]),
        retains([0]),
        layerSurfaces,
        1
      );
    });

    openDefect(
      'makes no sharp render surface after the two comparison surfaces',
      refusing([0, 1], () => [checked()]),
      retains([0, 1]),
      layerSurfaces,
      2
    );

    describe('a sharp render whose fill throws', () => {
      const run = () => {
        fault.fillThrows.add(0);
        return { painted: refusing([0], () => [shapeLayer()])() };
      };
      const reached = (seen: { painted: Painted }) => {
        expect(fired).toContain('fill#0');
        retains([0])(seen.painted);
      };
      fixedDefect('does not go on to rematerialise the layer', run, reached, layerSurfaces, 1);

      openDefect(
        'does not go on to draw the cached raster',
        () => {
          fault.fillThrows.add(0);
          const cache = borrowed(BLUE);
          return { cache, painted: refusing([0], () => [shapeLayer({ tmpCanvas: cache as never })])() };
        },
        reached,
        ({ cache }) => drawn.includes(cache),
        false
      );
    });
  });
});

describe('PEWORK-2230 (d): controls that hold today', () => {
  it('has no context on the first surface: the stand-in takes its place and the paint stands', () => {
    fault.noContext.add(0);
    const seen = paint([sharp()]);
    expect(fired).toEqual(['context#0']);
    expect(dom).toHaveLength(2);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(pixelAt(0, 0)).toEqual(RED);
  });

  it('draws a sharp shape at its position, its alpha and the backing scale, and empties what it made', () => {
    const pos = { x: 2, y: 1, width: 5, height: 3 };
    const source = { kind: 'tool', pos, args: { ...shapeArgs, end: { x: 5, y: 3 } } };
    const seen = paint([shapeLayer({ pos, source: source as never, opacity: 0.5 })], 2);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect([target.width, target.height]).toEqual([20, 12]);
    // Sharp surface at twice the layer size, then the copy of the old 4x3 target.
    expect(surfaces.map(({ constructedAs }) => constructedAs)).toEqual([
      [10, 6],
      [4, 3],
    ]);
    expect(pixelAt(4, 2)).toEqual([255, 0, 0, 128]);
    expect(pixelAt(13, 7)).toEqual([255, 0, 0, 128]);
    for (const [x, y] of [
      [3, 2],
      [4, 1],
      [14, 7],
      [13, 8],
    ] as const) {
      expect(pixelAt(x, y)).toEqual(CLEAR);
    }
    expect(surfaces.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
  });

  it('draws an exact cache hit without comparing again', () => {
    const layer = checked();
    paint([layer]);
    expect(reads).toBeGreaterThan(0);
    const before = surfaces.length;
    reads = 0;
    const seen = paint([layer]);
    expect(reads).toBe(0);
    // The sharp surface and the copy of the target only.
    expect(surfaces).toHaveLength(before + 2);
    expect(seen.retained).toEqual([]);
    expect(pixelAt(0, 0)).toEqual(RED);
  });

  it('draws the cached raster when it is not the shape alone', () => {
    const layer = checked(GREEN);
    const seen = paint([layer]);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(reads).toBeGreaterThan(0);
    expect(drawn).toContain(layer.bitmap);
    expect(pixelAt(0, 0)).toEqual(GREEN);
  });

  it('draws the cached raster when the sharp render fails', () => {
    fault.fillThrows.add(0);
    const seen = paint([sharp()]);
    expect(fired).toEqual(['fill#0']);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(pixelAt(0, 0)).toEqual(BLUE);
    expect([target.width, target.height]).toEqual([10, 6]);
  });

  it('rematerialises a moved shape and gives its raster back once', () => {
    const seen = paint([rematerialised()]);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(surfaces.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(pixelAt(0, 0)).toEqual(RED);
  });

  it('makes nothing for a hidden layer and shows nothing of a transparent one', () => {
    expect(paint([shapeLayer({ visible: false })]).kind).toBe('prepared');
    // Only the copy of the target.
    expect(surfaces).toHaveLength(1);
    expect(pixelAt(0, 0)).toEqual(CLEAR);

    const seen = paint([shapeLayer({ opacity: 0 })]);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(pixelAt(0, 0)).toEqual(CLEAR);
  });

  it('draws the raster of a layer whose source is unavailable', () => {
    const cache = borrowed(GREEN, true);
    const seen = paint([shapeLayer({ source: undefined, bitmap: cache, tmpCanvas: borrowed(GREEN) as never })]);
    expect(seen).toMatchObject({ kind: 'prepared', retained: [] });
    expect(pixelAt(0, 0)).toEqual(GREEN);
    expect(cache.writes).toEqual([]);
  });

  it('refuses the strict paint of a shape with no geometry and no raster, writing nothing', () => {
    const pos = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
    const source = { kind: 'tool', pos, args: { ...shapeArgs, start: undefined } };
    const seen = paint([shapeLayer({ source: source as never })]);
    expect(seen).toMatchObject({ kind: null, untouched: true, retained: [] });
    expect(surfaces).toHaveLength(0);
  });

  it('never resizes or closes a raster the layer lends', () => {
    const bitmap = borrowed(RED, true);
    const tmp = borrowed(BLUE);
    const other = borrowed(GREEN, true);
    expect(
      paint([shapeLayer({ bitmap }), shapeLayer({ tmpCanvas: tmp as never }), shapeLayer({ bitmap: other })]).kind
    ).toBe('prepared');
    expect([bitmap.writes, tmp.writes, other.writes]).toEqual([[], [], []]);
  });

  it('leaves the canvas the text cache keeps at its size', () => {
    const args = {
      toolName: 'text',
      text: 'a',
      align: 'left',
      bold: false,
      italic: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 4,
      lineHeight: 1,
      rect: null,
    };
    const pos = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
    expect(paint([shapeLayer({ source: { kind: 'tool', pos, args } as never })]).kind).toBe('prepared');
    const text = surfaces[0]!;
    expect(textRasterCacheHoldings()).toContain(text);
    expect(drawn).toContain(text);
    expect(zeroings(text)).toBe('0w/0h');
    expect([text.width, text.height]).toEqual([10, 6]);
  });
});
