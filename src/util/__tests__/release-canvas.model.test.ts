/**
 * `releaseCanvas` and `keepForCache` against a model of their contract, over seeded surfaces and call sequences.
 *
 * Contract: a canvas that was marked as kept by a cache is never touched by `releaseCanvas`, however often and in
 * whatever order it is released; every other value gets each side set to zero exactly once per call, in the order
 * width then height, a refusal on one side never stops the other, and nothing is ever thrown. The mark belongs to the
 * object itself: a copy, an object derived from it or a stand-in for it is not marked, and a mark placed after a
 * release does not bring the pixels back.
 *
 * Set RELEASE_MODEL_SEEDS for a long run. Lives under src/, so no meta-test registration is needed.
 */
import { describe, expect, it } from 'vitest';

import { keepForCache, releaseCanvas } from '../release-canvas.ts';

const SEEDS = Number(process.env.RELEASE_MODEL_SEEDS ?? '200');

function seeded(seed: number) {
  let state = (seed * 2246822519 + 5) >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

type Surface = {
  value: { width: number; height: number };
  log: string[];
  refuses: { width: boolean; height: boolean };
  /** Whether an assignment can reach anything that records it. */
  settable: boolean;
};

const KINDS = ['plain', 'refuse-width', 'refuse-height', 'refuse-both', 'accessor-only', 'frozen', 'proxy'] as const;

function surface(kind: (typeof KINDS)[number], width: number, height: number): Surface {
  const log: string[] = [];
  const refuses = {
    width: kind === 'refuse-width' || kind === 'refuse-both',
    height: kind === 'refuse-height' || kind === 'refuse-both',
  };
  const state = { width, height };
  if (kind === 'frozen')
    return { value: Object.freeze({ width, height }), log, refuses: { width: true, height: true }, settable: false };
  if (kind === 'accessor-only') {
    const value = {} as { width: number; height: number };
    Object.defineProperty(value, 'width', { get: () => state.width });
    Object.defineProperty(value, 'height', { get: () => state.height });
    return { value, log, refuses: { width: true, height: true }, settable: false };
  }
  const set = (side: 'width' | 'height', next: number) => {
    log.push(`${side}=${next}`);
    if (refuses[side]) throw new Error(`${side} refused`);
    state[side] = next;
  };
  if (kind === 'proxy') {
    // Every trap but `set` refuses, so a release that reads or inspects the object instead of assigning to it throws.
    const refuse = () => {
      throw new Error('inspected');
    };
    const value = new Proxy(state, {
      get: refuse,
      has: refuse,
      ownKeys: refuse,
      getPrototypeOf: refuse,
      getOwnPropertyDescriptor: refuse,
      set: (_target, key, next) => {
        set(key as 'width' | 'height', next as number);
        return true;
      },
    });
    return { value, log, refuses, settable: true };
  }
  const value = {
    get width() {
      return state.width;
    },
    set width(next: number) {
      set('width', next);
    },
    get height() {
      return state.height;
    },
    set height(next: number) {
      set('height', next);
    },
  };
  return { value, log, refuses, settable: true };
}

const sizeOf = (s: Surface) => {
  // The proxy cannot be read through itself; its last accepted assignments are what the log says.
  const accepted = { width: -1, height: -1 };
  for (const entry of s.log) {
    const [side, next] = entry.split('=') as ['width' | 'height', string];
    if (!s.refuses[side]) accepted[side] = Number(next);
  }
  return accepted;
};

describe('releaseCanvas against its model', () => {
  it('follows the model over seeded surfaces and call sequences, marked or not', () => {
    const reports: string[] = [];
    let skipped = 0;
    let released = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = seeded(seed);
      const surfaces = Array.from({ length: 3 }, () => surface(r.pick(KINDS), 5 + r.int(40), 5 + r.int(40)));
      const marked = new Set<number>();
      const expected = surfaces.map(() => [] as string[]);
      for (let step = 0; step < 12; step++) {
        const index = r.int(surfaces.length);
        const target = surfaces[index]!;
        if (r.int(4) === 0) {
          if (keepForCache(target.value) !== target.value)
            reports.push(`seed ${seed}: keepForCache changed the object`);
          marked.add(index);
          continue;
        }
        try {
          releaseCanvas(target.value);
        } catch (error) {
          reports.push(`seed ${seed} step ${step}: threw ${String(error)}`);
        }
        if (marked.has(index)) skipped += 1;
        else {
          released += 1;
          // Width then height, each tried even when the other was refused.
          if (target.settable) expected[index]!.push('width=0', 'height=0');
        }
      }
      surfaces.forEach((s, index) => {
        if (s.log.join(',') !== expected[index]!.join(','))
          reports.push(`seed ${seed} surface ${index}: ${s.log.join(',')} vs model ${expected[index]!.join(',')}`);
        // Where an assignment was accepted, the side ends at zero, unless the mark came before every release.
        if (s.settable && expected[index]!.length > 0) {
          const accepted = sizeOf(s);
          if (!s.refuses.width && accepted.width !== 0)
            reports.push(`seed ${seed} surface ${index}: width ${accepted.width}`);
          if (!s.refuses.height && accepted.height !== 0)
            reports.push(`seed ${seed} surface ${index}: height ${accepted.height}`);
        }
      });
    }
    expect(reports).toEqual([]);
    expect(skipped).toBeGreaterThan(SEEDS / 4);
    expect(released).toBeGreaterThan(SEEDS);
  });

  it('never touches a marked canvas, however many times or in whatever order it is released', () => {
    const { value, log } = surface('plain', 12, 8);
    keepForCache(value);
    for (let call = 0; call < 5; call++) releaseCanvas(value);
    expect(log).toEqual([]);
    expect([value.width, value.height]).toEqual([12, 8]);
  });

  it('keeps the mark with the object alone: a copy of a marked canvas is released as any other', () => {
    const { value, log } = surface('plain', 12, 8);
    keepForCache(value);
    const copy = { width: value.width, height: value.height };
    const spread = { ...value };
    releaseCanvas(copy);
    releaseCanvas(spread);
    expect([copy.width, copy.height, spread.width, spread.height]).toEqual([0, 0, 0, 0]);
    expect(log).toEqual([]);
    expect([value.width, value.height]).toEqual([12, 8]);
  });

  it('does not bring a canvas back by marking it after it was released', () => {
    const { value, log } = surface('plain', 12, 8);
    releaseCanvas(value);
    keepForCache(value);
    releaseCanvas(value);
    expect(log).toEqual(['width=0', 'height=0']);
    expect([value.width, value.height]).toEqual([0, 0]);
  });

  it('answers a value that is not an object as it always did: nothing thrown', () => {
    for (const value of [null, undefined, 0, 'canvas', true, Symbol('canvas')]) {
      expect(() => releaseCanvas(value as never)).not.toThrow();
    }
  });
});
