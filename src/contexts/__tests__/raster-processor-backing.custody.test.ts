/**
 * Custody of the canvases an Eraser call makes on a layer that has a physical backing, over the REAL Eraser, the REAL
 * backing capture and restoration, and tracked canvases.
 *
 * The books: the call makes one coverage canvas for the built-in Eraser and no copy of anything into it, and gives it
 * back, each side once, after the restoration read it and never before; the processed raster, the backing, the layer's
 * own raster and everything the caller holds keep their size and are never touched; the restored backing is bit for bit
 * what an independent statement of the rule gives, whether or not a size setter refuses; and a failure anywhere is
 * reported as itself. Any other processor is handed an opaque input, which the call owns, and keeps what it answers.
 *
 * The coverage of the rule, and the reference of the comparison at the end, are the Eraser's own answer over an opaque
 * white source drawn into its canvas: the way the coverage was made before it was made on one canvas.
 *
 * The sweep length is 40 seeds and 120 repeated calls by default. Set RASTER_BACKING_SWEEP_SEEDS and
 * RASTER_BACKING_SWEEP_CALLS for a long run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import { eraser, produceBuiltinEraserCoverage } from '../../tools/eraser.ts';
import { resolveToolProcessorVersion } from '../../tools/processorVersions.ts';
import { findToolProcessor, toolProcessors } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../tool-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { captureRasterBacking } from '../raster-backing.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';

const SEEDS = Number(process.env.RASTER_BACKING_SWEEP_SEEDS ?? '40');
const CALLS = Number(process.env.RASTER_BACKING_SWEEP_CALLS ?? '120');

type Refusal = 'width' | 'height' | 'both';

/** A tracked canvas that can be told, by the order it was made in, to refuse a resize, a context or a read. */
class ScriptedCanvas extends TrackedCanvas {
  static made = 0;
  static plan = {
    refuse: new Map<number, Refusal>(),
    nullContext: new Set<number>(),
    readFails: new Map<number, number>(),
  };
  readonly order: number;
  reads = 0;
  failEveryRead = false;

  constructor(width: number, height: number) {
    super(width, height);
    this.order = ScriptedCanvas.made;
    ScriptedCanvas.made += 1;
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const refusal = ScriptedCanvas.plan.refuse.get(this.order);
          if (refusal && (refusal === 'both' || refusal === side)) {
            this.record(`set-${side}:${value}`);
            throw new Error('The canvas cannot be resized');
          }
          own.set!(value);
        },
      });
    }
    const read = this.ctx.getImageData.bind(this.ctx);
    this.ctx.getImageData = (...args: Parameters<typeof read>) => {
      const nth = this.reads;
      this.reads += 1;
      if (this.failEveryRead || ScriptedCanvas.plan.readFails.get(this.order) === nth) throw new Error('read refused');
      return read(...args);
    };
  }

  getContext() {
    if (ScriptedCanvas.plan.nullContext.has(this.order)) return null as never;
    return super.getContext();
  }
}

const arm = (plan: Partial<typeof ScriptedCanvas.plan> = {}) => {
  ScriptedCanvas.made = 0;
  ScriptedCanvas.plan = {
    refuse: new Map(),
    nullContext: new Set(),
    readFails: new Map(),
    ...plan,
  };
};

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', ScriptedCanvas as unknown as typeof OffscreenCanvas);
  arm();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mulberry = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

type Scene = {
  size: { width: number; height: number };
  scale: { x: number; y: number };
  args: ToolArgs;
  original: TrackedCanvas;
  logical: TrackedCanvas;
};

const painted = (width: number, height: number, rand: () => number) => {
  const canvas = new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
  const { pixels } = canvas.ctx;
  for (let index = 0; index < width * height; index++) {
    const alpha = rand() < 0.15 ? 0 : rand() < 0.4 ? 255 : 30 + Math.floor(rand() * 200);
    pixels.set(
      alpha ? [Math.floor(rand() * 255), Math.floor(rand() * 255), Math.floor(rand() * 255), alpha] : [0, 0, 0, 0],
      index * 4
    );
  }
  return canvas;
};

