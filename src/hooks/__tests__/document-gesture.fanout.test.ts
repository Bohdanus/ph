// Fan-out contract of the document-gesture notifier: every live subscriber is notified once per notification, in
// subscription order, even when an earlier one throws; the first failure is rethrown by identity after the fan-out;
// the subscriber set is read live (a subscriber removed before its turn is spared, one added during the fan-out is
// notified in the same fan-out); a failing subscriber stays subscribed; no release waiter is left behind it.
//
// The seeded part compares the real module with a small independent model of the same contract over random
// sequences of subscribe, unsubscribe, claim, release, hand-over, cancel, reset, waiter and flush operations, with
// subscribers that throw (any value), remove themselves or others, add others, add waiters and re-enter.
//
// Sequences: PH_GESTURE_SWEEP_SEEDS (default 1200).
import { describe, expect, it } from 'vitest';

import * as real from '../document-gesture';

type Mod = typeof real;
type Kind = 'brush-stroke' | 'layer-transform' | 'patch-tool';

/** Runs `body` with a controllable microtask queue, then closes the claim and drains whatever is left. */
async function withQueue<T>(body: (queue: Array<() => void>) => T | Promise<T>): Promise<T> {
  const original = globalThis.queueMicrotask;
  const queue: Array<() => void> = [];
  globalThis.queueMicrotask = ((callback: () => void) => {
    queue.push(callback);
  }) as typeof queueMicrotask;
  try {
    return await body(queue);
  } finally {
    real.resetDocumentGestures();
    for (let guard = 0; queue.length > 0 && guard < 60; guard++) {
      try {
        queue.shift()!();
      } catch {
        // nothing subscribed is left that throws
      }
    }
    globalThis.queueMicrotask = original;
  }
}

const runOne = (queue: Array<() => void>): { thrown: boolean; error: unknown } => {
  try {
    queue.shift()!();
  } catch (error) {
    return { thrown: true, error };
  }
  return { thrown: false, error: undefined };
};

