// Move hover outline guards, checked against an independent statement of what counts as usable geometry.
//
// A rectangle (the layer hover) is usable when x, y, width, height and the far edges x + width and y + height are
// finite and both sides are positive; a transformed one also needs a finite non-zero determinant and finite corners;
// an open or closed line (points or a custom path) may have one zero side but not two, and never a negative one.
// Anything else must clear the previous overlay, the grab cursor and the pending frame, and schedule nothing.
// Usable geometry must schedule exactly one frame and draw exactly the strokes the geometry implies.
//
// Cases: PH_ANTS_SWEEP_SEEDS (default 1000 sequences).
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Layer } from '../../contexts/layer-types.ts';
import { useMarchingAnts } from '../useAnts.ts';

type Rect = { x: number; y: number; width: number; height: number };
type Matrix = { a: number; b: number; c: number; d: number; e: number; f: number };
type LayerSpec = { pos: Rect; ops: Array<{ enabled: boolean; m: Matrix }> };
type Step =
  | { t: 'draw'; layer: LayerSpec; patch: Partial<Record<keyof Rect, number | undefined>> }
  | { t: 'points'; points: Array<{ x: number; y: number }>; closed: boolean }
  | { t: 'path'; bounds: Rect }
  | { t: 'clear' }
  | { t: 'frame' };

const IDENTITY: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function rectUsable(r: Rect, allowLine: boolean): boolean {
  const { x, y, width: w, height: h } = r;
  if (![x, y, w, h].every(finite) || !finite(x + w) || !finite(y + h)) return false;
  return allowLine ? w >= 0 && h >= 0 && (w > 0 || h > 0) : w > 0 && h > 0;
}

function product(layer: LayerSpec): Matrix {
  let t = IDENTITY;
  for (const { enabled, m } of layer.ops) {
    if (!enabled) continue;
    t = {
      a: m.a * t.a + m.c * t.b,
      b: m.b * t.a + m.d * t.b,
      c: m.a * t.c + m.c * t.d,
      d: m.b * t.c + m.d * t.d,
      e: m.a * t.e + m.c * t.f + m.e,
      f: m.b * t.e + m.d * t.f + m.f,
    };
  }
  return t;
}

const num = (v: number) => (Object.is(v, -0) ? '-0' : String(v));