/** A layer 6 x 4 whose own raster is 2x, 3x or 1.5x denser, and one Eraser stroke over it. */
function scene(seed: number): Scene {
  const rand = mulberry(seed);
  const size = { width: 6, height: 4 };
  const [x, y] = [
    [2, 2],
    [3, 3],
    [1.5, 1.5],
    [2, 3],
    [1.5, 2],
  ][seed % 5]!;
  const original = painted(size.width * x!, size.height * y!, rand);
  const logical = painted(size.width, size.height, rand);
  const args = {
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 2 + Math.floor(rand() * 3),
    alpha: 0.3 + 0.7 * rand(),
    hardness: Math.floor(rand() * 100),
    spacing: 25,
    ...(seed % 3 === 0 ? {} : { flow: 100 }),
    color: '#000000',
    points: [
      { x: rand() * 6, y: rand() * 4 },
      { x: rand() * 6, y: rand() * 4 },
    ],
  } as unknown as ToolArgs;
  return { size, scale: { x: x!, y: y! }, args, original, logical };
}

const processor = () => findToolProcessor('eraser')!;
const asSource = (canvas: TrackedCanvas) => canvas as unknown as OffscreenCanvas;
const bytes = (canvas: unknown) => Array.from(readPixelSource(canvas)!.data).join(',');
const dims = (canvas: { width: number; height: number }) => `${canvas.width}x${canvas.height}`;

/** The Eraser's own answer on the layer, as the live path computes it before restoring the backing. */
const processedFor = (s: Scene) =>
  processor().imageProcessor({ bitmap: asSource(s.logical), size: s.size })(s.args)[0] as unknown as TrackedCanvas;

/**
 * The rule the restoration states, written out on its own: a logical cell whose coverage alpha is not 255 was touched;
 * each physical pixel of a touched cell takes alpha * coverage / 255 rounded, and a pixel left with no alpha loses its
 * colour too. Coverage is the Eraser measured on an opaque white surface, never on the layer's own alpha.
 */
function expectedBytes(s: Scene, backing: TrackedCanvas, coverage: TrackedCanvas): string {
  const source = readPixelSource(backing)!;
  const cover = readPixelSource(coverage)!;
  const out = new Uint8ClampedArray(source.data);
  for (let y = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++) {
      const lx = Math.min(s.size.width - 1, Math.floor((x + 0.5) / s.scale.x));
      const ly = Math.min(s.size.height - 1, Math.floor((y + 0.5) / s.scale.y));
      const covered = cover.data[(ly * s.size.width + lx) * 4 + 3]!;
      if (covered === 255) continue;
      const at = (y * source.width + x) * 4;
      const alpha = Math.round((source.data[at + 3]! * covered) / 255);
      out[at + 3] = alpha;
      if (!alpha) out.fill(0, at, at + 4);
    }
  }
  return Array.from(out).join(',');
}

const coverageOn = (s: Scene): TrackedCanvas => {
  const white = new OffscreenCanvas(s.size.width, s.size.height) as unknown as TrackedCanvas;
  white.ctx.pixels.fill(255);
  return processor().imageProcessor({ bitmap: asSource(white), size: s.size })(s.args)[0] as unknown as TrackedCanvas;
};

type Held = { s: Scene; backing: NonNullable<ReturnType<typeof captureRasterBacking>>; processed: TrackedCanvas };

/** Everything the caller holds before the call; `first` is the index of the first canvas the call itself makes. */
function stage(seed: number): Held & { first: number; reference: string; before: string } {
  const s = scene(seed);
  const backing = captureRasterBacking(asSource(s.original), asSource(s.logical), s.size)!;
  const processed = processedFor(s);
  const reference = expectedBytes(s, backing.canvas as unknown as TrackedCanvas, coverageOn(s));
  const before = bytes(backing.canvas);
  return { s, backing, processed, first: made.length, reference, before };
}

const restore = (held: Held, patch?: { x: number }) =>
  restoreToolRasterBacking(
    held.backing,
    asSource(held.processed),
    { x: 0, y: 0, ...held.s.size },
    patch,
    processor(),
    held.s.args,
    held.s.size
  );

const untouched = (canvases: readonly TrackedCanvas[]) => canvases.every((canvas) => zeroings(canvas) === '0w/0h');

