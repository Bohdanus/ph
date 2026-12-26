import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Point, Selection } from '../../contexts/general-types.ts';
import {
  TrackedCanvas,
  installTrackedCanvas,
  releasedAfterLastUse,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import {
  cloneBitmapToCanvas,
  copyFeatheredPolygonSelectionToCanvas,
  copyFeatheredPolygonToCanvas,
  copyPolygonContoursSelectionToCanvas,
  copyPolygonSelectionToCanvas,
  copyPolygonToCanvas,
  copyRectSelectionToCanvas,
  copySelectionToCanvas,
  createSelectionAlphaMask,
  SelectionCanvasContextError,
} from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';

/**
 * Every surface a selection copy, a clone or a polygon mask makes is given back by whoever made it and by nobody else.
 *
 * Each function is run against every way a surface can fail, on the tracked canvas double (so a read made after a
 * surface was given back is transparent and every use of one is written down), and against every combination of
 * release refusals (each surface refuses neither side, the width, the height or both: 4 ** surfaces lists). For each
 * run it holds the function to what the commits state:
 *
 *  - every surface that is not handed to the caller is set to zero once on each side, after its last use, whatever the
 *    other side or the other surfaces did, and only a side that refused is left standing;
 *  - what the function throws is the error that made it fail, never a release refusal;
 *  - a surface that is handed back is untouched and holds the pixels the unharmed run produced, and the borrowed
 *    source is never written;
 *  - a failure of the private mask scratch costs a copy nothing but the scratch (the CPU fallback answers), except a
 *    context that throws or a surface that cannot be made, which reach the caller as they always did.
 *
 * The double fills an even-odd path (a pixel is set where its centre is inside) and clips later draws to a path, so the
 * bytes compared are the picture the copy would have produced, not a blank. It is not a browser: it says nothing about
 * antialiasing or the nonzero rule. PH_SELECTION_SWEEP_POLYGONS=5000 widens the seeded polygon section (default 150).
 */

type Dimension = 'width' | 'height';
type Phase = 'size' | 'release';
type Refusal = { surface: number; dimension: Dimension; phase: Phase };
type Method =
  | 'save'
  | 'restore'
  | 'clearRect'
  | 'beginPath'
  | 'moveTo'
  | 'lineTo'
  | 'closePath'
  | 'fill'
  | 'clip'
  | 'drawImage'
  | 'getImageData'
  | 'putImageData';
type Fault =
  | { kind: 'none'; name: string }
  | { kind: 'no-context'; surface: number; name: string }
  | { kind: 'get-context'; surface: number; name: string }
  | { kind: 'construct'; surface: number; name: string }
  | { kind: 'method'; surface: number; method: Method; name: string }
  | { kind: 'size'; surface: number; dimension: Dimension; name: string };

const METHODS: Method[] = [
  'save',
  'restore',
  'clearRect',
  'beginPath',
  'moveTo',
  'lineTo',
  'closePath',
  'fill',
  'clip',
  'drawImage',
  'getImageData',
  'putImageData',
];

const INJECTED = new Error('injected fault');
let thrown: unknown = INJECTED;
const sizeRefusals = new Map<string, Error>();

let refusals: Refusal[] = [];
let fault: Fault = { kind: 'none', name: 'none' };
let fired = false;
let made: readonly TrackedCanvas[] = [];

const key = (surface: number, dimension: Dimension) => `${surface}.${dimension}`;

const isInside = (contours: Point[][], x: number, y: number): boolean => {
  let inside = false;
  for (const contour of contours) {
    let crosses = false;
    for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
      const a = contour[i]!;
      const b = contour[j]!;
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) crosses = !crosses;
    }
    if (crosses) inside = !inside;
  }
  return inside;
};

/**
 * The tracked canvas, refusing the size or release assignments a case names, failing the context at the point it names,
 * and drawing what the code under test asks for: an even-odd path fill (one black pixel where a pixel centre is
 * inside) and a clip that keeps later `drawImage` calls inside the path.
 */
