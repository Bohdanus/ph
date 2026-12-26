// PEWORK-1528: `describeProcessorStaging` against the real `stageProcessorInput` over seeded layers, with an independent
// model of the frame, the size and each refusal. `describe` must answer exactly what staging would, and allocate nothing.
//
// DESCRIBE_STAGE_SEEDS sets how many seeds of 700 layers each are run (default 6, a few hundred milliseconds); 60 is a
// sweep of 42000. DESCRIBE_STAGE_BASE shifts the first seed. Lives under src/, so no meta-test registration is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeProcessorStaging,
  stageProcessorInput,
  ProcessorStagingBudgetError,
  type ProcessorStaging,
} from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { rasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';

let canvases = 0;
let imageDatas = 0;
let contextCalls = 0;
class CountingCanvas {
  width: number;
  height: number;
  private readonly context = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'canvas') return this;
        return () => {
          contextCalls += 1;
          if (key === 'getImageData' || key === 'createImageData') imageDatas += 1;
        };
      },
      set: () => true,
    }
  );
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    canvases += 1;
  }
  getContext() {
    return this.context;
  }
}
class CountingImageData {
  constructor() {
    imageDatas += 1;
  }
}
beforeEach(() => {
  canvases = 0;
  imageDatas = 0;
  contextCalls = 0;
  vi.stubGlobal('OffscreenCanvas', CountingCanvas);
  vi.stubGlobal('ImageData', CountingImageData);
});
afterEach(() => vi.unstubAllGlobals());

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

const bm = (width: number, height: number) => ({ width, height }) as unknown as ImageBitmap;

const AFFINES: ReadonlyArray<[string, { a: number; b: number; c: number; d: number; e: number; f: number }]> = [
  ['identity', { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }],
  ['translate', { a: 1, b: 0, c: 0, d: 1, e: 5, f: -3.5 }],
  ['quarter', { a: 0, b: 1, c: -1, d: 0, e: 10, f: 0 }],
  ['flipx', { a: -1, b: 0, c: 0, d: 1, e: 20, f: 0 }],
  ['flipy', { a: 1, b: 0, c: 0, d: -1, e: 0, f: 8 }],
  ['half', { a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 }],
  ['double', { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }],
  ['anisotropic', { a: 3, b: 0, c: 0, d: 0.25, e: 1, f: 1 }],
  ['shear', { a: 1, b: 0, c: 0.5, d: 1, e: 0, f: 0 }],
  ['shear2', { a: 1, b: 0.25, c: 0.5, d: 1, e: -2, f: 3 }],
  ['singular', { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 }],
  ['collinear', { a: 1, b: 1, c: 1, d: 1, e: 0, f: 0 }],
  ['nan', { a: Number.NaN, b: 0, c: 0, d: 1, e: 0, f: 0 }],
  ['inf', { a: Number.POSITIVE_INFINITY, b: 0, c: 0, d: 1, e: 0, f: 0 }],
  ['huge-scale', { a: 1e7, b: 0, c: 0, d: 1, e: 0, f: 0 }],
  ['huge-origin', { a: 1, b: 0, c: 0, d: 1, e: 2e6, f: 0 }],
  ['huge-origin-y', { a: 1, b: 0, c: 0, d: 1, e: 0, f: 2e6 }],
  ['huge-origin-negative', { a: 1, b: 0, c: 0, d: 1, e: -2e6, f: -2e6 }],
  ['area', { a: 1000, b: 0, c: 0, d: 1000, e: 0, f: 0 }],
  ['tiny', { a: 1e-12, b: 0, c: 0, d: 1e-12, e: 0, f: 0 }],
];