describe('an Eraser call on a layer with a physical backing', () => {
  it.each([0, 1, 2, 3, 4])(
    'makes one coverage canvas, copies nothing into it, gives it back once per side and returns the backing (seed %i)',
    (seed) => {
      const held = stage(seed);
      arm();
      const result = restore(held);
      const fresh = made.slice(held.first);

      expect(fresh).toHaveLength(1);
      expect(fresh[0]!.constructedAs).toEqual([held.s.size.width, held.s.size.height]);
      expect(fresh[0]!.events.filter(({ kind }) => kind === 'draw')).toEqual([]);
      expect(fresh.map(zeroings)).toEqual(['1w/1h']);
      expect(fresh.every(releasedAfterLastUse)).toBe(true);
      expect(usesAfterRelease(made)).toEqual([]);
      // The restored backing is the layer's own physical raster, edited where the Eraser touched it.
      expect(result).toBe(held.backing.canvas);
      expect(bytes(result)).toBe(held.reference);
      expect(bytes(result)).not.toBe(held.before);
      expect(
        [held.s.original, held.s.logical, held.processed, held.backing.canvas as unknown as TrackedCanvas].every(
          (c) => c.released === false
        )
      ).toBe(true);
      expect(dims(held.processed)).toBe(`${held.s.size.width}x${held.s.size.height}`);
    }
  );

  it('does not touch the processed raster, the backing, the layer raster or the caller copy of it', () => {
    const held = stage(1);
    const backingCanvas = held.backing.canvas as unknown as TrackedCanvas;
    const heldDims = [held.s.original, held.s.logical, held.processed, backingCanvas].map(dims);

    restore(held);

    expect(untouched([held.s.original, held.s.logical, held.processed, backingCanvas])).toBe(true);
    expect([held.s.original, held.s.logical, held.processed, backingCanvas].map(dims)).toEqual(heldDims);
  });

  it('makes nothing for a tool that is not the Eraser, a selection move, or a layer with no backing', () => {
    const held = stage(0);
    const mark = made.length;
    const bounds = { x: 0, y: 0, ...held.s.size };
    const invert = { toolName: 'invert' } as unknown as ToolArgs;
    const moved = { toolName: 'reposition', selectionMove: { selectionId: 'sel' } } as unknown as ToolArgs;

    const unbacked = restoreToolRasterBacking(
      undefined,
      asSource(held.processed),
      bounds,
      undefined,
      processor(),
      held.s.args,
      held.s.size
    );
    restoreToolRasterBacking(
      held.backing,
      asSource(held.processed),
      bounds,
      undefined,
      toolProcessors.invert,
      invert,
      held.s.size
    );
    const lifted = restoreToolRasterBacking(
      held.backing,
      asSource(held.processed),
      bounds,
      undefined,
      processor(),
      moved,
      held.s.size
    );

    expect(unbacked).toBe(held.processed);
    expect(lifted).toBe(held.processed);
    expect(made.slice(mark)).toHaveLength(0);
  });
});

describe('a size setter that refuses while the scratch is given back', () => {
  it.each(['width', 'height', 'both'] as const)(
    'keeps the restored result exactly as it would be, with the coverage refusing %s',
    (side) => {
      for (const seed of [0, 1, 3]) {
        const clean = stage(seed);
        arm();
        const cleanBytes = bytes(restore(clean));

        const held = stage(seed);
        arm({ refuse: new Map([[0, side as Refusal]]) });
        const result = restore(held);
        const fresh = made.slice(held.first);

        expect(result).toBe(held.backing.canvas);
        expect(bytes(result)).toBe(cleanBytes);
        expect(bytes(result)).toBe(held.reference);
        // Both sides of the coverage were tried once, whatever the refused one did.
        expect(fresh.map(zeroings)).toEqual(['1w/1h']);
        expect(fresh[0]!.events.filter(({ kind }) => kind.startsWith('set-'))).toHaveLength(2);
      }
    }
  );

  it('does not replace the failure of the restoration, and still tries the other side', () => {
    const held = stage(2);
    arm({ refuse: new Map([[0, 'width']]) });
    // A position off the pixel grid is what restoring onto a denser raster refuses.
    expect(() => restore(held, { x: 0.5 })).toThrowError(/Invalid raster backing placement/);
    const fresh = made.slice(held.first);

    expect(fresh.map(zeroings)).toEqual(['1w/1h']);
  });
});