class Surface extends TrackedCanvas {
  constructor(width: number, height: number) {
    if (fault.kind === 'construct' && fault.surface === made.length) {
      fired = true;
      throw thrown;
    }
    super(width, height);
    for (const dimension of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, dimension)!;
      Object.defineProperty(this, dimension, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const phase: Phase = value === 0 ? 'release' : 'size';
          if (
            phase === 'size' &&
            fault.kind === 'size' &&
            fault.surface === this.index &&
            fault.dimension === dimension
          ) {
            fired = true;
            this.record(`set-${dimension}:${value}`);
            throw sizeRefusals.get(key(this.index, dimension))!;
          }
          if (refusals.some((r) => r.surface === this.index && r.dimension === dimension && r.phase === phase)) {
            this.record(`set-${dimension}:${value}`);
            throw new Error(`surface ${this.index} refused ${dimension} ${value}`);
          }
          own.set!.call(this, value);
        },
      });
    }

    const ctx = this.ctx as unknown as Record<string, (...args: unknown[]) => unknown> & {
      pixels: Uint8ClampedArray;
      width: number;
      height: number;
    };
    let path: Point[][] = [];
    let allow: Uint8Array | null = null;
    const saved: (Uint8Array | null)[] = [];
    const behaviour: Partial<Record<Method, (...args: unknown[]) => unknown>> = {
      save: () => saved.push(allow),
      restore: () => {
        if (saved.length) allow = saved.pop()!;
      },
      beginPath: () => {
        path = [];
      },
      moveTo: (x, y) => path.push([{ x: x as number, y: y as number }]),
      lineTo: (x, y) => path.at(-1)?.push({ x: x as number, y: y as number }),
      fill: () => {
        for (let y = 0; y < ctx.height; y += 1) {
          for (let x = 0; x < ctx.width; x += 1) {
            if (isInside(path, x + 0.5, y + 0.5)) ctx.pixels.set([0, 0, 0, 255], (y * ctx.width + x) * 4);
          }
        }
      },
      clip: () => {
        const next = new Uint8Array(ctx.width * ctx.height);
        for (let y = 0; y < ctx.height; y += 1) {
          for (let x = 0; x < ctx.width; x += 1) {
            next[y * ctx.width + x] = isInside(path, x + 0.5, y + 0.5) && (!allow || allow[y * ctx.width + x]) ? 1 : 0;
          }
        }
        allow = next;
      },
    };
    for (const method of METHODS) {
      const inner = (ctx[method] as (...args: unknown[]) => unknown).bind(ctx);
      ctx[method] = (...args: unknown[]) => {
        if (this.released && method !== 'drawImage' && method !== 'getImageData') {
          this.record(`use-after-release:${method}`);
        }
        this.record(`use:${method}`);
        if (fault.kind === 'method' && fault.surface === this.index && fault.method === method) {
          fired = true;
          throw thrown;
        }
        const own = behaviour[method];
        if (own) return own(...args);
        if (method === 'drawImage') {
          const before = ctx.pixels.slice();
          const result = inner(...args);
          if (allow) {
            for (let pixel = 0; pixel < allow.length; pixel += 1) {
              if (!allow[pixel]) ctx.pixels.set(before.subarray(pixel * 4, pixel * 4 + 4), pixel * 4);
            }
          }
          return result;
        }
        return inner(...args);
      };
    }
  }

  override getContext() {
    if (fault.kind === 'get-context' && fault.surface === this.index) {
      fired = true;
      throw thrown;
    }
    if (fault.kind === 'no-context' && fault.surface === this.index) {
      fired = true;
      if (this.released) this.record('use-after-release:context');
      return null as never;
    }
    return super.getContext();
  }
}

const SIZE = { width: 8, height: 8 };
const triangle: Point[] = [
  { x: 1, y: 1 },
  { x: 7, y: 2 },
  { x: 4, y: 7 },
];
const squareAt = (at: number): Point[] => [
  { x: at, y: at },
  { x: at + 3, y: at },
  { x: at + 3, y: at + 3 },
  { x: at, y: at + 3 },
];

/** A borrowed source that writes down every assignment to its size, which a release would be. */
const makeSource = () => {
  const writes: string[] = [];
  const pixels = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let index = 0; index < SIZE.width * SIZE.height; index += 1) {
    pixels.set([(index * 37) % 256, (index * 91) % 256, (index * 13) % 256, 255 - ((index * 29) % 200)], index * 4);
  }
  const source: Record<string, unknown> = { pixels };
  for (const side of ['width', 'height'] as const) {
    let value = SIZE[side];
    Object.defineProperty(source, side, {
      enumerable: true,
      get: () => value,
      set: (next: number) => {
        writes.push(`${side}=${next}`);
        value = next;
      },
    });
  }
  return { source: source as unknown as ImageBitmap & { pixels: Uint8ClampedArray }, writes };
};