describe('document-gesture fan-out', () => {
  it('notifies every subscriber once, in subscription order, and rethrows the FIRST failure by identity', async () => {
    await withQueue((queue) => {
      for (const first of [new Error('first'), undefined, null, 0, '', { reason: 'first' }]) {
        const order: string[] = [];
        const unsubscribe = [
          real.subscribeDocumentGesture(() => order.push('a')),
          real.subscribeDocumentGesture(() => {
            order.push('b');
            throw first;
          }),
          real.subscribeDocumentGesture(() => order.push('c')),
          real.subscribeDocumentGesture(() => {
            order.push('d');
            throw new Error('second');
          }),
          real.subscribeDocumentGesture(() => order.push('e')),
        ];
        try {
          expect(real.claimDocumentGesture('brush-stroke', 1)).toBe(true);
          expect(queue).toHaveLength(1);
          const outcome = runOne(queue);
          expect(outcome.thrown).toBe(true);
          expect(outcome.error).toBe(first);
          expect(order).toEqual(['a', 'b', 'c', 'd', 'e']);
          expect(queue).toHaveLength(0);
        } finally {
          for (const un of unsubscribe) un();
          real.resetDocumentGestures();
          runOneSafely(queue);
        }
      }
    });
  });

  it('reads the subscriber set live: a subscriber removed before its turn is spared, one added meanwhile is notified', async () => {
    await withQueue((queue) => {
      const seen: string[] = [];
      const late = () => seen.push('late');
      const removed = () => seen.push('removed');
      let unsubscribeRemoved = () => {};
      let unsubscribeLate = () => {};
      const unsubscribe = [
        real.subscribeDocumentGesture(() => {
          seen.push('first');
          unsubscribeRemoved();
          unsubscribeLate = real.subscribeDocumentGesture(late);
        }),
      ];
      unsubscribeRemoved = real.subscribeDocumentGesture(removed);
      unsubscribe.push(
        real.subscribeDocumentGesture(() => {
          seen.push('last');
          throw new Error('after the changes');
        })
      );
      try {
        real.claimDocumentGesture('brush-stroke', 1);
        expect(runOne(queue).thrown).toBe(true);
        // `removed` never ran; `late` was added behind `last` and ran in the same fan-out.
        expect(seen).toEqual(['first', 'last', 'late']);
      } finally {
        for (const un of unsubscribe) un();
        unsubscribeRemoved();
        unsubscribeLate();
        real.resetDocumentGestures();
        runOneSafely(queue);
      }
    });
  });

  it('keeps a failing subscriber subscribed: it is notified again, and fails again, at the next notification', async () => {
    await withQueue((queue) => {
      const failures = [new Error('one'), new Error('two')];
      let calls = 0;
      const healthy = () => {};
      const calledAfter: number[] = [];
      const unsubscribe = [
        real.subscribeDocumentGesture(() => {
          throw failures[calls++];
        }),
        real.subscribeDocumentGesture(() => {
          healthy();
          calledAfter.push(calls);
        }),
      ];
      try {
        real.claimDocumentGesture('brush-stroke', 1);
        expect(runOne(queue).error).toBe(failures[0]);
        real.releaseDocumentGesture('brush-stroke', 1);
        expect(queue).toHaveLength(1);
        expect(runOne(queue).error).toBe(failures[1]);
        expect(calledAfter).toEqual([1, 2]);
      } finally {
        for (const un of unsubscribe) un();
        real.resetDocumentGestures();
        runOneSafely(queue);
      }
    });
  });

  it('settles a release waiter that sits behind a failing subscriber in the same notification, not a later one', async () => {
    await withQueue(async (queue) => {
      real.claimDocumentGesture('layer-transform', 4);
      runOneSafely(queue);
      const unsubscribe = real.subscribeDocumentGesture(() => {
        throw undefined;
      });
      let settled = false;
      const waiting = real.documentGestureEnd().then(() => {
        settled = true;
      });
      try {
        real.releaseDocumentGesture('layer-transform', 4);
        const outcome = runOne(queue);
        expect(outcome).toEqual({ thrown: true, error: undefined });
        await Promise.resolve();
        expect(settled).toBe(true);
        await waiting;
        // nothing else was queued: no extra notification to wait for
        expect(queue).toHaveLength(0);
      } finally {
        unsubscribe();
      }
    });
  });

  it('a subscriber that re-enters queues exactly one follow-up notification and later subscribers still run', async () => {
    await withQueue((queue) => {
      real.claimDocumentGesture('patch-tool', 2);
      runOneSafely(queue);
      const open: boolean[] = [];
      const unsubscribe = [
        real.subscribeDocumentGesture(() => {
          real.releaseDocumentGesture('patch-tool', 2);
          real.claimDocumentGesture('patch-tool', 3);
          real.releaseDocumentGesture('patch-tool', 3);
          throw new Error('re-entered');
        }),
        real.subscribeDocumentGesture(() => open.push(real.isDocumentGestureOpen())),
      ];
      try {
        real.releaseDocumentGesture('patch-tool', 2);
        real.claimDocumentGesture('patch-tool', 2);
        expect(queue).toHaveLength(1);
        expect(runOne(queue).thrown).toBe(true);
        expect(open).toEqual([false]);
        // three changes inside the fan-out coalesce into one more notification
        expect(queue).toHaveLength(1);
        expect(runOne(queue).thrown).toBe(true);
        expect(open).toEqual([false, false]);
      } finally {
        for (const un of unsubscribe) un();
        real.resetDocumentGestures();
        runOneSafely(queue);
      }
    });
  });
});

function runOneSafely(queue: Array<() => void>) {
  for (let guard = 0; queue.length > 0 && guard < 60; guard++) {
    try {
      queue.shift()!();
    } catch {
      // a subscriber of the case under test may still throw
    }
  }
}

// ---- seeded comparison with an independent model of the contract ----

const rng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