describe('a failure at each step of the call', () => {
  it('refuses with the context error and gives back the coverage canvas when the 2d context is missing', () => {
    const held = stage(0);
    arm({ nullContext: new Set([0]) });

    expect(() => restore(held)).toThrowError('An eraser coverage context is required');

    const fresh = made.slice(held.first);
    expect(fresh).toHaveLength(1);
    expect(zeroings(fresh[0]!)).toBe('1w/1h');
    expect(untouched([held.processed, held.backing.canvas as unknown as TrackedCanvas])).toBe(true);
    expect(bytes(held.backing.canvas)).toBe(held.before);
  });

  it.each([
    ['the stroke', 0],
    ['the restoration', 1],
  ] as const)('gives back the coverage canvas when %s cannot read it', (_name, nth) => {
    const held = stage(0);
    // The first read of the coverage is the Eraser's own, the second the restoration's.
    arm({ readFails: new Map([[0, nth]]) });

    expect(() => restore(held)).toThrowError('read refused');

    const fresh = made.slice(held.first);
    expect(fresh.map(zeroings)).toEqual(['1w/1h']);
    expect(untouched([held.processed, held.backing.canvas as unknown as TrackedCanvas])).toBe(true);
    expect(bytes(held.backing.canvas)).toBe(held.before);
  });

  it('never reads the processed raster, so one that cannot be read does not stop the restoration (PEWORK-2066)', () => {
    const held = stage(0);
    const processed = held.processed as ScriptedCanvas;
    processed.failEveryRead = true;
    arm();
    const readBefore = processed.reads;

    expect(() => restore(held)).not.toThrow();

    expect(processed.reads).toBe(readBefore);
    const fresh = made.slice(held.first);
    expect(fresh.map(zeroings)).toEqual(['1w/1h']);
    expect(dims(held.processed)).toBe(`${held.s.size.width}x${held.s.size.height}`);
  });

  it('gives back the coverage canvas when the restoration refuses its placement', () => {
    const held = stage(0);
    held.processed = new OffscreenCanvas(held.s.size.width + 1, held.s.size.height) as unknown as TrackedCanvas;
    const first = made.length;
    arm();

    expect(() => restore(held, { x: -1 })).toThrowError(/Invalid eraser coverage placement/);

    expect(made.slice(first).map(zeroings)).toEqual(['1w/1h']);
  });
});

/** The registry's Eraser behind a function that is not the built-in one, which `answer` may also replace. */
const otherProcessor = (answer?: (params: Record<string, unknown>) => unknown) => ({
  ...processor(),
  imageProcessor: ((params: never) => (args: never) =>
    answer ? [answer(params)] : (eraser as unknown as (p: never) => (a: never) => unknown[])(params)(args)) as never,
});

const restoreWith = (held: Held, definition: ReturnType<typeof otherProcessor>) =>
  restoreToolRasterBacking(
    held.backing,
    asSource(held.processed),
    { x: 0, y: 0, ...held.s.size },
    undefined,
    definition,
    held.s.args,
    held.s.size
  );

describe('a coverage the call does not own', () => {
  it.each([
    ['the processed raster', (held: Held) => held.processed],
    ['the backing', (held: Held) => held.backing.canvas],
  ])('never retires it when it is %s', (_name, pick) => {
    const held = stage(0);
    const definition = otherProcessor(() => pick(held));
    arm();
    // Wrong size for the coverage rule, so the restoration refuses; the alias must still be untouched.
    try {
      restoreWith(held, definition);
    } catch {
      // The refusal is not what is under test.
    }

    const alias = pick(held) as unknown as TrackedCanvas;
    expect(zeroings(alias)).toBe('0w/0h');
    expect(alias.released).toBe(false);
    expect(zeroings(made[held.first]!)).toBe('1w/1h');
  });

  it('never retires a surface that is not a canvas', () => {
    const held = stage(0);
    const bitmapLike = { width: held.s.size.width, height: held.s.size.height, close: vi.fn() };
    arm();

    try {
      restoreWith(
        held,
        otherProcessor(() => bitmapLike)
      );
    } catch {
      // A bitmap carrier has no context to read: the refusal is not what is under test.
    }

    expect(bitmapLike.close).not.toHaveBeenCalled();
    expect([bitmapLike.width, bitmapLike.height]).toEqual([held.s.size.width, held.s.size.height]);
    // The opaque input is the first canvas made, and it is given back; a carrier is never reset.
    expect(zeroings(made[held.first]!)).toBe('1w/1h');
  });

  it('never retires the coverage of an Eraser that is only wrapped, and still gives back its own opaque input', () => {
    const held = stage(2);
    arm();
    const result = restoreWith(held, otherProcessor());
    const fresh = made.slice(held.first);

    // Same pixels as the recognised Eraser gives: the coverage is still honoured.
    expect(bytes(result)).toBe(held.reference);
    // The opaque input is private to the call whoever processes it; a wrapper's coverage is not known to be.
    expect(fresh).toHaveLength(2);
    expect(zeroings(fresh[0]!)).toBe('1w/1h');
    expect(zeroings(fresh[1]!)).toBe('0w/0h');
  });

  it('retires a coverage that is the opaque input it was handed once it is no longer read', () => {
    const held = stage(0);
    arm();

    restoreWith(
      held,
      otherProcessor((params) => params.bitmap)
    );

    const opaque = made[held.first]!;
    expect([opaque.width, opaque.height]).toEqual([0, 0]);
    expect(opaque.released).toBe(true);
  });
});

