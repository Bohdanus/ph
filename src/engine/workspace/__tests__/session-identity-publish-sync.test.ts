import { describe, expect, it } from 'vitest';

import {
  capturePresentationToken,
  publishIfCurrent,
  type PresentationToken,
  type SessionObservation,
} from '../session-identity.ts';

// PEWORK-337. publishIfCurrent checks the token once, before it calls `publish`, and can say nothing about work that
// resumes after an `await` inside the callback. The contract is therefore that `publish` is a synchronous commit, and
// it is enforced where it can be: in the type. The `@ts-expect-error` lines below are checked by the real compiler
// (`tsc -b`, which includes this file): if the contract were loosened an unused directive becomes a compile error.
// Nothing here claims a run-time Promise check; the last group shows what the run time does and does not do.

const observation = (over: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionId: 'A',
  revision: 3,
  branchRevision: 1,
  closed: false,
  active: true,
  activationEpoch: 0,
  ...over,
});

const tokenFor = (o: SessionObservation): PresentationToken => capturePresentationToken(o);

describe('synchronous callbacks are accepted, value and void alike', () => {
  it('returns the callback value as typed, and runs the callback exactly once', () => {
    const o = observation();
    let runs = 0;
    const result = publishIfCurrent(tokenFor(o), o, () => {
      runs += 1;
      return { id: 'doc', n: 7 };
    });
    expect(result).toEqual({ ok: true, value: { id: 'doc', n: 7 } });
    if (result.ok) {
      const n: number = result.value.n; // the value type is the callback's own, not widened
      expect(n).toBe(7);
    }
    expect(runs).toBe(1);
  });

  it('a void callback, a primitive, null and undefined results all publish', () => {
    const o = observation();
    const t = tokenFor(o);
    let side = 0;
    expect(
      publishIfCurrent(t, o, () => {
        side += 1;
      })
    ).toEqual({ ok: true, value: undefined });
    expect(publishIfCurrent(t, o, () => 'text')).toEqual({ ok: true, value: 'text' });
    expect(publishIfCurrent(t, o, () => null)).toEqual({ ok: true, value: null });
    expect(publishIfCurrent(t, o, () => undefined)).toEqual({ ok: true, value: undefined });
    expect(publishIfCurrent(t, o, () => 0)).toEqual({ ok: true, value: 0 });
    expect(side).toBe(1);
  });

  it('a union that is not thenable, and an untyped (any) result, still compile', () => {
    const o = observation();
    const t = tokenFor(o);
    const maybe = (): number | null => 5;
    expect(publishIfCurrent(t, o, maybe)).toEqual({ ok: true, value: 5 });
    const untyped = JSON.parse('{"a":1}') as unknown; // unknown is not any, but is not thenable-typed either
    expect(publishIfCurrent(t, o, () => untyped as { a: number })).toEqual({ ok: true, value: { a: 1 } });
    const anything: any = { a: 2 }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(publishIfCurrent(t, o, () => anything)).toEqual({ ok: true, value: { a: 2 } });
  });
});

describe('results that merely have a `then` key are not thenables and still compile', () => {
  // The compile-time contract refuses a callable `then`, not the word. Each of these was refused by a key-presence test
  // (PEWORK-337 review): a dictionary, a `then` that is data, and an absent `then`. They are type-checked by `tsc -b`
  // (no @ts-expect-error: a regression is a compile error) and run here for their values.
  it('a dictionary, a non-callable then and an absent then pass through unchanged', () => {
    const o = observation();
    const t = tokenFor(o);
    expect(publishIfCurrent(t, o, (): Record<string, number> => ({ a: 1 }))).toEqual({ ok: true, value: { a: 1 } });
    expect(publishIfCurrent(t, o, (): { [k: string]: unknown } => ({ b: 2 }))).toEqual({ ok: true, value: { b: 2 } });
    expect(publishIfCurrent(t, o, (): Readonly<Record<string, string>> => ({ c: 'x' }))).toEqual({
      ok: true,
      value: { c: 'x' },
    });
    expect(publishIfCurrent(t, o, (): Record<string, number> | null => null)).toEqual({ ok: true, value: null });
    expect(publishIfCurrent(t, o, (): { id: string; then: number } => ({ id: 'a', then: 3 }))).toEqual({
      ok: true,
      value: { id: 'a', then: 3 },
    });
    expect(publishIfCurrent(t, o, (): { then?: undefined; id: string } => ({ id: 'b' }))).toEqual({
      ok: true,
      value: { id: 'b' },
    });
  });

  it('an optional callable then may be a thenable, so it is still refused', () => {
    const o = observation();
    const t = tokenFor(o);
    const never = (): void => {
      // @ts-expect-error the member may be a function: it could be awaited
      publishIfCurrent(t, o, (): { then?: () => void } => ({}));
    };
    expect(typeof never).toBe('function');
  });
});