type RawOp = { kind: 'affine-transform' | 'filter'; enabled: boolean; transform?: unknown; args?: unknown; id: string };
function makeOps(rng: Rng): { ops: RawOp[]; rotated: boolean } {
  const n = pick(rng, [0, 0, 0, 1, 1, 2, 3]);
  const ops: RawOp[] = [];
  let rotated = false;
  for (let i = 0; i < n; i += 1) {
    const enabled = rng() < 0.85;
    if (rng() < 0.2) {
      const bad = pick(rng, [3, '4', 'x', Number.NaN, null, undefined, true, '']);
      const toolName = pick(rng, ['blur', 'color', 'levels'] as const);
      const field = toolName === 'blur' ? 'radius' : toolName === 'color' ? 'sepia' : 'contrast';
      ops.push({ kind: 'filter', enabled, id: `f${i}`, args: { toolName, [field]: bad } });
    } else if (rng() < 0.15) {
      const angle = rng() * Math.PI * 2;
      rotated = true;
      ops.push({
        kind: 'affine-transform',
        enabled,
        id: `r${i}`,
        transform: { a: Math.cos(angle), b: Math.sin(angle), c: -Math.sin(angle), d: Math.cos(angle), e: 3, f: 4 },
      });
    } else {
      ops.push({ kind: 'affine-transform', enabled, id: `a${i}`, transform: { ...pick(rng, AFFINES)[1] } });
    }
  }
  return { ops, rotated };
}

const SIDES = [
  1,
  2,
  3,
  7,
  10,
  20,
  33,
  10.2,
  19.9999,
  0.4,
  0,
  -4,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  4095,
  4096,
  4097,
  8192,
  8193,
];
const COORDS = [0, 7, -3, 12.5, 1e5, -1e5, 2e6, Number.NaN];

type Case = { layer: Layer; bitmap: ImageBitmap; max: number | undefined; rotated: boolean };
function makeCase(rng: Rng): Case {
  const small = rng() < 0.8;
  const w = small ? pick(rng, SIDES.slice(0, 13)) : pick(rng, SIDES);
  const h = small ? pick(rng, SIDES.slice(0, 13)) : pick(rng, SIDES);
  const pos = { x: pick(rng, COORDS), y: pick(rng, COORDS), width: w, height: h };
  const rw = Number.isFinite(w) ? Math.max(0, Math.ceil(w)) : 0;
  const rh = Number.isFinite(h) ? Math.max(0, Math.ceil(h)) : 0;
  const physical = pick(rng, [
    bm(rw, rh),
    bm(rw, rh),
    bm(rw, rh),
    bm(rw * 2, rh * 2),
    bm(rw + 1, rh),
    bm(Math.max(1, rw), Math.max(1, rh)),
    bm(5, 5),
  ]);
  const { ops, rotated } = makeOps(rng);
  const baked = rng() < 0.2;
  const presentationBounds = baked
    ? {
        x: pick(rng, COORDS),
        y: pick(rng, COORDS),
        width: pick(rng, SIDES.slice(0, 13)),
        height: pick(rng, SIDES.slice(0, 13)),
      }
    : rng() < 0.05
      ? { x: 1, y: 2, width: 5, height: 6 }
      : null;
  const usable = rng() < 0.85;
  const tmp = pick(rng, ['same', 'null', 'other', 'unusable'] as const);
  const layer = {
    id: 'x',
    pos,
    bitmap: usable ? physical : pick(rng, [null, bm(0, 0)]),
    tmpCanvas:
      tmp === 'same' ? physical : tmp === 'other' ? bm(rw || 3, rh || 3) : tmp === 'unusable' ? bm(0, 4) : null,
    presentationBounds,
    operations: ops,
  } as unknown as Layer;
  const bitmap = (layer.tmpCanvas ?? layer.bitmap ?? physical) as ImageBitmap;
  const m = rng();
  const max =
    m < 0.4
      ? undefined
      : m < 0.55
        ? MAX_RASTER_SELECTION_PIXELS
        : pick(rng, [0, 1, 100, 4096, 1e9, -1, 2.5, Number.NaN, Number.MAX_SAFE_INTEGER, 2 ** 53]);
  return { layer, bitmap, max, rotated };
}