const packed = (() => {
  const bits = new Uint8Array(5 * 4);
  [0, 1, 2, 6, 7, 8, 11, 12, 13, 17, 18].forEach((index) => (bits[index] = 1));
  return encodeRasterSelectionMask(bits, 5, 4, { x: 0, y: 0, width: 5, height: 4 })!;
})();

const selectionOf = (extra: Partial<Selection>): Selection => ({
  id: 'sweep',
  points: [],
  isActive: true,
  pos: { x: 0, y: 0, width: SIZE.width, height: SIZE.height },
  ...extra,
});

type Spec = {
  name: string;
  /** The most surfaces the function makes. */
  surfaces: number;
  /** The surface that is a private mask scratch, whose failures the CPU fallback answers. */
  scratch?: number;
  /** What a missing context on the surface it returns does: a throw, or the in-band null. */
  withoutContext: 'throws' | 'null';
  /** The answer is a canvas nothing was drawn on. */
  blank?: boolean;
  call: (source: ImageBitmap) => unknown;
  /** The surface the function hands back, when it hands one back. */
  returned: (result: unknown) => TrackedCanvas | undefined;
};

const snapshotBitmap = (result: unknown) => (result as { bitmap?: TrackedCanvas } | null)?.bitmap;
const canvasOf = (result: unknown) => (result instanceof TrackedCanvas ? result : undefined);

const SPECS: Spec[] = [
  {
    name: 'cloneBitmapToCanvas',
    surfaces: 1,
    withoutContext: 'throws',
    call: (source) => cloneBitmapToCanvas(source),
    returned: canvasOf,
  },
  {
    name: 'copyRectSelectionToCanvas',
    surfaces: 1,
    withoutContext: 'null',
    call: (source) => copyRectSelectionToCanvas(source, { x1: 1, y1: 1, x2: 6, y2: 5 }, SIZE),
    returned: snapshotBitmap,
  },
  {
    name: 'copyPolygonSelectionToCanvas',
    surfaces: 1,
    withoutContext: 'null',
    call: (source) => copyPolygonSelectionToCanvas(source, triangle, { imageSize: SIZE }),
    returned: snapshotBitmap,
  },
  {
    name: 'copyPolygonContoursSelectionToCanvas',
    surfaces: 1,
    withoutContext: 'null',
    call: (source) => copyPolygonContoursSelectionToCanvas(source, [squareAt(0), squareAt(4)], { imageSize: SIZE }),
    returned: snapshotBitmap,
  },
  {
    name: 'copyPolygonToCanvas',
    surfaces: 1,
    withoutContext: 'throws',
    call: (source) => copyPolygonToCanvas(source, triangle),
    returned: canvasOf,
  },
  {
    name: 'copyFeatheredPolygonSelectionToCanvas (a canvas, then its mask scratch)',
    surfaces: 2,
    scratch: 1,
    withoutContext: 'null',
    call: (source) =>
      copyFeatheredPolygonSelectionToCanvas(source, triangle, { antiAlias: true, featherRadius: 1, imageSize: SIZE }),
    returned: snapshotBitmap,
  },
  {
    name: 'copyFeatheredPolygonToCanvas (a canvas, then its mask scratch)',
    surfaces: 2,
    scratch: 1,
    withoutContext: 'throws',
    call: (source) =>
      copyFeatheredPolygonToCanvas(source, triangle, { antiAlias: true, featherRadius: 1, imageSize: SIZE }),
    returned: canvasOf,
  },
  {
    name: 'copySelectionToCanvas of a feathered rectangle (a canvas, then its mask scratch)',
    surfaces: 2,
    scratch: 1,
    withoutContext: 'null',
    call: (source) =>
      copySelectionToCanvas(
        source,
        selectionOf({
          geometry: 'rectangle',
          pos: { x: 1, y: 1, width: 5, height: 5 },
          metadata: { featherRadius: 1 },
        }),
        SIZE
      ),
    returned: snapshotBitmap,
  },
  {
    name: 'copySelectionToCanvas of a raster mask (a canvas and no scratch)',
    surfaces: 1,
    withoutContext: 'null',
    call: (source) =>
      copySelectionToCanvas(
        source,
        selectionOf({
          geometry: 'polygon',
          sourceTool: 'magic-wand',
          rasterMask: packed,
          pos: { x: 1, y: 2, width: 5, height: 4 },
          metadata: { featherRadius: 1 },
        }),
        SIZE
      ),
    returned: snapshotBitmap,
  },
  {
    name: 'copyPolygonToCanvas of a polygon that encloses nothing (a stand-in the caller keeps)',
    surfaces: 1,
    blank: true,
    withoutContext: 'throws',
    call: (source) => copyPolygonToCanvas(source, []),
    returned: canvasOf,
  },
  {
    name: 'copyFeatheredPolygonToCanvas of a polygon that encloses nothing (a stand-in the caller keeps)',
    surfaces: 1,
    blank: true,
    withoutContext: 'throws',
    call: (source) => copyFeatheredPolygonToCanvas(source, [], { imageSize: SIZE }),
    returned: canvasOf,
  },
  {
    name: 'createSelectionAlphaMask (a mask scratch only)',
    surfaces: 1,
    scratch: 0,
    withoutContext: 'null',
    call: () => createSelectionAlphaMask([squareAt(1), triangle], SIZE),
    returned: () => undefined,
  },
];