/** What the hover of one layer looks like: null when unusable, else the stroke it must draw. */
function layerOutline(step: Step & { t: 'draw' }): { stroke: string; cursor: true } | null {
  const pos = { ...step.layer.pos, ...step.patch } as Rect;
  if (!rectUsable(pos, false)) return null;
  const t = product(step.layer);
  const eps = 1e-10;
  const identity =
    Math.abs(t.a - 1) <= eps &&
    Math.abs(t.b) <= eps &&
    Math.abs(t.c) <= eps &&
    Math.abs(t.d - 1) <= eps &&
    Math.abs(t.e) <= eps &&
    Math.abs(t.f) <= eps;
  if (identity)
    return { stroke: `strokeRect(${[pos.x, pos.y, pos.width, pos.height].map(num).join(',')})`, cursor: true };
  const det = t.a * t.d - t.b * t.c;
  if (!finite(det) || det === 0) return null;
  const corners = [
    [0, 0],
    [pos.width, 0],
    [pos.width, pos.height],
    [0, pos.height],
  ].map(([cx, cy]) => ({ x: t.a * cx! + t.c * cy! + t.e + pos.x, y: t.b * cx! + t.d * cy! + t.f + pos.y }));
  if (!corners.every((p) => finite(p.x) && finite(p.y))) return null;
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const box = {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
  if (!rectUsable(box, false)) return null;
  const text = corners.map((p, i) => `${i === 0 ? 'M' : 'L'}${num(p.x)},${num(p.y)}`).join(' ');
  return { stroke: `stroke([${text} Z])`, cursor: true };
}

function pointsOutline(step: Step & { t: 'points' }): { stroke: string; cursor: false } | null {
  const { points, closed } = step;
  if (points.length < 2 || !points.every((p) => finite(p.x) && finite(p.y))) return null;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  if (!rectUsable({ x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY }, true))
    return null;
  const text = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${num(p.x)},${num(p.y)}`).join(' ');
  return { stroke: `stroke([${text}${closed ? ' Z' : ''}])`, cursor: false };
}

const pickFrom = <T,>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
const rng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

const GOOD_SIZE = [1, 0.5, 2, 30, 40, 100, 1e-3, 1e-9, 4096, 1e6, 1e9, 1e15, 1e100, 1e308, Number.MIN_VALUE];
const BAD_SIZE = [0, -0, -1, -1e-9, NaN, Infinity, -Infinity, -Number.MAX_VALUE, Number.MAX_VALUE];
const COORD = [0, -0, 1, 2, -5, 20, 300, 1e6, -1e6, 1e15, 1e308, -1e308, Number.MAX_VALUE, NaN, Infinity, -Infinity];
const size = (next: () => number, bad: number) =>
  next() < bad ? pickFrom(next, BAD_SIZE) : next() < 0.5 ? pickFrom(next, GOOD_SIZE) : 1 + Math.floor(next() * 400);
const coord = (next: () => number, bad: number) =>
  next() < bad ? pickFrom(next, COORD) : Math.floor(next() * 600) - 100;

function matrix(next: () => number): Matrix {
  const r = next();
  if (r < 0.2) return IDENTITY;
  if (r < 0.25) return { ...IDENTITY, e: 1e-11, f: -1e-11 };
  if (r < 0.3) return { ...IDENTITY, a: 1 + 1e-9 };
  if (r < 0.4) return { ...IDENTITY, e: Math.floor(next() * 50) - 25, f: Math.floor(next() * 50) - 25 };
  if (r < 0.55) {
    const t = next() * Math.PI * 2;
    return { a: Math.cos(t), b: Math.sin(t), c: -Math.sin(t), d: Math.cos(t), e: Math.floor(next() * 20), f: 3 };
  }
  if (r < 0.7) return { ...IDENTITY, a: pickFrom(next, [-1, -2, 0.5, 3]), d: pickFrom(next, [1, -1, 0.25]) };
  if (r < 0.75) return { ...IDENTITY, c: pickFrom(next, [1, -1, 0.5]), b: pickFrom(next, [0, 0.3]) };
  if (r < 0.85) {
    return pickFrom(next, [
      { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 },
      { a: 1, b: 1, c: 1, d: 1, e: 0, f: 0 },
      { a: 1, b: 0, c: 0, d: 0, e: 0, f: 0 },
      { a: 1, b: 2, c: 2, d: 4, e: 5, f: 5 },
    ]);
  }
  if (r < 0.9) {
    return pickFrom(next, [
      { ...IDENTITY, e: Infinity },
      { ...IDENTITY, f: NaN },
      { ...IDENTITY, a: NaN },
      { ...IDENTITY, a: Infinity },
      { ...IDENTITY, e: 1e308, f: 1e308 },
    ]);
  }
  return pickFrom(next, [
    { ...IDENTITY, a: 1e-200, d: 1e-200 },
    { ...IDENTITY, a: 1e-100, d: 1e-100 },
    { ...IDENTITY, a: 1e200, d: 1e200 },
    { ...IDENTITY, a: 5e-324, d: 1e300 },
    { ...IDENTITY, a: 1e-12, d: 1 },
  ]);
}

function makeStep(next: () => number, bad: number): Step {
  const r = next();
  if (r < 0.4) {
    const layer: LayerSpec = {
      pos: { x: coord(next, bad), y: coord(next, bad), width: size(next, bad), height: size(next, bad) },
      ops: Array.from({ length: next() < 0.45 ? 0 : next() < 0.8 ? 1 : 2 }, () => ({
        enabled: next() < 0.85,
        m: matrix(next),
      })),
    };
    const patch: Partial<Record<keyof Rect, number | undefined>> = {};
    if (next() < 0.35) {
      const key = pickFrom(next, ['x', 'y', 'width', 'height'] as const);
      patch[key] = next() < 0.1 ? undefined : key === 'width' || key === 'height' ? size(next, 0.5) : coord(next, 0.5);
    }
    return { t: 'draw', layer, patch };
  }
  if (r < 0.6) {
    const n = pickFrom(next, [0, 1, 2, 2, 2, 3, 4]);
    const shape = next();
    const base = { x: coord(next, 0), y: coord(next, 0) };
    const points = Array.from({ length: n }, (_, i) => {
      if (shape < 0.15) return { ...base };
      if (shape < 0.3) return { x: base.x + i * 10, y: base.y };
      if (shape < 0.45) return { x: base.x, y: base.y + i * 10 };
      return { x: coord(next, bad), y: coord(next, bad) };
    });
    return { t: 'points', points, closed: next() < 0.5 };
  }
  if (r < 0.7) {
    return {
      t: 'path',
      bounds: {
        x: coord(next, bad),
        y: coord(next, bad),
        width: size(next, bad + 0.15),
        height: size(next, bad + 0.15),
      },
    };
  }
  if (r < 0.75) return { t: 'clear' };
  return { t: 'frame' };
}

describe('Move hover outline: usable and degenerate geometry', () => {
  let frames: Map<number, FrameRequestCallback>;
  let rafCalls: number;
  let log: string[];
  const saved: { raf?: typeof requestAnimationFrame; cancel?: typeof cancelAnimationFrame; path?: typeof Path2D } = {};

  beforeEach(() => {
    frames = new Map();
    rafCalls = 0;
    log = [];
    let nextId = 1;
    saved.raf = globalThis.requestAnimationFrame;
    saved.cancel = globalThis.cancelAnimationFrame;
    saved.path = globalThis.Path2D;
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      rafCalls++;
      frames.set(nextId, callback);
      return nextId++;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      frames.delete(id);
    };
    class RecordedPath {
      commands: string[] = [];
      moveTo(x: number, y: number) {
        this.commands.push(`M${num(x)},${num(y)}`);
      }
      lineTo(x: number, y: number) {
        this.commands.push(`L${num(x)},${num(y)}`);
      }
      closePath() {
        this.commands.push('Z');
      }
    }
    globalThis.Path2D = RecordedPath as unknown as typeof Path2D;
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = saved.raf!;
    globalThis.cancelAnimationFrame = saved.cancel!;
    globalThis.Path2D = saved.path!;
  });

  const show = (value: unknown): string => {
    if (typeof value === 'number') return num(value);
    if (value && typeof value === 'object' && 'commands' in value)
      return `[${(value as { commands: string[] }).commands.join(' ')}]`;
    return String(value);
  };

  function mount() {
    const store: Record<string, unknown> = { globalAlpha: 1 };
    const ctx = new Proxy(store, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return (...args: unknown[]) => {
          log.push(`${prop}(${args.map(show).join(',')})`);
        };
      },
      set(target, prop: string, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    canvas.getContext = (() => ctx) as unknown as typeof canvas.getContext;
    const container = document.createElement('div');
    const hook = renderHook(() =>
      useMarchingAnts({ overlayRef: { current: canvas }, containerRef: { current: container } })
    );
    const runFrames = () => {
      const pending = [...frames.entries()].sort((l, r) => l[0] - r[0]);
      frames.clear();
      act(() => pending.forEach(([, callback]) => callback(0)));
    };
    return { hook, container, runFrames };
  }

  const toLayer = (spec: LayerSpec) =>
    ({
      pos: spec.pos,
      operations: spec.ops.map((o, i) => ({
        id: `op${i}`,
        kind: 'affine-transform',
        enabled: o.enabled,
        transform: o.m,
      })),
    }) as unknown as Layer;

  /** Applies one step and checks everything the contract says about it. */
  function apply(
    api: ReturnType<typeof mount>['hook']['result']['current'],
    s: Step,
    state: { expected: { stroke: string; cursor: boolean } | null; painted: boolean },
    env: { container: HTMLElement; runFrames: () => void }
  ): string | null {
    log.length = 0;
    const rafBefore = rafCalls;
    switch (s.t) {
      case 'draw':
      case 'points':
      case 'path': {
        const outline =
          s.t === 'draw'
            ? layerOutline(s)
            : s.t === 'points'
              ? pointsOutline(s)
              : rectUsable(s.bounds, true)
                ? { stroke: 'custom', cursor: false as const }
                : null;
        const path = new Path2D();
        act(() => {
          if (s.t === 'draw') api.draw(toLayer(s.layer), s.patch as never);
          else if (s.t === 'points') api.drawPoints(s.points, s.closed);
          else api.drawPath(path, s.bounds);
        });
        if (outline === null) {
          if (frames.size !== 0) return 'an unusable outline left a frame pending';
          if (env.container.classList.contains('cursor-grab')) return 'an unusable outline left the grab cursor';
          if (rafCalls !== rafBefore) return 'an unusable outline requested a frame';
          const erases = log.filter((l) => l.startsWith('clearRect(')).length;
          if (erases !== (state.painted ? 1 : 0))
            return `previous overlay erased ${erases} times (painted=${state.painted})`;
          state.expected = null;
          state.painted = false;
        } else {
          if (frames.size !== 1) return `a usable outline left ${frames.size} frames pending`;
          if (env.container.classList.contains('cursor-grab') !== outline.cursor)
            return 'wrong grab cursor for a usable outline';
          state.expected = outline.stroke === 'custom' ? { stroke: `stroke(${show(path)})`, cursor: false } : outline;
        }
        return null;
      }
      case 'clear':
        act(() => api.clear());
        if (frames.size !== 0 || env.container.classList.contains('cursor-grab'))
          return 'clear left a frame or the cursor';
        state.expected = null;
        state.painted = false;
        return null;
      case 'frame': {
        env.runFrames();
        if (state.expected === null) {
          if (log.some((l) => l.startsWith('stroke'))) return 'a frame drew without an outline';
          if (frames.size !== 0) return 'a frame was scheduled without an outline';
          return null;
        }
        const strokes = log.filter((l) => l.startsWith('stroke'));
        if (strokes.length !== 2 || strokes.some((l) => l !== state.expected!.stroke)) {
          return `drew ${JSON.stringify(strokes)}, expected two of ${state.expected.stroke}`;
        }
        const erases = log.filter((l) => l.startsWith('clearRect(')).length;
        if (erases !== (state.painted ? 1 : 0)) return `frame erased ${erases} times (painted=${state.painted})`;
        if (frames.size !== 1) return 'the animation did not continue with exactly one pending frame';
        state.painted = true;
        return null;
      }
    }
  }

  const SEEDS = Number(process.env.PH_ANTS_SWEEP_SEEDS ?? 1000);

  it(`schedules nothing for unusable geometry and draws exactly the implied strokes for usable geometry (${SEEDS} sequences)`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 5; seed++) {
      const next = rng(seed * 2654435761 + 99);
      const bad = pickFrom(next, [0, 0.05, 0.2, 0.5]);
      const steps = Array.from({ length: 6 + Math.floor(next() * 22) }, () => makeStep(next, bad));
      frames.clear();
      const env = mount();
      const state = { expected: null as { stroke: string; cursor: boolean } | null, painted: false };
      try {
        for (const [index, s] of steps.entries()) {
          const problem = apply(env.hook.result.current, s, state, env);
          if (problem) {
            failures.push(`seed ${seed} step ${index} (${s.t}): ${problem}`);
            break;
          }
        }
      } finally {
        env.hook.unmount();
      }
    }
    expect(failures).toEqual([]);
  });

  describe('named geometry', () => {
    const outcome = (s: Step) => {
      const env = mount();
      const state = { expected: null as { stroke: string; cursor: boolean } | null, painted: false };
      try {
        const problem = apply(env.hook.result.current, s, state, env);
        return { problem, scheduled: frames.size, cursor: env.container.classList.contains('cursor-grab') };
      } finally {
        env.hook.unmount();
      }
    };
    const rect = (width: number, height: number, x = 10, y = 20): Rect => ({ x, y, width, height });
    const layer = (pos: Rect, m?: Matrix): Step => ({
      t: 'draw',
      layer: { pos, ops: m ? [{ enabled: true, m }] : [] },
      patch: {},
    });

    it.each([
      ['a mirrored layer (negative determinant)', layer(rect(30, 40), { ...IDENTITY, a: -1 })],
      ['a layer mirrored on both axes', layer(rect(30, 40), { ...IDENTITY, a: -1, d: -1 })],
      ['a layer with a tiny but non-zero determinant', layer(rect(30, 40), { ...IDENTITY, a: 1e-12 })],
      ['a one pixel rectangle', layer(rect(1, 1))],
      ['a sub-pixel rectangle', layer(rect(0.001, 0.001))],
      ['a very large but finite rectangle', layer(rect(1e15, 1e15))],
      [
        'a horizontal open line',
        {
          t: 'points',
          points: [
            { x: 0, y: 5 },
            { x: 100, y: 5 },
          ],
          closed: false,
        },
      ],
      [
        'a vertical open line',
        {
          t: 'points',
          points: [
            { x: 5, y: 0 },
            { x: 5, y: 100 },
          ],
          closed: false,
        },
      ],
      [
        'a closed two point line',
        {
          t: 'points',
          points: [
            { x: 0, y: 5 },
            { x: 100, y: 5 },
          ],
          closed: true,
        },
      ],
      ['a custom path with one zero side', { t: 'path', bounds: rect(30, 0) }],
    ] as Array<[string, Step]>)('keeps %s', (_name, s) => {
      const got = outcome(s);
      expect(got.problem).toBeNull();
      expect(got.scheduled).toBe(1);
    });

    it.each([
      [
        'a collapsed shear (determinant zero, positive bounding box)',
        layer(rect(30, 40), { a: 1, b: 1, c: 1, d: 1, e: 0, f: 0 }),
      ],
      ['a determinant that overflows', layer(rect(30, 40), { ...IDENTITY, a: 1e200, d: 1e200 })],
      ['a determinant that underflows to zero', layer(rect(30, 40), { ...IDENTITY, a: 1e-200, d: 1e-200 })],
      [
        'a transform that collapses the rectangle numerically to a point',
        layer(rect(0.5, 40), { ...IDENTITY, a: 5e-324, d: 1e300 }),
      ],
      ['a far edge that overflows', layer({ x: 1e308, y: 0, width: 1e308, height: 5 })],
      ['a non-finite translation', layer(rect(30, 40), { ...IDENTITY, e: Infinity })],
      [
        'a coincident open line',
        {
          t: 'points',
          points: [
            { x: 5, y: 5 },
            { x: 5, y: 5 },
          ],
          closed: false,
        },
      ],
      [
        'points spanning the whole finite range',
        {
          t: 'points',
          points: [
            { x: -1e308, y: 0 },
            { x: 1e308, y: 5 },
          ],
          closed: false,
        },
      ],
      ['a custom path with both sides zero', { t: 'path', bounds: rect(0, 0) }],
      ['a custom path with a negative side', { t: 'path', bounds: rect(-1, 30) }],
    ] as Array<[string, Step]>)('refuses %s', (_name, s) => {
      const got = outcome(s);
      expect(got.problem).toBeNull();
      expect(got.scheduled).toBe(0);
      expect(got.cursor).toBe(false);
    });
  });
});