describe('the registry', () => {
  it('serves the Eraser function itself, and no other processor is that function', () => {
    expect(findToolProcessor('eraser')!.imageProcessor).toBe(eraser);
    const same = Object.entries(toolProcessors)
      .filter(([, definition]) => definition.imageProcessor === eraser)
      .map(([name]) => name);
    expect(same).toEqual(['eraser']);
  });

  it('serves the same function to a replay that resolves the recorded version', () => {
    expect(resolveToolProcessorVersion('eraser', 1).imageProcessor).toBe(eraser);
  });

  it('does not recognise the other erasing tool', () => {
    expect(toolProcessors['magic-eraser'].imageProcessor).not.toBe(eraser);
  });
});

describe('repeated calls and seeded scenes', () => {
  it(`give back the one canvas of each call and keep every caller surface alive over ${CALLS} calls`, () => {
    const held = stage(3);
    const mark = made.length;
    const expected = bytes(held.backing.canvas);
    for (let call = 0; call < CALLS; call++) {
      arm();
      restore(held);
    }
    const fresh = made.slice(mark);

    expect(fresh).toHaveLength(CALLS);
    expect(fresh.filter((canvas) => zeroings(canvas) !== '1w/1h')).toHaveLength(0);
    expect(untouched([held.processed, held.backing.canvas as unknown as TrackedCanvas])).toBe(true);
    // Erasing again over an already erased cell can only lower alpha further: the byte length never changes.
    expect(bytes(held.backing.canvas).split(',').length).toBe(expected.split(',').length);
  });

  it(`match the independent rule and keep the books, with and without a refused retirement: ${SEEDS} seeds`, () => {
    const problems: string[] = [];
    for (let seed = 100; seed < 100 + SEEDS; seed++) {
      for (const refusal of [undefined, 'width', 'height', 'both'] as const) {
        const held = stage(seed);
        arm(refusal ? { refuse: new Map([[0, refusal]]) } : {});
        const result = restore(held);
        const fresh = made.slice(held.first);
        const label = `seed ${seed} ${refusal ?? 'none'}`;
        if (result !== held.backing.canvas) problems.push(`${label}: result is not the backing`);
        if (bytes(result) !== held.reference) problems.push(`${label}: pixels differ from the rule`);
        if (fresh.length !== 1 || fresh.some((canvas) => zeroings(canvas) !== '1w/1h'))
          problems.push(`${label}: books ${fresh.map(zeroings)}`);
        if (
          !untouched([held.processed, held.backing.canvas as unknown as TrackedCanvas, held.s.original, held.s.logical])
        )
          problems.push(`${label}: a caller surface was touched`);
      }
    }
    expect(problems).toEqual([]);
  });
});

type Stroke = Record<string, unknown>;

/**
 * The context settings each stroke and rectangle fill is made under. The pixel double rasterises no path and does not
 * composite `destination-out`, so for the Block and the legacy Pencil these calls are what it can compare.
 */
const paintStates = () => {
  const states: string[] = [];
  const context = new OffscreenCanvas(1, 1).getContext('2d')!;
  const prototype = Object.getPrototypeOf(context) as Record<'stroke' | 'fillRect', (...args: number[]) => void>;
  for (const call of ['stroke', 'fillRect'] as const) {
    const own = prototype[call];
    vi.spyOn(prototype, call).mockImplementation(function (this: OffscreenCanvasRenderingContext2D, ...args) {
      states.push(
        JSON.stringify([
          call,
          args,
          this.globalAlpha,
          this.globalCompositeOperation,
          this.strokeStyle,
          this.fillStyle,
          this.lineWidth,
          this.lineCap,
          this.lineJoin,
          this.imageSmoothingEnabled,
        ])
      );
      own.apply(this, args);
    });
  }
  return states;
};