/** Every way each of `count` surfaces can refuse its release: 4 ** count lists. */
function releaseRefusals(count: number): { name: string; list: Refusal[] }[] {
  const options: { name: string; dimensions: Dimension[] }[] = [
    { name: 'releases', dimensions: [] },
    { name: 'refuses its width', dimensions: ['width'] },
    { name: 'refuses its height', dimensions: ['height'] },
    { name: 'refuses both', dimensions: ['width', 'height'] },
  ];
  const out: { name: string; list: Refusal[] }[] = [];
  for (let code = 0; code < 4 ** count; code += 1) {
    const list: Refusal[] = [];
    const names: string[] = [];
    for (let surface = 0; surface < count; surface += 1) {
      const option = options[Math.floor(code / 4 ** surface) % 4]!;
      names.push(`#${surface} ${option.name}`);
      for (const dimension of option.dimensions) list.push({ surface, dimension, phase: 'release' });
    }
    out.push({ name: names.join(', '), list });
  }
  return out;
}

function faultsFor(spec: Spec, dom: boolean): Fault[] {
  const out: Fault[] = [{ kind: 'none', name: 'nothing fails' }];
  for (let surface = 0; surface < spec.surfaces; surface += 1) {
    if (dom) {
      for (const dimension of ['width', 'height'] as const) {
        out.push({ kind: 'size', surface, dimension, name: `surface ${surface} refuses its ${dimension}` });
      }
      out.push({ kind: 'no-context', surface, name: `surface ${surface} has no context` });
      continue;
    }
    out.push({ kind: 'no-context', surface, name: `surface ${surface} has no context` });
    out.push({ kind: 'get-context', surface, name: `surface ${surface} getContext throws` });
    out.push({ kind: 'construct', surface, name: `surface ${surface} cannot be made` });
    for (const method of METHODS) {
      out.push({ kind: 'method', surface, method, name: `surface ${surface} ${method} throws` });
    }
  }
  return out;
}

type Outcome = { threw: boolean; error?: unknown; result?: unknown };

function install(dom: boolean) {
  made = installTrackedCanvas();
  if (dom) {
    vi.stubGlobal('OffscreenCanvas', undefined);
    // The DOM path sizes the element it is given with two assignments, so its buffer must already be big enough.
    vi.spyOn(document, 'createElement').mockImplementation((() => new Surface(SIZE.width, SIZE.height)) as never);
  } else {
    vi.stubGlobal('OffscreenCanvas', Surface);
  }
}