type Outcome =
  | {
      ok: true;
      bounds: { x: number; y: number; width: number; height: number };
      size: { width: number; height: number };
    }
  | { ok: false; name: string; message: string };
const snap = (n: number) => (Number.isNaN(n) ? 'NaN' : n);
function outcome(
  run: () => {
    bounds: { x: number; y: number; width: number; height: number };
    rasterSize: { width: number; height: number };
  }
): Outcome {
  try {
    const r = run();
    return {
      ok: true,
      bounds: {
        x: snap(r.bounds.x),
        y: snap(r.bounds.y),
        width: snap(r.bounds.width),
        height: snap(r.bounds.height),
      } as never,
      size: { width: r.rasterSize.width, height: r.rasterSize.height },
    };
  } catch (error) {
    return { ok: false, name: (error as Error).name, message: (error as Error).message };
  }
}

// ---- the independent model -------------------------------------------------------------------------------------
type Model =
  | {
      ok: true;
      bounds: { x: number; y: number; width: number; height: number };
      size: { width: number; height: number };
      surface: boolean;
    }
  | { ok: false; reason: 'degenerate' | 'coordinate' | 'area' | 'filter-arg' | 'budget' | 'budget-invalid' };

const usableRaster = (b: { width: number; height: number } | null | undefined) =>
  Boolean(b && Number.isFinite(b.width) && b.width > 0 && Number.isFinite(b.height) && b.height > 0);
/** A layer whose presentation is already baked into its raster: bounds are kept and a usable raster stands for them. */
const isBaked = (layer: Layer) =>
  Boolean(layer.presentationBounds) &&
  (usableRaster(layer.tmpCanvas) || (layer.tmpCanvas === null && usableRaster(layer.bitmap)));

function modelStaging(layer: Layer, bitmap: { width: number; height: number }, max: number | undefined): Model {
  const enabled = layer.operations.filter((o) => o.enabled);
  const pb = layer.presentationBounds;
  const hasBaked = isBaked(layer);
  const position = hasBaked ? pb! : layer.pos;
  const ops = hasBaked ? [] : enabled;
  const grid = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.ceil(n)) : 0);
  const r0 = { width: grid(position.width), height: grid(position.height) };
  const budget = (w: number, h: number): Model | null => {
    if (max === undefined) return null;
    if (
      !Number.isSafeInteger(max) ||
      max < 0 ||
      !Number.isSafeInteger(w) ||
      w < 0 ||
      !Number.isSafeInteger(h) ||
      h < 0
    ) {
      return { ok: false, reason: 'budget-invalid' };
    }
    const px = w * h;
    if (!Number.isSafeInteger(px) || px > max) return { ok: false, reason: 'budget' };
    return null;
  };
  const needsSurface = ops.length > 0 || bitmap.width !== r0.width || bitmap.height !== r0.height;
  if (!needsSurface) {
    const refused = budget(r0.width, r0.height);
    if (refused) return refused;
    return { ok: true, bounds: { ...position }, size: r0, surface: false };
  }
  // The four corners of the source rectangle, carried through the enabled affine operations in order.
  const W = position.width;
  const H = position.height;
  let corners = [
    [0, 0],
    [W, 0],
    [W, H],
    [0, H],
  ] as Array<[number, number]>;
  for (const op of ops) {
    if (op.kind !== 'affine-transform') continue;
    const t = op.transform;
    corners = corners.map(([x, y]) => [t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f]);
  }
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    return { ok: false, reason: 'degenerate' };
  if (Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) return { ok: false, reason: 'coordinate' };
  if (width > 1_000_000 || height > 1_000_000 || width * height > 64 * 1024 * 1024)
    return { ok: false, reason: 'area' };
  for (const op of ops) {
    if (op.kind === 'affine-transform') continue;
    const args = (op as unknown as { args: Record<string, unknown> }).args;
    const fields =
      args.toolName === 'blur'
        ? ['radius']
        : args.toolName === 'color'
          ? ['grayscale', 'sepia', 'saturation']
          : ['brightness', 'contrast'];
    for (const field of fields) {
      const raw = args[field];
      if (raw === undefined || raw === null) continue;
      if (!Number.isFinite(Number(raw))) return { ok: false, reason: 'filter-arg' };
    }
  }
  const size = { width: grid(width), height: grid(height) };
  const refused = budget(size.width, size.height);
  if (refused) return refused;
  return { ok: true, bounds: { x: position.x + x, y: position.y + y, width, height }, size, surface: true };
}