describe('the coverage made on one canvas against the coverage made from an opaque source', () => {
  const line = [
    { x: 1, y: 1 },
    { x: 5, y: 3 },
  ];
  const cells = { x: 0, y: 0, width: 3, height: 3 };
  const rasterMask = {
    ...encodeRasterSelectionMask(Uint8Array.of(1, 1, 0, 1, 1, 1, 0, 1, 1), 3, 3, cells)!,
    x: 1,
    y: 0,
  };
  const MODES: [string, Stroke][] = [
    ['brush tip', { mode: 'brush' }],
    ['brush flow', { mode: 'brush', flow: 40 }],
    ['pencil flow', { mode: 'pencil', flow: 100 }],
    ['pencil legacy', { mode: 'pencil' }],
    ['block', { mode: 'block' }],
  ];
  const OPTIONS: [string, Stroke][] = [
    ['partial alpha', { alpha: 0.6, points: line }],
    ['full alpha, hard', { alpha: 1, hardness: 100, points: line }],
    ['feathered tip', { alpha: 0.9, hardness: 0, points: line }],
    ['zero alpha', { alpha: 0, points: line }],
    ['invalid alpha', { alpha: 2, points: line }],
    ['a single point', { points: [{ x: 2, y: 2 }] }],
    ['no points', { points: [] }],
    ['off the raster', { points: [{ x: -40, y: -40 }] }],
    ['a raster mask selection', { points: line, selection: { points: [], rasterMask, featherRadius: 0 } }],
    ['a feathered selection', { points: line, selection: { points: [], rasterMask, featherRadius: 1 } }],
    ['the Background', { points: line, backgroundPaint: '#336699' }],
    [
      'the Background under a selection',
      { points: line, backgroundPaint: '#336699', selection: { points: [], rasterMask, featherRadius: 0 } },
    ],
  ];
  const CASES = MODES.flatMap(([mode, modeArgs]) =>
    OPTIONS.map(([option, optionArgs]) => [`${mode}, ${option}`, { ...modeArgs, ...optionArgs }] as const)
  );

  it.each(CASES)('is the same coverage and the same restored backing: %s', (name, settings) => {
    const args = {
      toolName: 'eraser',
      lineWidth: 3,
      alpha: 0.7,
      hardness: 50,
      spacing: 25,
      color: '#123456',
      ...settings,
    } as unknown as ToolArgs;
    const size = { width: 6, height: 4 };
    const states = paintStates();
    const coverageArgs = { ...(args as unknown as Stroke) };
    delete coverageArgs.backgroundPaint;

    const source = new OffscreenCanvas(size.width, size.height) as unknown as TrackedCanvas;
    source.ctx.pixels.fill(255);
    const before = eraser({ bitmap: asSource(source), size })(
      coverageArgs as unknown as ToolArgs
    )[0] as unknown as TrackedCanvas;
    const beforeStates = states.splice(0);
    const after = produceBuiltinEraserCoverage(size, coverageArgs as unknown as ToolArgs) as unknown as TrackedCanvas;

    expect(bytes(after)).toBe(bytes(before));
    // Only the dab paths write alpha in this double.
    const erases = !/^(pencil legacy|block)/.test(name) && !/zero alpha|no points|off the raster/.test(name);
    const data = readPixelSource(after)!.data;
    expect(data.some((value, index) => index % 4 === 3 && value !== 255)).toBe(erases);
    // The one call more is the white fill of the sheet, under the default settings.
    const [sheet, ...strokeCalls] = states.splice(0);
    expect(JSON.parse(sheet!).slice(0, 4)).toEqual(['fillRect', [0, 0, 6, 4], 1, 'source-over']);
    expect(strokeCalls).toEqual(beforeStates);
    expect(after.ctx.recordedMarks).toEqual(before.ctx.recordedMarks);

    for (const scale of [1.5, 2]) {
      const rand = mulberry(17);
      const original = painted(size.width * scale, size.height * scale, rand);
      const logical = painted(size.width, size.height, rand);
      const run = (definition: ReturnType<typeof otherProcessor>) => {
        const backing = captureRasterBacking(asSource(original), asSource(logical), size)!;
        return bytes(
          restoreToolRasterBacking(
            backing,
            asSource(logical),
            { x: 0, y: 0, ...size },
            undefined,
            definition,
            args,
            size
          )
        );
      };
      expect(run(processor() as never)).toBe(run(otherProcessor()));
    }
  });
});