function runOnce(spec: Spec, dom: boolean, nextFault: Fault, list: Refusal[]) {
  install(dom);
  fault = nextFault;
  refusals = list;
  fired = false;
  sizeRefusals.clear();
  for (let surface = 0; surface < spec.surfaces; surface += 1) {
    for (const dimension of ['width', 'height'] as const) {
      sizeRefusals.set(key(surface, dimension), new Error(`size refused ${surface}.${dimension}`));
    }
  }
  const { source, writes: sourceWrites } = makeSource();
  const before = Array.from(source.pixels);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const outcome: Outcome = { threw: false };
  try {
    outcome.result = spec.call(source);
  } catch (error) {
    outcome.threw = true;
    outcome.error = error;
  }
  const errors = logged.mock.calls.map(([first]) => first);
  logged.mockRestore();
  // What the returned surface holds, read straight away, before anything else can touch it.
  const handedBack = outcome.threw ? undefined : spec.returned(outcome.result);
  const bytes = handedBack
    ? Array.from(handedBack.ctx.pixels)
    : outcome.result instanceof Uint8Array
      ? Array.from(outcome.result)
      : [];
  return {
    outcome,
    errors,
    handedBack,
    bytes,
    size: handedBack ? [handedBack.width, handedBack.height] : [],
    sourceUnchanged:
      sourceWrites.length === 0 &&
      source.width === SIZE.width &&
      source.height === SIZE.height &&
      Array.from(source.pixels).every((value, index) => value === before[index]),
    surfacesMade: made.length,
    fired,
    surfaces: made.slice(),
  };
}

const standing = (canvas: TrackedCanvas, list: Refusal[]) => [
  list.some((r) => r.surface === canvas.index && r.dimension === 'width' && r.phase === 'release'),
  list.some((r) => r.surface === canvas.index && r.dimension === 'height' && r.phase === 'release'),
];

function verify(
  spec: Spec,
  dom: boolean,
  point: Fault,
  refusal: { name: string; list: Refusal[] },
  baseline: ReturnType<typeof runOnce>
) {
  const label = `${spec.name}${dom ? ' [DOM]' : ''}: ${point.name}; ${refusal.name}`;
  const run = runOnce(spec, dom, point, refusal.list);
  const { outcome } = run;

  // What the function must do, from what failed and where.
  const surface = point.kind === 'none' ? -1 : point.surface;
  const onScratch = surface === spec.scratch;
  const failsTheCall =
    run.fired && (!onScratch || point.kind === 'get-context' || point.kind === 'construct' || point.kind === 'size');
  if (!failsTheCall) {
    expect(outcome.threw, `${label}: must not throw (${String(outcome.error)})`).toBe(false);
    expect(outcome.result, `${label}: must answer`).not.toBeNull();
  } else if (point.kind === 'no-context') {
    if (spec.withoutContext === 'null') {
      expect(outcome.threw, `${label}: answers null`).toBe(false);
      expect(outcome.result, label).toBeNull();
    } else {
      expect(outcome.error, label).toBeInstanceOf(SelectionCanvasContextError);
    }
    const named = spec.withoutContext === 'null' ? run.errors[0] : outcome.error;
    expect(named, `${label}: the missing context is named`).toBeInstanceOf(SelectionCanvasContextError);
    expect((named as Error).message, `${label}: named with the size it had`).toContain(
      `the ${baseline.size[0]}x${baseline.size[1]} selection canvas`
    );
  } else if (point.kind === 'size') {
    expect(outcome.threw, `${label}: the failure reaches the caller`).toBe(true);
    expect(outcome.error, `${label}: the refused assignment is what is thrown`).toBe(
      sizeRefusals.get(key(point.surface, point.dimension))
    );
  } else {
    expect(outcome.threw, `${label}: the failure reaches the caller`).toBe(true);
    expect(outcome.error, `${label}: the original error, never a release refusal`).toBe(thrown);
  }
  if (!(point.kind === 'no-context' && failsTheCall)) {
    expect(run.errors, `${label}: nothing is logged`).toEqual([]);
  }

  // Every surface that is not handed back is given back once on each side, after its last use.
  expect(usesAfterRelease(run.surfaces), `${label}: no use after release`).toEqual([]);
  for (const canvas of run.surfaces) {
    if (canvas === run.handedBack) {
      expect(zeroings(canvas), `${label}: #${canvas.index} is handed back untouched`).toBe('0w/0h');
      expect([canvas.width, canvas.height], `${label}: #${canvas.index} keeps its size`).toEqual(baseline.size);
      expect(canvas.events.filter(({ kind }) => kind.startsWith('set-') && !kind.endsWith(':0')).length).toBe(
        dom ? 2 : 0
      );
      continue;
    }
    expect(zeroings(canvas), `${label}: #${canvas.index} is given back once on each side`).toBe('1w/1h');
    expect(releasedAfterLastUse(canvas), `${label}: #${canvas.index} is given back after its last use`).toBe(true);
    const [widthStands, heightStands] = standing(canvas, refusal.list);
    expect(
      [canvas.width !== 0, canvas.height !== 0],
      `${label}: #${canvas.index} stands only where it refused`
    ).toEqual([widthStands, heightStands]);
  }

  // An answer is the unharmed answer, whatever the release refused.
  if (!failsTheCall) {
    expect(run.bytes, `${label}: the bytes of the unharmed run`).toEqual(baseline.bytes);
    expect(run.surfacesMade, `${label}: the surfaces of the unharmed run`).toBe(spec.surfaces);
  }
  expect(run.sourceUnchanged, `${label}: the borrowed source is not written`).toBe(true);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fault = { kind: 'none', name: 'none' };
  refusals = [];
  thrown = INJECTED;
});

