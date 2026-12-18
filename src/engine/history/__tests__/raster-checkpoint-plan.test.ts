/**
 * PEWORK-266 (A9): prefix identities, replay-start planner, checkpoint policy and barrier-aware replay starts. Fixtures
 * are hand-computed; the properties compare against brute-force oracles written from the definitions, not the code.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CHECKPOINT_STRIDE,
  planCheckpoints,
  prefixIdentities,
  replayStartFor,
  resolveCheckpointPolicy,
  checkpointsToPut,
  resolveReplayStarts,
  type CheckpointStep,
  type StepCost,
} from '../raster-checkpoint-plan.ts';

const mulberry32 = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const revoked = (): unknown => {
  const { proxy, revoke } = Proxy.revocable([] as unknown[], {});
  revoke();
  return proxy;
};
const revokedObject = (): unknown => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

type Step = CheckpointStep & { ms: number | null };
const costOf: StepCost<Step> = { estimateReplayMs: (step) => step.ms };
const s = (layerId: string | null, ms: number | null, extra: Partial<Step> = {}): Step => ({ layerId, ms, ...extra });

const ids = (steps: unknown, baseline = 'base'): readonly string[] => {
  const r = prefixIdentities(steps, baseline);
  if (!r.ok) throw new Error(r.message);
  return r.identities;
};

describe('prefixIdentities', () => {
  const timeline = [{ entryId: 'e0' }, { entryId: 'e1' }, { entryId: 'e2', disabled: false }, { entryId: 'e3' }];

  it('is deterministic, 32 hex digits per index, distinct per index, and frozen', () => {
    const a = ids(timeline);
    expect(a).toEqual(ids(timeline));
    expect(a).toHaveLength(4);
    for (const id of a) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(a).size).toBe(4);
    expect(Object.isFrozen(a)).toBe(true);
    expect(ids([], 'base')).toEqual([]);
  });

  it('a change at index j changes exactly the identities from j on', () => {
    const base = ids(timeline);
    const toggled = ids(timeline.map((e, i) => (i === 2 ? { ...e, disabled: true } : e)));
    expect(toggled.slice(0, 2)).toEqual(base.slice(0, 2));
    expect(toggled[2]).not.toBe(base[2]);
    expect(toggled[3]).not.toBe(base[3]);
    const renamed = ids(timeline.map((e, i) => (i === 1 ? { entryId: 'x1' } : e)));
    expect(renamed[0]).toBe(base[0]);
    expect(renamed.slice(1).every((id, i) => id !== base[i + 1])).toBe(true);
    // `disabled: false` and an absent flag are the same thing.
    expect(ids(timeline.map((e) => ({ entryId: e.entryId })))).toEqual(base);
  });

  it('a change of the baseline identity changes every identity', () => {
    const a = ids(timeline, 'frame:f1|sel:s1');
    const b = ids(timeline, 'frame:f1|sel:s2');
    expect(a.every((id, i) => id !== b[i])).toBe(true);
  });

  it('the encoding is prefix-free: re-splitting the same characters gives other identities', () => {
    expect(ids([{ entryId: 'ab' }, { entryId: 'c' }]).at(-1)).not.toBe(
      ids([{ entryId: 'a' }, { entryId: 'bc' }]).at(-1)
    );
    expect(ids([{ entryId: 'a' }], 'xy')[0]).not.toBe(ids([{ entryId: 'ya' }], 'x')[0]);
    // The enabled tag is the code unit of 'E', so without length prefixes ['a', 'b'] and ['aEb'] would encode alike.
    expect(ids([{ entryId: 'a' }, { entryId: 'b' }]).at(-1)).not.toBe(ids([{ entryId: 'aEb' }]).at(-1));
    // Likewise with the no-digest tag 'N' after each entry: ['a', 'b'] against ['aNEb'].
    expect(ids([{ entryId: 'a' }, { entryId: 'b' }]).at(-1)).not.toBe(ids([{ entryId: 'aNEb' }]).at(-1));
  });

  it('an optional content digest joins the identity and is prefix-free with the entry id', () => {
    const plain = ids([{ entryId: 'a' }, { entryId: 'b' }]);
    const d1 = ids([{ entryId: 'a', contentDigest: 'x1' }, { entryId: 'b' }]);
    const d2 = ids([{ entryId: 'a', contentDigest: 'x2' }, { entryId: 'b' }]);
    // Same id, other content: every identity from that entry on changes; earlier ones do not.
    expect(d1[0]).not.toBe(plain[0]);
    expect(d1[0]).not.toBe(d2[0]);
    expect(d1[1]).not.toBe(d2[1]);
    expect(ids([{ entryId: 'a', contentDigest: 'x1' }])[0]).toBe(d1[0]);
    // An empty digest is still a digest, and digest text cannot pose as a following entry.
    expect(ids([{ entryId: 'a', contentDigest: '' }])[0]).not.toBe(plain[0]);
    expect(ids([{ entryId: 'a', contentDigest: 'b' }])[0]).not.toBe(plain[1]);
    expect(prefixIdentities([{ entryId: 'a', contentDigest: 3 }], '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities([{ entryId: 'a', contentDigest: 'x'.repeat(513) }], '')).toMatchObject({
      code: 'invalid-steps',
    });
  });

  it('both lanes see every code unit: ids differing only in the high byte of one character differ', () => {
    // U+0141 and U+0241 differ only in the high byte.
    const hi1 = ids([{ entryId: String.fromCharCode(0x141) }])[0];
    const hi2 = ids([{ entryId: String.fromCharCode(0x241) }])[0];
    expect(hi1.slice(0, 16)).not.toBe(hi2.slice(0, 16));
    expect(hi1.slice(16)).not.toBe(hi2.slice(16));
    expect(ids([{ entryId: 'a' }])[0].slice(0, 16)).not.toBe(ids([{ entryId: 'b' }])[0].slice(0, 16));
    expect(ids([{ entryId: 'a' }])[0].slice(16)).not.toBe(ids([{ entryId: 'b' }])[0].slice(16));
  });

  it('gives no collisions over many random timelines', () => {
    const rnd = mulberry32(99);
    const seen = new Map<string, string>();
    for (let trial = 0; trial < 3000; trial += 1) {
      const n = 1 + Math.floor(rnd() * 6);
      const steps = Array.from({ length: n }, () => ({ entryId: `e${Math.floor(rnd() * 4)}`, disabled: rnd() < 0.3 }));
      const baseline = `b${Math.floor(rnd() * 3)}`;
      const got = ids(steps, baseline);
      steps.forEach((_, i) => {
        const canonical = JSON.stringify([baseline, steps.slice(0, i + 1)]);
        const prior = seen.get(got[i]);
        if (prior !== undefined) expect(prior).toBe(canonical);
        seen.set(got[i], canonical);
      });
    }
    expect(seen.size).toBeGreaterThan(1000);
  });

  it('refuses hostile input without throwing', () => {
    expect(prefixIdentities(timeline, 3)).toMatchObject({ ok: false, code: 'invalid-baseline' });
    expect(prefixIdentities(timeline, 'x'.repeat(65_537))).toMatchObject({ code: 'invalid-baseline' });
    expect(prefixIdentities('abc', '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities(revoked(), '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities([revokedObject()], '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities([{ entryId: '' }], '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities([{ entryId: 'a', disabled: 1 }], '')).toMatchObject({ code: 'invalid-steps' });
    expect(prefixIdentities([null], '')).toMatchObject({ code: 'invalid-steps' });
  });
});

describe('replayStartFor', () => {
  it.each([
    [0, [], 'origin', null, 1],
    [5, [], 'origin', null, 6],
    [5, [6, 7], 'origin', null, 6],
    [5, [5], 'checkpoint', 5, 0],
    [5, [4], 'checkpoint', 4, 1],
    [5, [0], 'checkpoint', 0, 5],
    [9, [2, 8, 3, 10, 8], 'checkpoint', 8, 1],
    [10, [3, 6, 9], 'checkpoint', 9, 1],
  ] as const)('target %i over %j', (target, cached, start, index, steps) => {
    const r = replayStartFor(target, [...cached]);
    if (!r.ok) throw new Error('refused');
    expect(r.start).toBe(start);
    expect(r.replaySteps).toBe(steps);
    if (r.start === 'checkpoint') expect(r.index).toBe(index);
    expect(Object.isFrozen(r)).toBe(true);
  });

  it('refuses a bad target, a non-array and a revoked proxy; ignores malformed indices', () => {
    for (const bad of [-1, 1.5, NaN, Infinity, '3', null, undefined, 2 ** 53]) {
      expect(replayStartFor(bad, [])).toMatchObject({ ok: false, code: 'invalid-target' });
    }
    expect(replayStartFor(3, 'abc')).toMatchObject({ ok: false, code: 'invalid-steps' });
    expect(replayStartFor(3, revoked())).toMatchObject({ ok: false, code: 'invalid-steps' });
    expect(replayStartFor(10, [-1, 2.5, NaN, '4', null, 3, Infinity])).toMatchObject({ index: 3, ignored: 6 });
    const hostile = [1, 2, 3];
    Object.defineProperty(hostile, 2, {
      get() {
        throw new Error('boom');
      },
    });
    expect(replayStartFor(5, hostile)).toMatchObject({ ok: true, index: 2, ignored: 1 });
  });

  it('matches a sort-and-scan oracle on random inputs', () => {
    const rnd = mulberry32(7);
    for (let trial = 0; trial < 2000; trial += 1) {
      const target = Math.floor(rnd() * 40);
      const cached = Array.from({ length: Math.floor(rnd() * 8) }, () => Math.floor(rnd() * 50));
      const found = [...cached].sort((a, b) => b - a).find((c) => c <= target);
      const r = replayStartFor(target, cached);
      if (found === undefined) expect(r).toMatchObject({ start: 'origin', replaySteps: target + 1 });
      else expect(r).toMatchObject({ start: 'checkpoint', index: found, replaySteps: target - found });
    }
  });
});

describe('resolveCheckpointPolicy', () => {
  it('defaults and validates, hostile options included', () => {
    expect(resolveCheckpointPolicy(undefined)).toEqual({
      stride: DEFAULT_CHECKPOINT_STRIDE,
      cheapThresholdMs: 50,
      maxReplayMsBetweenCheckpoints: 2000,
    });
    for (const bad of [
      null,
      3,
      { stride: 0 },
      { stride: 1.5 },
      { stride: 1025 },
      { cheapThresholdMs: -1 },
      { cheapThresholdMs: NaN },
      { maxReplayMsBetweenCheckpoints: 0 },
      { maxReplayMsBetweenCheckpoints: Infinity },
      revokedObject(),
    ]) {
      expect(resolveCheckpointPolicy(bad)).toMatchObject({ ok: false, code: 'invalid-options' });
    }
  });
});

const plan = (steps: Step[], options: Parameters<typeof planCheckpoints>[2]) => {
  const p = planCheckpoints(steps, costOf, options);
  if (!p.ok) throw new Error(p.message);
  return p;
};

const pairs = (p: { checkpoints: readonly { index: number; layerId: string }[] }) =>
  p.checkpoints.map((c) => `${c.index}:${c.layerId}`);

describe('planCheckpoints: hand-computed fixtures', () => {
  it('every k-th expensive step on a layer; cheap and non-raster steps do not count toward the stride', () => {
    const steps = [
      s(null, null), // 0 not raster
      s('a', 100), // 1 a#1
      s('a', 10), // 2 cheap
      s('a', 100), // 3 a#2
      s('b', 100), // 4 b#1
      s('a', 100), // 5 a#3 -> checkpoint (stride)
      s('b', 5), // 6 cheap
      s('b', 100), // 7 b#2
      s('b', 100), // 8 b#3 -> checkpoint
      s('a', 100), // 9 a#1
    ];
    const p = plan(steps, { stride: 3, maxReplayMsBetweenCheckpoints: 1e9 });
    expect(pairs(p)).toEqual(['5:a', '8:b']);
    expect(p.decisions[5].checkpoints).toEqual([{ index: 5, layerId: 'a', reason: 'stride' }]);
    expect(p.decisions[4].checkpoints).toEqual([]);
    expect(p.decisions[0].costClass).toBe('not-raster');
    expect(p.decisions[2].costClass).toBe('cheap');
    expect(Object.isFrozen(p.decisions[0])).toBe(true);
    expect(Object.isFrozen(p.checkpoints)).toBe(true);
  });

  it('100 cheap steps of 49 ms on one layer: the ceiling fires every 41 steps (41 x 49 = 2009 ms)', () => {
    const p = plan(
      Array.from({ length: 100 }, () => s('a', 49)),
      { stride: 4 }
    );
    expect(pairs(p)).toEqual(['40:a', '81:a']);
    expect(p.decisions[40].checkpoints[0].reason).toBe('replay-ceiling');
    expect(p.decisions[39].windowMs).toBe(1960);
    expect(p.decisions[40].windowMs).toBe(0);
  });

  it('three layers of 1900 ms each: the window spans layers; ties go to the stepping layer', () => {
    const p = plan([s('a', 1900), s('b', 1900), s('c', 1900)], { stride: 10 });
    // 1900 < 2000; 3800: a and b tie at 1900 -> b (this step's layer), leaving a's 1900; then c likewise.
    expect(pairs(p)).toEqual(['1:b', '2:c']);
    expect(p.decisions.map((d) => d.windowMs)).toEqual([1900, 1900, 1900]);
  });

  it('a heavy layer does not make every small step on another layer copy a raster', () => {
    // A 1999 ms, then 20 x 1 ms on B: the first B step brings the window to 2000; A holds the most, so A is
    // checkpointed at index 1 (A's raster after B's entry 1) and the rest of the B steps stay below the ceiling.
    const probe1 = plan([s('a', 1999), ...Array.from({ length: 20 }, () => s('b', 1))], { stride: 4 });
    expect(pairs(probe1)).toEqual(['1:a']);
    expect(probe1.decisions[1].windowMs).toBe(1);
    const probe2 = plan([s('a', 1990), ...Array.from({ length: 50 }, () => s('b', 10))], { stride: 1000 });
    expect(pairs(probe2)).toEqual(['1:a']);
    expect(probe2.decisions.at(-1)?.windowMs).toBe(500);
  });

  it('the ceiling takes the heaviest layer, wherever it sits in insertion order; equal holders go to the smallest id', () => {
    // b was seen first but holds less: a is chosen.
    expect(pairs(plan([s('b', 100), s('a', 1899), s('c', 1)], { stride: 10 }))).toEqual(['2:a']);
    // c and b tie at 990 and the stepping layer a holds 20: the smaller id, b.
    expect(pairs(plan([s('c', 990), s('b', 990), s('a', 20)], { stride: 10 }))).toEqual(['2:b']);
  });

  it('a step with no raster layer adds nothing to the window and never triggers a checkpoint', () => {
    const p = plan([s(null, 1500), s('a', 600), s('a', 600)], { stride: 10 });
    expect(pairs(p)).toEqual([]);
    expect(p.decisions.map((d) => d.windowMs)).toEqual([0, 600, 1200]);
    // Null-layer time that no checkpoint can skip does not make other layers copy rasters.
    const alternating = plan(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? s('b', 1) : s(null, 2000))),
      { stride: 1000 }
    );
    expect(pairs(alternating)).toEqual([]);
    expect(pairs(plan([s('a', 1000), s(null, 2500), s('b', 0)], { stride: 10 }))).toEqual([]);
    expect(pairs(plan([s('a', 900), s('b', 900), s(null, 3000), s('c', 10)], { stride: 10 }))).toEqual([]);
  });

  it('a removed layer leaves the window and is never checkpointed after its removal', () => {
    // A at 1500 is deleted (a null step), then M at 600: no checkpoint, and certainly none of A.
    const deleted = plan([s('a', 1500), s(null, 5, { removes: ['a'] }), s('m', 600)], { stride: 10 });
    expect(pairs(deleted)).toEqual([]);
    expect(deleted.decisions.map((d) => d.windowMs)).toEqual([1500, 0, 600]);
    // A removal on another layer's step drops A before the ceiling choice.
    const other = plan([s('a', 1500), s('b', 600, { removes: ['a'] }), s('b', 1500)], { stride: 10 });
    expect(pairs(other)).toEqual(['2:b']);
    // A disabled removal removes nothing.
    const disabled = plan([s('a', 1500), s(null, 5, { removes: ['a'], disabled: true }), s('m', 600)], { stride: 10 });
    expect(pairs(disabled)).toEqual(['2:a']);
    // The id used again later is a new layer with fresh counters.
    const reused = plan([s('a', 1500), s(null, 0, { removes: ['a'] }), s('a', 600)], { stride: 10 });
    expect(pairs(reused)).toEqual([]);
  });

  it('maps merges and removals as history-replay.ts does', () => {
    // MERGE with a stored source: the result layer, every other present layer removed, no reads. Replay builds m from
    // the stored source, so a's time leaves the window and m starts fresh.
    const merged = plan([s('a', 1500), s('b', 100), s('m', 10, { removes: ['a', 'b'] }), s('m', 600)], { stride: 10 });
    expect(merged.decisions.map((d) => d.windowMs)).toEqual([1500, 1600, 10, 610]);
    expect(pairs(merged)).toEqual([]);
    // MERGE with no source changes nothing in replay: it removes nothing, and a keeps its time (pair to the above).
    const noSource = plan([s('a', 1500), s('b', 100), s(null, 0), s('a', 600)], { stride: 10 });
    expect(noSource.decisions.map((d) => d.windowMs)).toEqual([1500, 1600, 1600, 100]);
    expect(pairs(noSource)).toEqual(['3:a']);
    // REMOVE_ACTION of a layer: a null step removing that layer.
    const removedLayer = plan([s('a', 1500), s(null, 1, { removes: ['a'] }), s('b', 600)], { stride: 10 });
    expect(pairs(removedLayer)).toEqual([]);
    expect(removedLayer.decisions[1].windowMs).toBe(0);
    // A step may not remove its own layer; removal lists are validated whatever the layer, null included.
    for (const layerId of ['a', null]) {
      const bad = [{ removes: [''] }, { removes: revoked() }, { removes: 'a' }, { reads: [''] }, { reads: revoked() }];
      for (const extra of bad) {
        expect(planCheckpoints([s(layerId, 1, extra as never)], costOf)).toMatchObject({ code: 'invalid-steps' });
        expect(resolveReplayStarts([s(layerId, 1, extra as never)], 0, {})).toMatchObject({ code: 'invalid-steps' });
      }
    }
    expect(planCheckpoints([s('a', 1, { removes: ['a'] })], costOf)).toMatchObject({ code: 'invalid-steps' });
  });

  it('a stride checkpoint and a ceiling checkpoint can land at the same index on different layers', () => {
    // stride 2 on b; a holds 1500 so at index 2 the window is 1500 + 300 + 300 = 2100: b by stride (-> 1500), done.
    const p = plan([s('a', 1500), s('b', 300), s('b', 300)], { stride: 2 });
    expect(p.checkpoints).toEqual([{ index: 2, layerId: 'b', reason: 'stride' }]);
    // stride 2 on b at index 2 and the window still over: a then.
    const q = plan([s('a', 1950), s('b', 60), s('b', 60)], { stride: 2, maxReplayMsBetweenCheckpoints: 2000 });
    // index 1: 2010 -> a (1950) chosen; index 2: b stride.
    expect(pairs(q)).toEqual(['1:a', '2:b']);
  });

  it('exactly at the ceiling checkpoints; exactly at the cheap threshold is expensive', () => {
    expect(pairs(plan([s('a', 1000), s('a', 1000)], { stride: 10 }))).toEqual(['1:a']);
    const p = plan([s('a', 50), s('a', 49.999)], { stride: 1 });
    expect(p.decisions.map((d) => d.costClass)).toEqual(['expensive', 'cheap']);
    expect(pairs(p)).toEqual(['0:a']);
  });

  it('disabled steps are skipped: no cost, no stride count, never a checkpoint', () => {
    const p = plan([s('a', 1500, { disabled: true }), s('a', 600), s('a', 900, { disabled: true }), s('a', 100)], {
      stride: 2,
    });
    expect(p.decisions.map((d) => d.costClass)).toEqual(['disabled', 'expensive', 'disabled', 'expensive']);
    expect(pairs(p)).toEqual(['3:a']);
    expect(p.decisions[0].estimateMs).toBeNull();
    expect(p.decisions[1].windowMs).toBe(600);
  });

  it('unknown costs count toward the stride but add no milliseconds', () => {
    const throwing: StepCost<Step> = {
      estimateReplayMs: (step) => {
        if (step.ms === -1) throw new Error('model missing');
        return step.ms;
      },
    };
    const steps = [s('a', null), s('a', NaN), s('a', -1), s('a', Infinity), s('a', null)];
    const p = planCheckpoints(steps, throwing, { stride: 2, maxReplayMsBetweenCheckpoints: 1 });
    if (!p.ok) throw new Error(p.message);
    expect(p.decisions.every((d) => d.costClass === 'unknown' && d.windowMs === 0)).toBe(true);
    expect(pairs(p)).toEqual(['1:a', '3:a']);
  });

  it('refuses hostile steps and cost models, revoked proxies included', () => {
    expect(planCheckpoints('x' as never, costOf)).toMatchObject({ ok: false, code: 'invalid-steps' });
    expect(planCheckpoints(revoked() as never, costOf)).toMatchObject({ code: 'invalid-steps' });
    expect(planCheckpoints([revokedObject()] as never, costOf)).toMatchObject({ code: 'invalid-steps' });
    expect(planCheckpoints([], revokedObject() as never)).toMatchObject({ code: 'invalid-cost' });
    expect(planCheckpoints([], {} as never)).toMatchObject({ code: 'invalid-cost' });
    expect(planCheckpoints([s('', 1)], costOf)).toMatchObject({ code: 'invalid-steps' });
    expect(planCheckpoints([{ layerId: 3 } as never], costOf)).toMatchObject({ code: 'invalid-steps' });
    expect(planCheckpoints([s('a', 1, { disabled: 'yes' as never })], costOf)).toMatchObject({
      code: 'invalid-steps',
    });
    expect(planCheckpoints([s('a', 1, { reads: revoked() as never })], costOf)).toMatchObject({
      code: 'invalid-steps',
    });
    expect(planCheckpoints([], costOf, { stride: 0 })).toMatchObject({ code: 'invalid-options' });
  });
});

describe('planCheckpoints: properties against an oracle computed from the checkpoint positions', () => {
  it('all-expensive single layer: undo after N steps with every k-th cached replays at most k - 1 steps', () => {
    for (let k = 1; k <= 7; k += 1) {
      for (let n = 1; n <= 40; n += 1) {
        const p = plan(
          Array.from({ length: n }, () => s('a', 100)),
          { stride: k, maxReplayMsBetweenCheckpoints: 1e12 }
        );
        const indices = p.checkpoints.map((c) => c.index);
        expect(indices).toEqual(Array.from({ length: Math.floor(n / k) }, (_, i) => (i + 1) * k - 1));
        for (let target = 0; target < n; target += 1) {
          const r = replayStartFor(target, indices);
          if (!r.ok) throw new Error('refused');
          expect(r.replaySteps).toBeLessThanOrEqual(k - 1);
        }
      }
    }
  });

  it('random timelines: stride bound per layer, window bound across layers, and a bounded number of ceiling checkpoints', () => {
    const rnd = mulberry32(266);
    const layers = ['a', 'b', 'c'];
    for (let trial = 0; trial < 500; trial += 1) {
      const k = 1 + Math.floor(rnd() * 6);
      const ceiling = 200 + Math.floor(rnd() * 3000);
      const n = 1 + Math.floor(rnd() * 80);
      // Skewed costs: sometimes one heavy layer and many tiny steps elsewhere (the storm shape).
      const skew = rnd() < 0.4;
      const steps: Step[] = Array.from({ length: n }, () => {
        const layerId = rnd() < 0.1 ? null : layers[Math.floor(rnd() * layers.length)];
        // Occasionally a removal: a delete (null layer) or a merge into this layer (no reads, as replay builds it).
        const removed = rnd() < 0.06 ? layers.filter((x) => x !== layerId && rnd() < 0.5) : [];
        const ms =
          rnd() < 0.1
            ? null
            : skew
              ? layerId === 'a'
                ? Math.floor(rnd() * ceiling)
                : Math.floor(rnd() * 5)
              : rnd() < 0.5
                ? Math.floor(rnd() * 50)
                : 50 + Math.floor(rnd() * 900);
        return s(layerId, ms, {
          disabled: rnd() < 0.1,
          ...(removed.length ? { removes: removed } : {}),
        });
      });
      const p = plan(steps, { stride: k, maxReplayMsBetweenCheckpoints: ceiling });
      const enabledRaster = (i: number) => !steps[i].disabled && steps[i].layerId !== null;
      const heavy = (i: number) => steps[i].ms === null || (steps[i].ms as number) >= 50;
      expect(p.checkpoints.every((c) => enabledRaster(c.index))).toBe(true);
      // A layer is checkpointed at most once per index, and one ceiling checkpoint per index always suffices: the window
      // was below the ceiling before the step and the heaviest layer holds at least the step's increment.
      expect(new Set(pairs(p)).size).toBe(p.checkpoints.length);
      for (const d of p.decisions) {
        expect(d.checkpoints.filter((c) => c.reason === 'replay-ceiling').length).toBeLessThanOrEqual(1);
      }
      // Independent oracle: the steps a layer's replay to `upTo` runs, from its last checkpoint or its last removal
      // (a reused id is a new layer).
      const lastBefore = (indices: number[], upTo: number) => Math.max(-1, ...indices.filter((i) => i <= upTo));
      const contrib = (layer: string, upTo: number): { ms: number; heavy: number } => {
        const from = Math.max(
          lastBefore(
            p.checkpoints.filter((c) => c.layerId === layer).map((c) => c.index),
            upTo
          ),
          lastBefore(
            steps.flatMap((st, i) => (!st.disabled && (st.removes ?? []).includes(layer) ? [i] : [])),
            upTo
          )
        );
        const out = { ms: 0, heavy: 0 };
        for (let i = from + 1; i <= upTo; i += 1) {
          if (steps[i].disabled || steps[i].layerId !== layer) continue;
          out.ms += steps[i].ms ?? 0;
          if (heavy(i)) out.heavy += 1;
        }
        return out;
      };
      for (let t = 0; t < n; t += 1) {
        if (!enabledRaster(t)) continue;
        let window = 0;
        for (const layer of layers) {
          const c = contrib(layer, t);
          window += c.ms;
          expect(c.heavy).toBeLessThanOrEqual(k - 1);
        }
        expect(window).toBeLessThan(ceiling);
        expect(p.decisions[t].windowMs).toBe(window);
      }
      // Each ceiling checkpoint removes at least ceiling / layers from the window, which grows only by raster
      // estimates (a merge moves time, a removal drops it), so ceiling checkpoints <= raster ms * layers / ceiling.
      const total = steps.reduce((sum, step) => sum + (step.disabled || step.layerId === null ? 0 : (step.ms ?? 0)), 0);
      const ceilingCount = p.checkpoints.filter((c) => c.reason === 'replay-ceiling').length;
      expect(ceilingCount).toBeLessThanOrEqual(Math.floor((total * layers.length) / ceiling));
    }
  });
});

describe('resolveReplayStarts', () => {
  const r = (steps: CheckpointStep[], target: number, cached: Record<string, number[]>) => {
    const out = resolveReplayStarts(steps, target, cached);
    if (!out.ok) throw new Error(out.message);
    return out;
  };
  const L = (layerId: string | null, reads?: string[], disabled?: boolean): CheckpointStep => ({
    layerId,
    ...(reads ? { reads } : {}),
    ...(disabled ? { disabled } : {}),
  });

  it('without barriers each layer starts at its newest checkpoint at or before the target', () => {
    const out = r([L('a'), L('b'), L('a'), L('b'), L('a')], 4, { a: [0, 2, 4], b: [1, 9] });
    expect(out.starts).toEqual({ a: 4, b: 1 });
    expect(out.rasterSteps).toBe(1); // b at 3
    expect(out.passes).toBe(1);
    expect(Object.isFrozen(out.starts)).toBe(true);
  });

  it('a merge that reads B pulls B to a checkpoint at or before the merge', () => {
    // 0 a, 1 b, 2 a, 3 b, 4 a merges b, 5 b
    const out = r([L('a'), L('b'), L('a'), L('b'), L('a', ['b']), L('b')], 5, { a: [2], b: [3, 5] });
    expect(out.starts).toEqual({ a: 2, b: 3 });
    expect(out.rasterSteps).toBe(2); // a at 4, b at 5
  });

  it('a merge reading two layers, one of which only has a later checkpoint (stale B), replays B from the origin', () => {
    const steps = [L('a'), L('b'), L('c'), L('c', ['a', 'b']), L('b'), L('a')];
    const out = r(steps, 5, { a: [0, 5], b: [4], c: [] });
    expect(out.starts).toEqual({ a: 0, b: -1, c: -1 });
    // a restores its checkpoint at 0; the merge at 3 needed a <= 3 (5 -> 0) and b <= 3 (4 -> origin).
    expect(out.rasterSteps).toBe(5); // b 1, c 2, c 3, b 4, a 5
  });

  it('a merge that is itself restored from a checkpoint is not a barrier', () => {
    expect(r([L('a'), L('b'), L('a', ['b']), L('b')], 3, { a: [2], b: [3] }).starts).toEqual({ a: 2, b: 3 });
  });

  it('cascades to a fixpoint; a null-layer reader always runs; a disabled one never does', () => {
    const out = r([L('c'), L('b', ['c']), L('c'), L('a', ['b']), L('b')], 4, { b: [4], c: [2] });
    expect(out.starts).toEqual({ a: -1, b: -1, c: -1 });
    expect(out.passes).toBe(3);
    expect(r([L('a'), L(null, ['a']), L('a')], 2, { a: [2] }).starts).toEqual({ a: -1 });
    expect(r([L('a'), L(null, ['a'], true), L('a')], 2, { a: [2] }).starts).toEqual({ a: 2 });
    // A disabled raster step is not replayed, so it is not counted.
    expect(r([L('a'), L('a', undefined, true), L('a')], 2, { a: [0] }).rasterSteps).toBe(1);
  });

  it('a removed layer nothing running reads is skipped: none of its steps replay, nothing is restored, no start', () => {
    // 0 a, 1 a, 2 merge into m (stored source; removes a), 3 m. The merge reads nothing, so a is never needed.
    const merge = [L('a'), L('a'), { layerId: 'm', removes: ['a'] }, L('m')];
    const out = r(merge, 3, { a: [0], m: [] });
    expect(out.starts).toEqual({ m: -1 });
    expect(out.skipped).toEqual({ a: 2 });
    expect(out.rasterSteps).toBe(2); // m at 2 and 3
    expect(out.targetIndex).toBe(3);
    expect(Object.isFrozen(out.skipped)).toBe(true);
    // A plain removal (REMOVE_ACTION as a null step).
    const deleted = r([L('a'), L('b'), { layerId: null, removes: ['a'] }, L('b')], 3, {});
    expect(deleted.skipped).toEqual({ a: 2 });
    expect(deleted.starts).toEqual({ b: -1 });
    expect(deleted.rasterSteps).toBe(2);
    // A target before the removal, a reused id, a later read, or a disabled removal: the layer is needed.
    expect(r(merge, 1, {}).skipped).toEqual({});
    expect(r([L('a'), { layerId: null, removes: ['a'] }, L('a')], 2, {}).skipped).toEqual({});
    expect(r([L('a'), { layerId: null, removes: ['a'] }, L(null, ['a'])], 2, {}).skipped).toEqual({});
    expect(r([L('a'), { layerId: null, removes: ['a'], disabled: true }, L('b')], 2, {}).skipped).toEqual({});
    // Any use after the removal, even a read by a step that does not run, keeps the layer needed (conservative).
    const readAfter = r([L('a'), { layerId: null, removes: ['a'] }, L('b', ['a']), L('b')], 3, { b: [2, 3], a: [] });
    expect(readAfter.skipped).toEqual({});
    expect(readAfter.starts).toEqual({ a: -1, b: 3 });
    // A Sample All Layers step before the removal that runs pulls the removed layer back to a real start ...
    const sampled = [L('a'), L('a'), L('s', ['a']), { layerId: null, removes: ['a'] }, L('s')];
    expect(r(sampled, 4, { a: [0], s: [] })).toMatchObject({ starts: { a: 0, s: -1 }, skipped: {} });
    // ... and one restored from a checkpoint of its own layer does not run, so the layer stays skipped.
    expect(r(sampled, 4, { a: [0], s: [2] })).toMatchObject({ starts: { s: 2 }, skipped: { a: 3 } });
    // A null-layer reader before the removal always runs.
    expect(r([L('a'), L(null, ['a']), { layerId: null, removes: ['a'] }], 2, {}).skipped).toEqual({});
  });

  it('checkpointsToPut: a replay stores only what it holds exact', () => {
    const put = (checkpoints: unknown, replay: unknown) => {
      const out = checkpointsToPut(checkpoints, replay);
      if (!out.ok) throw new Error(out.message);
      return out;
    };
    // The review probe: a 1500, a 1500, b 10, remove a. The plan lists (1, a); a replay to 3 skips a entirely, so at
    // index 1 it holds a's creation raster, which must never be stored as "a after entry 1".
    const steps = [s('a', 1500), s('a', 1500), s('b', 10), s(null, 0, { removes: ['a'] })];
    const p = plan(steps, { stride: 10 });
    expect(pairs(p)).toEqual(['1:a']);
    const replay = r(steps, 3, {});
    expect(replay.skipped).toEqual({ a: 3 });
    expect(put(p.checkpoints, replay)).toEqual({ ok: true, puts: [], withheld: 1 });
    // Boundaries: exact strictly above the start (the start itself is the restored, already cached checkpoint); the
    // origin start (-1) makes index 0 exact; nothing above the target; a layer with no start is not exact.
    const starts = { ok: true, targetIndex: 6, starts: { a: -1, b: 2 }, skipped: { c: 1 } };
    const planned = [
      { index: 0, layerId: 'a' },
      { index: 6, layerId: 'a' },
      { index: 7, layerId: 'a' },
      { index: 1, layerId: 'b' },
      { index: 2, layerId: 'b' },
      { index: 3, layerId: 'b' },
      { index: 0, layerId: 'c' },
      { index: 3, layerId: 'z' },
    ];
    const out = put(planned, starts);
    expect(out.puts).toEqual([
      { index: 0, layerId: 'a' },
      { index: 6, layerId: 'a' },
      { index: 3, layerId: 'b' },
    ]);
    expect(out.withheld).toBe(5);
    expect(Object.isFrozen(out.puts) && Object.isFrozen(out.puts[0])).toBe(true);
    // Hostile input.
    expect(checkpointsToPut('x', starts)).toMatchObject({ ok: false, code: 'invalid-steps' });
    expect(checkpointsToPut([revokedObject()], starts)).toMatchObject({ code: 'invalid-steps' });
    expect(checkpointsToPut([{ index: -1, layerId: 'a' }], starts)).toMatchObject({ code: 'invalid-steps' });
    expect(checkpointsToPut([], revokedObject())).toMatchObject({ code: 'invalid-target' });
    expect(checkpointsToPut([], { ...starts, starts: { a: -2 } })).toMatchObject({ code: 'invalid-target' });
    expect(checkpointsToPut([], { ...starts, starts: [] })).toMatchObject({ code: 'invalid-target' });
    expect(checkpointsToPut([], { ...starts, targetIndex: -1 })).toMatchObject({ code: 'invalid-target' });
  });

  it('checkpointsToPut over random timelines: every stored checkpoint is exact in a simulated replay', () => {
    // Independent oracle: simulate the replay symbolically. A layer's raster is the list of its step indices applied
    // since it was (re)created. Full replay applies every step; a replay with starts restores a layer at its start to
    // the full content there and applies its later steps; a skipped layer, or one below its start, holds nothing.
    const rnd = mulberry32(77);
    const layers = ['a', 'b', 'c'];
    let stored = 0;
    for (let trial = 0; trial < 300; trial += 1) {
      const n = 2 + Math.floor(rnd() * 20);
      const steps: Step[] = Array.from({ length: n }, () => {
        const layerId = rnd() < 0.2 ? null : layers[Math.floor(rnd() * 3)];
        const removed = rnd() < 0.15 ? layers.filter((x) => x !== layerId && rnd() < 0.5) : [];
        const reads = rnd() < 0.15 ? layers.filter((x) => x !== layerId) : [];
        return s(layerId, Math.floor(rnd() * 1500), {
          ...(removed.length ? { removes: removed } : {}),
          ...(reads.length ? { reads } : {}),
        });
      });
      const p = plan(steps, { stride: 2 });
      const target = Math.floor(rnd() * n);
      const cached: Record<string, number[]> = {};
      for (const c of p.checkpoints) if (c.index <= target && rnd() < 0.5) (cached[c.layerId] ??= []).push(c.index);
      const replay = r(steps, target, cached);
      const applied = (layer: string, from: number, to: number, base: number[]) => {
        let content = [...base];
        for (let j = from; j <= to; j += 1) {
          if (steps[j].layerId === layer) content.push(j);
          if ((steps[j].removes ?? []).includes(layer)) content = [];
        }
        return content.join(',');
      };
      const full = (layer: string, i: number) => applied(layer, 0, i, []);
      const replayed = (layer: string, i: number) => {
        if (layer in replay.skipped || !(layer in replay.starts)) return '';
        const start = replay.starts[layer];
        if (start < 0) return full(layer, i);
        if (i < start) return '';
        return applied(layer, start + 1, i, full(layer, start) ? full(layer, start).split(',').map(Number) : []);
      };
      const out = checkpointsToPut(p.checkpoints, replay);
      if (!out.ok) throw new Error(out.message);
      const putKeys = new Set(out.puts.map((c) => `${c.index}:${c.layerId}`));
      for (const c of p.checkpoints) {
        const exact = c.index <= target && full(c.layerId, c.index) === replayed(c.layerId, c.index);
        const alreadyCached = replay.starts[c.layerId] === c.index;
        if (putKeys.has(`${c.index}:${c.layerId}`)) {
          expect(exact).toBe(true); // never a wrong value
          stored += 1;
        } else if (exact && !alreadyCached && full(c.layerId, c.index) !== '') {
          throw new Error(`exact checkpoint ${c.index}:${c.layerId} withheld`);
        }
      }
      expect(out.puts.length + out.withheld).toBe(p.checkpoints.length);
    }
    expect(stored).toBeGreaterThan(50);
  });

  it('gives the greatest feasible starts (brute force over every assignment)', () => {
    const rnd = mulberry32(31);
    const layers = ['a', 'b', 'c'];
    for (let trial = 0; trial < 300; trial += 1) {
      const n = 2 + Math.floor(rnd() * 7);
      const steps: CheckpointStep[] = Array.from({ length: n }, () => {
        const layerId = rnd() < 0.15 ? null : layers[Math.floor(rnd() * 3)];
        const reads = rnd() < 0.35 ? layers.filter(() => rnd() < 0.5) : undefined;
        const removes = rnd() < 0.25 ? layers.filter((x) => x !== layerId && rnd() < 0.5) : undefined;
        return { layerId, ...(reads ? { reads } : {}), ...(removes ? { removes } : {}), disabled: rnd() < 0.1 };
      });
      const target = Math.floor(rnd() * n);
      const cached: Record<string, number[]> = {};
      for (const layer of layers) cached[layer] = Array.from({ length: n }, (_, i) => i).filter(() => rnd() < 0.35);
      // A layer removed at r and unused after it may also be "skipped", encoded as r + 0.5: any running reader at
      // i <= r then fails the same `start > i` test a real start would.
      const goneAt = (layer: string): number | null => {
        let removed: number | null = null;
        for (let i = 0; i <= target; i += 1) {
          const st = steps[i];
          if (st.disabled) continue;
          if (removed !== null && (st.layerId === layer || (st.reads ?? []).includes(layer))) removed = null;
          if ((st.removes ?? []).includes(layer)) removed = i;
        }
        return removed;
      };
      // A layer that no longer exists has no checkpoint at or after its removal (the planner never names one).
      for (const layer of layers) {
        const gone = goneAt(layer);
        if (gone !== null) cached[layer] = cached[layer].filter((i) => i < gone);
      }
      const out = r(steps, target, cached);
      const options = layers.map((layer) => {
        const gone = goneAt(layer);
        return [-1, ...cached[layer].filter((i) => i <= target), ...(gone === null ? [] : [gone + 0.5])];
      });
      const feasible: number[][] = [];
      for (const sa of options[0])
        for (const sb of options[1])
          for (const sc of options[2]) {
            const st: Record<string, number> = { a: sa, b: sb, c: sc };
            let ok = true;
            for (let i = 0; i <= target && ok; i += 1) {
              const step = steps[i];
              if (step.disabled || !step.reads) continue;
              if (step.layerId !== null && i <= st[step.layerId]) continue;
              for (const x of step.reads) if (x !== step.layerId && st[x] > i) ok = false;
            }
            if (ok) feasible.push([sa, sb, sc]);
          }
      const greatest = feasible.find((f) => feasible.every((g) => g.every((v, i) => v <= f[i])));
      expect(greatest).toBeDefined();
      const mentioned = new Set<string>();
      for (let i = 0; i <= target; i += 1) {
        if (steps[i].layerId) mentioned.add(steps[i].layerId as string);
        for (const x of steps[i].reads ?? []) mentioned.add(x);
        for (const x of steps[i].removes ?? []) mentioned.add(x);
      }
      for (const [i, layer] of layers.entries()) {
        if (!mentioned.has(layer)) continue;
        const got = layer in out.skipped ? out.skipped[layer] + 0.5 : out.starts[layer];
        expect(layer in out.skipped && layer in out.starts).toBe(false);
        expect(got).toBe((greatest as number[])[i]);
      }
    }
  });

  it('refuses hostile input', () => {
    expect(resolveReplayStarts([L('a')], 1, {})).toMatchObject({ ok: false, code: 'invalid-target' });
    expect(resolveReplayStarts([L('a')], -1, {})).toMatchObject({ code: 'invalid-target' });
    expect(resolveReplayStarts(revoked(), 0, {})).toMatchObject({ code: 'invalid-steps' });
    expect(resolveReplayStarts([L('a')], 0, revokedObject())).toMatchObject({ code: 'invalid-steps' });
    expect(resolveReplayStarts([L('a')], 0, { a: revoked() })).toMatchObject({ code: 'invalid-steps' });
    expect(resolveReplayStarts([L('a')], 0, [])).toMatchObject({ code: 'invalid-steps' });
    expect(resolveReplayStarts([L('a')], 0, { a: 'x' })).toMatchObject({ code: 'invalid-steps' });
    expect(resolveReplayStarts([L('a', [''])], 0, {})).toMatchObject({ code: 'invalid-steps' });
  });
});