const reasonOf = (o: { name: string; message: string }): string => {
  if (o.name === 'ProcessorStagingBudgetError') return 'budget';
  if (/no valid size for the staging budget/.test(o.message)) return 'budget-invalid';
  if (/degenerate bounds/.test(o.message)) return 'degenerate';
  if (/coordinate limits/.test(o.message)) return 'coordinate';
  if (/exceeds raster bounds/.test(o.message)) return 'area';
  if (o.name === 'FilterArgumentUnrenderableError') return 'filter-arg';
  return `other:${o.name}:${o.message}`;
};

const SEED_COUNT = Number(process.env.DESCRIBE_STAGE_SEEDS ?? 6);
const SEED_BASE = Number(process.env.DESCRIBE_STAGE_BASE ?? 1);
const SEEDS = Array.from({ length: SEED_COUNT }, (_, index) => SEED_BASE + index);
const PER_SEED = 700;

describe('describeProcessorStaging against stageProcessorInput over seeded layers', () => {
  it(`agrees on frame, size and every refusal, and allocates nothing (${SEEDS.length * PER_SEED} layers)`, () => {
    let total = 0;
    let refusals = 0;
    let surfaces = 0;
    const reasons: Record<string, number> = {};
    let modelChecked = 0;
    let modelSkipped = 0;
    for (const seed of SEEDS) {
      const rng = mulberry32(seed);
      for (let i = 0; i < PER_SEED; i += 1) {
        const { layer, bitmap, max, rotated } = makeCase(rng);
        const options = max === undefined ? {} : { maxPixelCount: max };

        canvases = 0;
        imageDatas = 0;
        contextCalls = 0;
        const described = outcome(() => describeProcessorStaging(layer, bitmap, options));
        expect([canvases, imageDatas, contextCalls], `describe allocated (seed ${seed} #${i})`).toEqual([0, 0, 0]);

        const captured: { staged: ProcessorStaging | null } = { staged: null };
        const head = outcome(() => {
          captured.staged = stageProcessorInput(layer, bitmap, options);
          return captured.staged;
        });
        const madeByHead = canvases;

        expect(described, `staging (seed ${seed} #${i})`).toEqual(head);
        if (captured.staged) {
          // What else a staging reports: whether the raster presents the layer's operations, and which operations it baked.
          const enabled = layer.operations.filter((operation) => operation.enabled);
          expect(captured.staged.presentationIsBaked, `presentationIsBaked (seed ${seed} #${i})`).toBe(
            isBaked(layer) || enabled.length > 0
          );
          expect(
            captured.staged.operations.map((operation) => operation.kind),
            `operations (seed ${seed} #${i})`
          ).toEqual(enabled.map((operation) => operation.kind));
        }
        total += 1;
        if (!described.ok) {
          refusals += 1;
          expect(madeByHead, 'a refused staging made no canvas').toBe(0);
          reasons[reasonOf(described)] = (reasons[reasonOf(described)] ?? 0) + 1;
        } else {
          surfaces += madeByHead;
        }

        const model = modelStaging(layer, bitmap, max);
        if (rotated) {
          modelSkipped += 1;
          // Arbitrary angles: the matrix product and the point-by-point carry differ in the last bits.
          if (
            model.ok &&
            described.ok &&
            Number.isFinite(model.bounds.width) &&
            Number.isFinite(described.bounds.width as number)
          ) {
            expect(Math.abs(model.bounds.width - (described.bounds.width as number))).toBeLessThan(1e-6);
            expect(Math.abs(model.size.width - described.size.width)).toBeLessThanOrEqual(1);
          }
          continue;
        }
        modelChecked += 1;
        if (!model.ok) {
          expect(described.ok, `model refuses ${model.reason} (seed ${seed} #${i})`).toBe(false);
          if (!described.ok) expect(reasonOf(described), `reason (seed ${seed} #${i})`).toBe(model.reason);
        } else {
          expect(described.ok, `model accepts (seed ${seed} #${i})`).toBe(true);
          if (described.ok) {
            // The matrix product and the corner-by-corner carry round differently in the last bits of a non-dyadic scale.
            for (const key of ['x', 'y', 'width', 'height'] as const) {
              const got = described.bounds[key] as number | 'NaN';
              const want = model.bounds[key];
              if (got === 'NaN' || !Number.isFinite(want)) expect(got, `${key} (seed ${seed} #${i})`).toBe(snap(want));
              else
                expect(Math.abs((got as number) - want), `${key} (seed ${seed} #${i})`).toBeLessThanOrEqual(
                  1e-9 * Math.max(1, Math.abs(want))
                );
            }
            const near = (v: number) => Math.abs(v - Math.round(v)) < 1e-6;
            if (!near(model.bounds.width) && !near(model.bounds.height)) expect(described.size).toEqual(model.size);
            else expect(Math.abs(described.size.width - model.size.width)).toBeLessThanOrEqual(1);
            expect(madeByHead, `surface made iff the model says so (seed ${seed} #${i})`).toBe(model.surface ? 1 : 0);
          }
        }
      }
    }
    // The sweep reaches every refusal and both kinds of staging, so the agreement above is not a run of one easy case.
    expect(total).toBe(SEEDS.length * PER_SEED);
    if (SEED_COUNT >= 6) {
      expect(refusals).toBeGreaterThan(total / 10);
      expect(surfaces).toBeGreaterThan(total / 20);
      for (const reason of ['degenerate', 'coordinate', 'area', 'filter-arg', 'budget', 'budget-invalid']) {
        expect(reasons[reason] ?? 0, reason).toBeGreaterThan(0);
      }
      expect(Object.keys(reasons).filter((reason) => reason.startsWith('other:'))).toEqual([]);
      expect(modelChecked).toBeGreaterThan(total / 2);
    }
    expect(modelChecked + modelSkipped).toBe(total);
  });
});