describe.each(SPECS)('$name gives back every surface it made and hands back no other', (spec) => {
  it('control: the unharmed run makes every surface and keeps the one it hands back', () => {
    const run = runOnce(spec, false, { kind: 'none', name: 'none' }, []);

    expect(run.outcome.threw).toBe(false);
    expect(run.surfacesMade).toBe(spec.surfaces);
    expect(run.sourceUnchanged).toBe(true);
    // A copy that draws nothing would let every comparison below pass against a blank surface.
    expect(run.bytes.some((value) => value !== 0)).toBe(!spec.blank);
    const handedBack = spec.returned(run.outcome.result);
    for (const canvas of run.surfaces) {
      expect(zeroings(canvas)).toBe(canvas === handedBack ? '0w/0h' : '1w/1h');
    }
  });

  it('every failure point against every combination of release refusals, on a canvas made with OffscreenCanvas', () => {
    const baseline = runOnce(spec, false, { kind: 'none', name: 'none' }, []);
    for (const point of faultsFor(spec, false)) {
      for (const refusal of releaseRefusals(spec.surfaces)) verify(spec, false, point, refusal, baseline);
    }
  });

  it('every size refusal and missing context against every combination of release refusals, on a DOM canvas', () => {
    const baseline = runOnce(spec, true, { kind: 'none', name: 'none' }, []);
    for (const point of faultsFor(spec, true)) {
      for (const refusal of releaseRefusals(spec.surfaces)) verify(spec, true, point, refusal, baseline);
    }
  });

  it.each<[string, unknown]>([
    ['a string', 'draw refused'],
    ['a plain object', { code: 'refused' }],
    ['undefined', undefined],
  ])('what is thrown is thrown back as it was when it is %s, with every surface still given back', (_name, value) => {
    const baseline = runOnce(spec, false, { kind: 'none', name: 'none' }, []);
    thrown = value;
    const points = faultsFor(spec, false).filter(
      (point) =>
        point.kind === 'get-context' ||
        (point.kind === 'method' && ['drawImage', 'getImageData', 'putImageData'].includes(point.method))
    );
    for (const point of points) {
      for (const refusal of releaseRefusals(spec.surfaces)) verify(spec, false, point, refusal, baseline);
    }
  });
});