type Behaviour = {
  throwMask: number;
  throwKind: 'error' | 'undefined' | 'string' | 'thenable' | 'object';
  throwFirst: boolean;
  unsubscribeSelf: boolean;
  unsubscribeOther: number | null;
  subscribeLater: number | null;
  addWaiter: boolean;
  reenter: 'none' | 'claim' | 'release';
};
type Op =
  | { t: 'sub'; id: number }
  | { t: 'unsub'; id: number }
  | { t: 'claim'; kind: Kind; pid: number | null }
  | { t: 'release'; kind: Kind; pid: number | null }
  | { t: 'releaseOpen' }
  | { t: 'transfer'; kind: Kind; pid: number | null }
  | { t: 'releaseTicket'; stale: boolean }
  | { t: 'cancel' }
  | { t: 'reset' }
  | { t: 'waiter' }
  | { t: 'flush'; mode: 'one' | 'all' };
type Plan = { behaviours: Behaviour[]; ops: Op[] };

const POOL = 6;
const KINDS: Kind[] = ['brush-stroke', 'layer-transform', 'patch-tool'];

function genPlan(seed: number, withThrows: boolean): Plan {
  const next = rng(seed * 2246822519 + 7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const behaviours: Behaviour[] = Array.from({ length: POOL }, (_, id) => ({
    throwMask: withThrows && next() < 0.45 ? 1 + Math.floor(next() * 31) : 0,
    throwKind: pick(['error', 'error', 'undefined', 'string', 'thenable', 'object'] as const),
    throwFirst: next() < 0.5,
    unsubscribeSelf: next() < 0.15,
    unsubscribeOther: next() < 0.15 ? Math.floor(next() * POOL) : null,
    // only toward a higher id, so a subscriber cannot keep re-adding one that already ran
    subscribeLater: next() < 0.15 && id < POOL - 1 ? id + 1 + Math.floor(next() * (POOL - 1 - id)) : null,
    addWaiter: next() < 0.08,
    reenter: pick(['none', 'none', 'none', 'none', 'claim', 'release'] as const),
  }));
  const ops: Op[] = [];
  const length = 6 + Math.floor(next() * 28);
  for (let i = 0; i < length; i++) {
    const r = next();
    const kind = pick(KINDS);
    const pid = next() < 0.2 ? null : Math.floor(next() * 3);
    if (r < 0.2) ops.push({ t: 'sub', id: Math.floor(next() * POOL) });
    else if (r < 0.27) ops.push({ t: 'unsub', id: Math.floor(next() * POOL) });
    else if (r < 0.4) ops.push({ t: 'claim', kind, pid });
    else if (r < 0.48) ops.push({ t: 'release', kind, pid });
    else if (r < 0.54) ops.push({ t: 'releaseOpen' });
    else if (r < 0.6) ops.push({ t: 'transfer', kind, pid });
    else if (r < 0.65) ops.push({ t: 'releaseTicket', stale: next() < 0.3 });
    else if (r < 0.68) ops.push({ t: 'cancel' });
    else if (r < 0.7) ops.push({ t: 'reset' });
    else if (r < 0.8) ops.push({ t: 'waiter' });
    else ops.push({ t: 'flush', mode: next() < 0.6 ? 'one' : 'all' });
  }
  ops.push({ t: 'flush', mode: 'all' }, { t: 'flush', mode: 'all' });
  return { behaviours, ops };
}

/** The contract written a second time, with its own ordered live subscriber list. */
function makeModel(): Mod {
  type Held = { ticket: symbol; hold: { abort: () => void } };
  let open: { kind: Kind; pointerId: number | null; operation?: Held } | null = null;
  const entries: Array<{ fn: () => void; live: boolean }> = [];
  let queued = false;
  const fanOut = () => {
    queued = false;
    let first: { e: unknown } | null = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (!entry.live) continue;
      try {
        entry.fn();
      } catch (error) {
        first ??= { e: error };
      }
    }
    if (first !== null) throw first.e;
  };
  const notify = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(fanOut);
  };
  const subscribe = (fn: () => void) => {
    if (!entries.some((e) => e.fn === fn && e.live)) entries.push({ fn, live: true });
    return () => {
      const entry = entries.find((e) => e.fn === fn && e.live);
      if (entry) entry.live = false;
    };
  };
  const model = {
    subscribeDocumentGesture: subscribe,
    documentGestureEnd: () => {
      if (open === null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const un = subscribe(() => {
          if (open !== null) return;
          un();
          resolve();
        });
      });
    },
    claimDocumentGesture: (kind: Kind, pointerId: number | null) => {
      if (open !== null) return false;
      open = { kind, pointerId };
      notify();
      return true;
    },
    releaseDocumentGesture: (kind: Kind, pointerId: number | null) => {
      if (open === null || open.operation) return;
      if (open.kind !== kind || open.pointerId !== pointerId) return;
      open = null;
      notify();
    },
    transferDocumentGestureToOperation: (kind: Kind, pointerId: number | null, hold: { abort: () => void }) => {
      if (open === null || open.operation) return null;
      if (open.kind !== kind || open.pointerId !== pointerId) return null;
      const ticket = Symbol('ticket');
      open = { kind, pointerId, operation: { ticket, hold } };
      notify();
      return ticket;
    },
    releaseDocumentOperation: (ticket: symbol) => {
      if (open?.operation?.ticket !== ticket) return;
      open = null;
      notify();
    },
    cancelDocumentOperation: () => {
      const held = open?.operation;
      if (!held) return false;
      try {
        held.hold.abort();
      } finally {
        model.releaseDocumentOperation(held.ticket);
      }
      return true;
    },
    isDocumentGestureOpen: () => open !== null,
    readDocumentGesture: () => (open === null ? null : { kind: open.kind, pointerId: open.pointerId }),
    resetDocumentGestures: () => {
      if (open === null) return;
      const held = open.operation;
      open = null;
      notify();
      try {
        held?.hold.abort();
      } catch {
        // teardown
      }
    },
  };
  return model as unknown as Mod;
}