describe('asynchronous and thenable callbacks are rejected at compile time', () => {
  // Each expression is type-checked but never given a stale/current outcome that matters: the point is that the
  // compiler refuses the call. They are wrapped in a function that is not run, so no callback executes.
  it('an async arrow, an explicit Promise, a PromiseLike and a hand-written thenable are compile errors', () => {
    const o = observation();
    const t = tokenFor(o);
    const never = (): void => {
      // @ts-expect-error an async callback returns a Promise: the commit would resume after the identity check
      publishIfCurrent(t, o, async () => 1);
      // @ts-expect-error an explicit Promise result
      publishIfCurrent(t, o, () => Promise.resolve(1));
      // @ts-expect-error an async void callback
      publishIfCurrent(t, o, async () => {});
      // @ts-expect-error a PromiseLike result
      publishIfCurrent(t, o, (): PromiseLike<number> => Promise.resolve(1));
      // @ts-expect-error a custom thenable with its own signature
      publishIfCurrent(t, o, () => ({ then: (done: (v: number) => void) => done(1) }));
      // @ts-expect-error a union with void still has a Promise member: it is not hidden by the void
      publishIfCurrent(t, o, (): void | Promise<void> => {});
      // @ts-expect-error a union with a PromiseLike
      publishIfCurrent(t, o, (): number | PromiseLike<number> => 1);
      // @ts-expect-error a thenable that may also be null
      publishIfCurrent(t, o, (): { then(): void } | null => null);
    };
    expect(typeof never).toBe('function');
  });

  it('what the types cannot see is documented, not claimed: void/unknown/any-typed callbacks are accepted', () => {
    const o = observation();
    const t = tokenFor(o);
    const hidden: () => void = async () => {}; // the compiler sees only `void`
    const typedUnknown = (): unknown => 1;
    expect(publishIfCurrent(t, o, hidden).ok).toBe(true);
    expect(publishIfCurrent(t, o, typedUnknown)).toEqual({ ok: true, value: 1 });
  });

  it('a callback passed by name keeps the same contract', () => {
    const o = observation();
    const t = tokenFor(o);
    const commit = async (): Promise<number> => 1;
    const never = (): void => {
      // @ts-expect-error a named async function is no more acceptable than an inline one
      publishIfCurrent(t, o, commit);
    };
    expect(typeof never).toBe('function');
  });
});

describe('what the run time does, stated plainly', () => {
  it('a stale or closed target never invokes the callback', () => {
    const o = observation();
    const t = tokenFor(o);
    let invoked = 0;
    const cb = () => (invoked += 1);
    expect(publishIfCurrent(t, observation({ activationEpoch: 1 }), cb)).toEqual({
      ok: false,
      reason: 'activation-changed',
    });
    expect(publishIfCurrent(t, observation({ active: false }), cb)).toEqual({ ok: false, reason: 'not-active' });
    expect(publishIfCurrent(t, observation({ closed: true }), cb)).toEqual({ ok: false, reason: 'closed' });
    expect(publishIfCurrent(t, observation({ revision: 4 }), cb)).toEqual({ ok: false, reason: 'revision-changed' });
    expect(publishIfCurrent(t, null, cb)).toEqual({ ok: false, reason: 'missing-target' });
    expect(invoked).toBe(0);
  });

  it('A -> B -> A after asynchronous preparation: the old observation is refused, a fresh one is accepted', async () => {
    // Prepare asynchronously, holding only plain data; the session meanwhile goes A -> B -> A (new activation epoch).
    const atStart = observation({ activationEpoch: 0 });
    const token = tokenFor(atStart);
    const prepared = await Promise.resolve('decoded-bytes');
    const afterRoundTrip = observation({ activationEpoch: 2 }); // A is active again, but it is a new activation

    let committed = 0;
    const commit = () => {
      committed += 1;
      return prepared;
    };
    // Committing against the token as it was is refused: the epoch is not the one the token was taken in.
    expect(publishIfCurrent(token, afterRoundTrip, commit)).toEqual({ ok: false, reason: 'activation-changed' });
    expect(committed).toBe(0);
    // The documented pattern: reacquire a fresh token and observation after the wait, then commit synchronously.
    const fresh = tokenFor(afterRoundTrip);
    expect(publishIfCurrent(fresh, afterRoundTrip, commit)).toEqual({ ok: true, value: 'decoded-bytes' });
    expect(committed).toBe(1);
  });

  it('a Promise smuggled past the types is still invoked and returned unchanged: there is no run-time Promise guard', () => {
    const o = observation();
    const t = tokenFor(o);
    let started = 0;
    const smuggled = (() => {
      started += 1;
      return Promise.resolve(1);
    }) as unknown as () => number;
    const result = publishIfCurrent(t, o, smuggled);
    expect(started).toBe(1); // the contract is the type's; the run time does not and cannot undo started work
    expect(result.ok && (result.value as unknown) instanceof Promise).toBe(true);
  });
});