describe('the exact cap, cap + 1, and the selection cap of the hooks', () => {
  const layerOf = (w: number, h: number, ops: unknown[] = []) =>
    ({
      id: 'x',
      pos: { x: 3, y: 4, width: w, height: h },
      bitmap: bm(w, h),
      tmpCanvas: null,
      presentationBounds: null,
      operations: ops,
    }) as unknown as Layer;
  const translate = [
    { kind: 'affine-transform', enabled: true, id: 't', transform: { a: 1, b: 0, c: 0, d: 1, e: 1, f: 1 } },
  ];
  /** The size each layer is staged at, worked out from the layer, or 'area' when the affine bounds refuse it. */
  type Expected = { width: number; height: number } | 'area';
  const cases: Array<[string, Layer, Expected]> = [
    ['4096 x 4096 borrowed', layerOf(4096, 4096), { width: 4096, height: 4096 }],
    ['4097 x 4096 borrowed', layerOf(4097, 4096), { width: 4097, height: 4096 }],
    ['4096 x 4097 borrowed', layerOf(4096, 4097), { width: 4096, height: 4097 }],
    [
      '2048 x 8192 rotated a quarter turn',
      layerOf(2048, 8192, [
        { kind: 'affine-transform', enabled: true, id: 'q', transform: { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 } },
      ]),
      { width: 8192, height: 2048 },
    ],
    [
      '4096 x 4096 doubled by a scale',
      layerOf(2048, 2048, [
        { kind: 'affine-transform', enabled: true, id: 's', transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 } },
      ]),
      { width: 4096, height: 4096 },
    ],
    [
      '4097 x 4096 by a scale',
      layerOf(4097, 2048, [
        { kind: 'affine-transform', enabled: true, id: 's', transform: { a: 1, b: 0, c: 0, d: 2, e: 0, f: 0 } },
      ]),
      { width: 4097, height: 4096 },
    ],
    // 8192 x 8192 is exactly the area the affine bounds allow (64 Mi pixels): allowed with no cap, and one column more is not.
    ['8192 x 8192 = the affine area cap', layerOf(8192, 8192, translate), { width: 8192, height: 8192 }],
    ['8193 x 8192 = one column over the affine cap', layerOf(8193, 8192, translate), 'area'],
  ];
  it.each(cases)(
    "%s: describe and stage agree, and both give what the layer's size says",
    (_label, layer, expected) => {
      const bitmap = (layer.tmpCanvas ?? layer.bitmap) as ImageBitmap;
      for (const max of [
        MAX_RASTER_SELECTION_PIXELS - 1,
        MAX_RASTER_SELECTION_PIXELS,
        MAX_RASTER_SELECTION_PIXELS + 1,
        undefined,
      ]) {
        const options = max === undefined ? {} : { maxPixelCount: max };
        canvases = 0;
        const described = outcome(() => describeProcessorStaging(layer, bitmap, options));
        expect(canvases).toBe(0);
        expect(described).toEqual(outcome(() => stageProcessorInput(layer, bitmap, options)));
        if (expected === 'area') {
          expect(described.ok).toBe(false);
          if (!described.ok) expect(described.message).toMatch(/exceeds raster bounds/);
        } else {
          const fits = max === undefined || expected.width * expected.height <= max;
          expect(described.ok, `cap ${max}`).toBe(fits);
          if (described.ok) expect(described.size).toEqual(expected);
          else expect(described.name).toBe('ProcessorStagingBudgetError');
        }
      }
      if (expected !== 'area') {
        // The budget at exactly the staged size, and one pixel under it.
        const px = expected.width * expected.height;
        const before = canvases;
        expect(() => describeProcessorStaging(layer, bitmap, { maxPixelCount: px })).not.toThrow();
        expect(() => describeProcessorStaging(layer, bitmap, { maxPixelCount: px - 1 })).toThrow(
          ProcessorStagingBudgetError
        );
        expect(canvases - before, 'describe at the exact budget and one under made no surface').toBe(0);
      }
    }
  );
});