/** A small seeded generator, so a failing polygon can be rebuilt from its index. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POLYGON_KINDS = [
  'convex',
  'concave',
  'self-intersecting',
  'several contours',
  'nested contours',
  'zero area',
  'a single point',
  'two points',
  'huge',
  'NaN',
] as const;

function contoursOf(
  kind: (typeof POLYGON_KINDS)[number],
  random: () => number,
  size: { width: number; height: number }
) {
  const at = (low: number, high: number) => Math.round((low + random() * (high - low)) * 4) / 4;
  const ring = (count: number, star: boolean): Point[] =>
    Array.from({ length: count }, () => random() * Math.PI * 2)
      .sort((a, b) => a - b)
      .map((angle, index) => {
        const k = star && index % 2 ? 0.35 : 1;
        return {
          x: at(size.width / 2, size.width / 2) + Math.cos(angle) * (size.width / 2 + 1) * k,
          y: at(size.height / 2, size.height / 2) + Math.sin(angle) * (size.height / 2 + 1) * k,
        };
      });
  switch (kind) {
    case 'convex':
      return [ring(3 + Math.floor(random() * 5), false)];
    case 'concave':
      return [ring(6 + 2 * Math.floor(random() * 2), true)];
    case 'self-intersecting':
      return [
        Array.from({ length: 4 + Math.floor(random() * 4) }, () => ({ x: at(0, size.width), y: at(0, size.height) })),
      ];
    case 'several contours':
      return [squareAt(0), squareAt(Math.floor(random() * 5))].map((contour) =>
        contour.map(({ x, y }) => ({ x: x * 0.5, y: y * 0.5 }))
      );
    case 'nested contours':
      return [
        [
          { x: 0, y: 0 },
          { x: size.width, y: 0 },
          { x: size.width, y: size.height },
          { x: 0, y: size.height },
        ],
        [
          { x: 1, y: 1 },
          { x: size.width - 1, y: 1 },
          { x: size.width - 1, y: size.height - 1 },
          { x: 1, y: size.height - 1 },
        ],
      ];
    case 'zero area': {
      const a = { x: at(0, size.width), y: at(0, size.height) };
      return [[a, { x: a.x + 1, y: a.y + 1 }, { x: a.x + 2, y: a.y + 2 }]];
    }
    case 'a single point':
      return [[{ x: at(0, size.width), y: at(0, size.height) }]];
    case 'two points':
      return [
        [
          { x: 0, y: 0 },
          { x: size.width, y: size.height },
        ],
      ];
    case 'huge':
      return [
        [
          { x: -1e9, y: -1e9 },
          { x: 1e9, y: -1e9 },
          { x: 1e9, y: 1e9 },
          { x: -1e9, y: 1e9 },
        ],
      ];
    default:
      return [[...triangle.slice(0, 2), { x: Number.NaN, y: 3 }]];
  }
}

describe('seeded polygons through the mask scratch', () => {
  // PH_SELECTION_SWEEP_POLYGONS=5000 widens it; the default keeps the file well under a second.
  const polygons = Number(process.env.PH_SELECTION_SWEEP_POLYGONS ?? 150);

  it(`${polygons} polygons: the canvas mask and the CPU fallback give the even-odd mask, and every canvas is given back once`, () => {
    const random = seeded(20261226);
    for (let index = 0; index < polygons; index += 1) {
      const kind = POLYGON_KINDS[index % POLYGON_KINDS.length]!;
      const size = { width: 1 + Math.floor(random() * 9), height: 1 + Math.floor(random() * 9) };
      const contours = contoursOf(kind, random, size);
      const valid = contours.filter((contour) => contour.length >= 3);
      const label = `polygon ${index} (${kind}, ${size.width}x${size.height})`;
      const spec: Spec = {
        name: label,
        surfaces: valid.length ? 1 : 0,
        scratch: 0,
        withoutContext: 'null',
        call: () => createSelectionAlphaMask(contours, size),
        returned: () => undefined,
      };
      const expected = Array.from({ length: size.width * size.height }, (_, pixel) =>
        valid.length && isInside(valid, (pixel % size.width) + 0.5, Math.floor(pixel / size.width) + 0.5) ? 255 : 0
      );

      const canvas = runOnce(spec, false, { kind: 'none', name: 'none' }, []);
      const fallback = runOnce(spec, false, { kind: 'no-context', surface: 0, name: 'no context' }, []);

      expect(canvas.bytes, `${label}: the mask the canvas gives`).toEqual(expected);
      expect(fallback.bytes, `${label}: the mask the CPU fallback gives`).toEqual(expected);
      for (const run of [canvas, fallback]) {
        expect(run.surfacesMade, `${label}: one scratch canvas, none for a polygon that encloses nothing`).toBe(
          valid.length ? 1 : 0
        );
        expect(run.surfaces.map(zeroings), `${label}: given back once on each side`).toEqual(
          valid.length ? ['1w/1h'] : []
        );
        expect(usesAfterRelease(run.surfaces), `${label}: no use after release`).toEqual([]);
        expect(run.surfaces.every(releasedAfterLastUse), `${label}: given back after its last use`).toBe(true);
      }
    }
  });
});