type FanOut = { calls: string[]; thrown: string | null };
type Step = { op: string; open: string; queue: number; fanouts: FanOut[]; settled: string[]; ret: string };

async function execute(plan: Plan, m: Mod): Promise<{ steps: Step[]; stranded: number }> {
  const original = globalThis.queueMicrotask;
  const queue: Array<() => void> = [];
  globalThis.queueMicrotask = ((callback: () => void) => {
    queue.push(callback);
  }) as typeof queueMicrotask;
  const steps: Step[] = [];
  const unsubscribers = new Map<number, () => unknown>();
  try {
    const registry: Array<[unknown, string]> = [];
    const labelOf = (x: unknown): string => {
      for (const [value, label] of registry) if (Object.is(value, x)) return label;
      return x === undefined ? 'undefined' : 'other';
    };
    let calls: string[] = [];
    const callCount = Array.from({ length: POOL }, () => 0);
    const waiters: Array<{ settled: boolean }> = [];
    let settledEvents: string[] = [];
    const addWaiter = () => {
      const index = waiters.length;
      waiters.push({ settled: false });
      calls.push(`add-waiter#${index}`);
      void m.documentGestureEnd().then(() => {
        waiters[index]!.settled = true;
        settledEvents.push(`W${index}`);
      });
    };
    const subscribeListener = (id: number) => {
      unsubscribers.set(id, m.subscribeDocumentGesture(listeners[id]!));
    };
    const unsubscribeListener = (id: number) => {
      unsubscribers.get(id)?.();
      unsubscribers.delete(id);
    };
    const listeners: Array<() => void> = Array.from({ length: POOL }, (_, id) => () => {
      const b = plan.behaviours[id]!;
      const n = callCount[id]!++;
      calls.push(`L${id}`);
      const mustThrow = n < 5 && ((b.throwMask >> n) & 1) === 1;
      const thrower = () => {
        if (!mustThrow) return;
        const label = `T${id}.${n}`;
        const value =
          b.throwKind === 'error'
            ? new Error(label)
            : b.throwKind === 'undefined'
              ? undefined
              : b.throwKind === 'string'
                ? label
                : b.throwKind === 'thenable'
                  ? { then: () => undefined }
                  : { label };
        if (value !== undefined) registry.push([value, label]);
        throw value;
      };
      if (b.throwFirst) thrower();
      if (b.unsubscribeSelf) unsubscribeListener(id);
      if (b.unsubscribeOther !== null) unsubscribeListener(b.unsubscribeOther);
      if (b.subscribeLater !== null) subscribeListener(b.subscribeLater);
      if (b.addWaiter) addWaiter();
      if (b.reenter === 'claim') m.claimDocumentGesture('patch-tool', 7);
      else if (b.reenter === 'release') {
        const current = m.readDocumentGesture();
        if (current) m.releaseDocumentGesture(current.kind as Kind, current.pointerId);
      }
      if (!b.throwFirst) thrower();
    });

    let lastTicket: symbol | null = null;
    const runFanOut = (): FanOut => {
      const callback = queue.shift()!;
      calls = [];
      let thrown: string | null = null;
      try {
        callback();
      } catch (error) {
        thrown = `thrown:${labelOf(error)}`;
      }
      return { calls, thrown };
    };

    for (const [index, op] of plan.ops.entries()) {
      calls = [];
      settledEvents = [];
      let ret = '';
      const fanouts: FanOut[] = [];
      switch (op.t) {
        case 'sub':
          subscribeListener(op.id);
          break;
        case 'unsub':
          unsubscribeListener(op.id);
          break;
        case 'claim':
          ret = String(m.claimDocumentGesture(op.kind, op.pid));
          break;
        case 'release':
          m.releaseDocumentGesture(op.kind, op.pid);
          break;
        case 'releaseOpen': {
          const current = m.readDocumentGesture();
          if (current) m.releaseDocumentGesture(current.kind as Kind, current.pointerId);
          break;
        }
        case 'transfer': {
          const ticket = m.transferDocumentGestureToOperation(op.kind, op.pid, { abort: () => {} });
          if (ticket) lastTicket = ticket;
          ret = ticket ? 'ticket' : 'null';
          break;
        }
        case 'releaseTicket':
          if (op.stale) m.releaseDocumentOperation(Symbol('stale'));
          else if (lastTicket) m.releaseDocumentOperation(lastTicket);
          break;
        case 'cancel':
          ret = String(m.cancelDocumentOperation());
          break;
        case 'reset':
          m.resetDocumentGestures();
          break;
        case 'waiter':
          addWaiter();
          break;
        case 'flush':
          if (op.mode === 'one') {
            if (queue.length > 0) fanouts.push(runFanOut());
          } else {
            for (let guard = 0; queue.length > 0 && guard < 60; guard++) fanouts.push(runFanOut());
          }
          break;
      }
      for (let i = 0; i < 4; i++) await Promise.resolve();
      steps.push({
        op: `${index}:${op.t}`,
        open: JSON.stringify(m.readDocumentGesture()),
        queue: queue.length,
        fanouts: op.t === 'flush' ? fanouts : calls.length ? [{ calls: [...calls], thrown: null }] : [],
        settled: settledEvents,
        ret,
      });
    }
    const stranded = m.isDocumentGestureOpen() || queue.length > 0 ? 0 : waiters.filter((w) => !w.settled).length;
    return { steps, stranded };
  } finally {
    for (const un of unsubscribers.values()) un();
    m.resetDocumentGestures();
    for (let guard = 0; queue.length > 0 && guard < 60; guard++) {
      try {
        queue.shift()!();
      } catch {
        // nothing subscribed is left that throws
      }
    }
    globalThis.queueMicrotask = original;
  }
}

const SEEDS = Number(process.env.PH_GESTURE_SWEEP_SEEDS ?? 1200);

describe('document-gesture fan-out against a model of the contract', () => {
  it(`matches the model step by step and strands no waiter, over ${SEEDS} sequences`, async () => {
    const mismatches: number[] = [];
    let stranded = 0;
    let failuresSeen = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      // every fourth sequence has no failing subscriber at all: the ordinary, valid run
      const plan = genPlan(seed, seed % 4 !== 0);
      const got = await execute(plan, real);
      const want = await execute(plan, makeModel());
      if (JSON.stringify(got.steps) !== JSON.stringify(want.steps)) mismatches.push(seed);
      stranded += got.stranded;
      failuresSeen += got.steps.filter((s) => s.fanouts.some((f) => f.thrown !== null)).length;
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
    expect(stranded).toBe(0);
    // the sequences really did exercise failing fan-outs
    expect(failuresSeen).toBeGreaterThan(SEEDS / 4);
  });
});