describe('the selection cap the filter hooks pass is behind the command refusal', () => {
  // The Filter dialog and the Filter Gallery ask `describeProcessorStaging` for a frame with the selection cap, but only after
  // `rasterCommandRefusal` has already refused a layer over it. The cap in the hook is defence in depth: while this holds, a
  // hook that dropped it would behave the same. If it stops holding, the cap in the hook has become the only guard.
  it('refuses every seeded layer the cap refuses, with the selection pixel limit, before a frame is measured', () => {
    let overTheCap = 0;
    for (const seed of SEEDS.slice(0, 3)) {
      const rng = mulberry32(seed + 1000);
      for (let i = 0; i < PER_SEED; i += 1) {
        const { layer, bitmap } = makeCase(rng);
        const capped = outcome(() =>
          describeProcessorStaging(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS })
        );
        if (capped.ok || capped.name !== 'ProcessorStagingBudgetError') continue;
        overTheCap += 1;
        const refusal = rasterCommandRefusal('filter', {
          layer,
          layers: {},
          foreignPreview: false,
          hasSelection: true,
        });
        expect(refusal, `seed ${seed} #${i}`).not.toBeNull();
        if (layer.tmpCanvas ?? layer.bitmap) expect(refusal!.code, `seed ${seed} #${i}`).toMatch(/pixel-limit$/);
      }
    }
    expect(overTheCap, 'some layers reached the cap').toBeGreaterThan(0);
  });
});
