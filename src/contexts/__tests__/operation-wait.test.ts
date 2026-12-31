/**
 * A command that waits for an earlier optional holder waits on one budget, and ends by an explicit cancel or by that deadline
 * (PEWORK-1672, PEMSG-10964, PEMSG-11124): never by aborting, crediting or releasing the earlier holder, never by a retry or a second
 * timer, and an old signal never resumes it. The page is the real scope; the clock and the timer are the test's own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  beginHeavyResource,
  createOpenPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type HeldOperation,
  type OperationResult,
} from '../open-physical-scope.ts';
import { OPERATION_WAIT_DEADLINE_MS, waitForOperation, type OperationWaitEnd } from '../operation-wait.ts';

afterEach(() => {
  vi.useRealTimers();
  resetOpenPhysicalScopeForTests();
});

/** Enough turns for the page's microtask notices, which are two deep, and for the promise that settles after them. */
async function settle() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

function held(result: OperationResult): HeldOperation {
  if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
  return result.held;
}

/** A clock and a timer that only move when the test says so. */
function fakeTime() {
  let t = 1000;
  const timers = new Set<{ at: number; fn: () => void }>();
  const scheduled: number[] = [];
  return {
    now: () => t,
    schedule: (ms: number, fn: () => void) => {
      scheduled.push(ms);
      const timer = { at: t + ms, fn };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    advance(ms: number) {
      t += ms;
      for (const timer of [...timers]) {
        if (timer.at > t) continue;
        timers.delete(timer);
        timer.fn();
      }
    },
    /** Runs the timers that are still set, whatever the clock says: a timer that fires a little early, as a coarse one can. */
    fireNow() {
      for (const timer of [...timers]) {
        timers.delete(timer);
        timer.fn();
      }
    },
    /** The timers that would still fire. */
    live: () => timers.size,
    scheduled,
  };
}

function waiting(deadlineMs = 30_000) {
  const scope = createOpenPhysicalScope();
  const time = fakeTime();
  const earlier = scope.holdHeavy('background presentation', { optional: true });
  if (!earlier) throw new Error('the optional holder was refused');
  const operation = held(scope.holdOperation('undo'));
  const wait = waitForOperation(operation, { deadlineMs, now: time.now, schedule: time.schedule });
  const ends: OperationWaitEnd[] = [];
  void wait.end.then((end) => ends.push(end));
  return { scope, time, earlier, operation, wait, ends };
}

describe('a command that waits for the page', () => {
  it('begins at once when nothing is earlier: no budget is spent and no timer runs', async () => {
    const scope = createOpenPhysicalScope();
    const time = fakeTime();
    const operation = held(scope.holdOperation('undo'));
    const wait = waitForOperation(operation, { now: time.now, schedule: time.schedule });

    await expect(wait.end).resolves.toBe('ready');
    expect(time.scheduled, 'it did not wait, so nothing was timed').toEqual([]);
    expect(operation.isHeld(), 'ready is not a release').toBe(true);
    operation.release();
  });

  it('begins when the earlier holder lets go in time, stops its timer, and is not interrupted by the deadline afterwards', async () => {
    const { time, earlier, operation, wait, ends } = waiting();
    expect(time.live()).toBe(1);
    time.advance(29_999);
    earlier();
    await settle();

    expect(ends).toEqual(['ready']);
    expect(time.live(), 'the timer was stopped').toBe(0);
    time.advance(60_000);
    expect(operation.isHeld(), 'the deadline did not release a command that had begun').toBe(true);
    wait.cancel();
    expect(operation.isHeld(), 'and a cancel after it began does nothing').toBe(true);
    operation.release();
  });

  it('ends at the deadline: only its own operation is released, the earlier holder keeps the page, and a signal after that resumes nothing', async () => {
    const { scope, time, earlier, operation, ends } = waiting();
    time.advance(30_000);
    await settle();

    expect(ends).toEqual(['deadline']);
    expect(operation.isHeld()).toBe(false);
    expect(scope.heavyHeld(), 'the earlier holder is not aborted, credited or released').toBe(true);
    expect(time.live()).toBe(0);

    earlier();
    await settle();
    expect(ends, 'an old signal does not resume it').toEqual(['deadline']);
    expect(scope.heavyHeld()).toBe(false);
    const fresh = held(scope.holdOperation('undo again'));
    expect(fresh.pending(), 'a fresh command succeeds once the earlier work settled').toBe(false);
    fresh.release();
  });

  it('is measured once, from admission: one timer for the budget, however many notices come', async () => {
    const { time, earlier, ends } = waiting(5_000);
    time.advance(4_000);
    time.advance(500);
    expect(ends).toEqual([]);
    expect(time.scheduled, 'one budget, one timer').toEqual([5_000]);
    time.advance(500);
    await settle();
    expect(ends).toEqual(['deadline']);
    expect(time.scheduled).toEqual([5_000]);
    earlier();
  });

  it('ends by an explicit cancel: its own operation only, the timer stopped, and the cancel is not repeated', async () => {
    const { scope, time, earlier, operation, wait, ends } = waiting();
    wait.cancel();
    await settle();

    expect(ends).toEqual(['cancelled']);
    expect(operation.isHeld()).toBe(false);
    expect(scope.heavyHeld()).toBe(true);
    expect(time.live()).toBe(0);
    wait.cancel();
    time.advance(60_000);
    earlier();
    await settle();
    expect(ends).toEqual(['cancelled']);
  });

  it('ends at once on a debt that stayed owed, before any deadline, and keeps the debt and the page until it is released', async () => {
    const { scope, time, earlier, operation, ends } = waiting();
    scope.retire({}, () => false);
    earlier();
    await settle();

    expect(ends).toEqual(['debt']);
    expect(time.live()).toBe(0);
    expect(operation.isHeld(), 'the command ends truthfully, and releases itself').toBe(true);
    operation.release();
  });

  it('is told that it ended when someone else released the operation or the page was reset', async () => {
    const first = waiting();
    first.operation.release();
    await settle();
    expect(first.ends).toEqual(['ended']);
    expect(first.time.live()).toBe(0);
    first.earlier();

    const second = waiting();
    resetOpenPhysicalScopeForTests(second.scope);
    await settle();
    expect(second.ends).toEqual(['ended']);
    expect(second.time.live()).toBe(0);
  });

  it('judges the budget again where the command would begin: a ready notice after the deadline is a deadline, and nothing is attached', async () => {
    const { scope, time, earlier, operation, ends } = waiting();
    const endPhase = scope.beginRelease();
    earlier();
    // The page let go while a release callback runs, so the notice waits; the budget goes while it does.
    time.advance(30_000);
    expect(operation.pending(), 'it began: the timer does not take it back').toBe(false);
    expect(ends).toEqual([]);
    endPhase();
    await settle();

    expect(ends).toEqual(['deadline']);
    expect(operation.isHeld()).toBe(false);
    expect(beginHeavyResource(operation.owner), 'no new native work starts past the budget').toBeNull();
  });

  it('begins when the notice that waited for a release callback comes inside the budget', async () => {
    const { scope, time, earlier, operation, ends } = waiting();
    const endPhase = scope.beginRelease();
    earlier();
    time.advance(10_000);
    endPhase();
    await settle();

    expect(ends).toEqual(['ready']);
    time.advance(60_000);
    expect(operation.isHeld()).toBe(true);
    operation.release();
  });

  it('is not ended by a timer that fires after the earlier holder let go and before the notice that it began arrives', async () => {
    const { time, earlier, operation, ends } = waiting();
    // The holder lets go: the operation is promoted at once and told from a microtask. The timer fires in between, with the clock
    // not yet at the deadline, so the notice that follows is a `ready`, and nothing released the command that had begun.
    earlier();
    time.fireNow();
    expect(operation.isHeld()).toBe(true);
    await settle();
    expect(ends).toEqual(['ready']);
    expect(operation.isHeld()).toBe(true);
    operation.release();
  });

  it('cannot be cancelled once the earlier holder has let go: it has been promoted', async () => {
    const { scope, earlier, operation, wait, ends } = waiting();
    const endPhase = scope.beginRelease();
    earlier();
    wait.cancel();
    expect(operation.isHeld()).toBe(true);
    endPhase();
    await settle();
    expect(ends).toEqual(['ready']);
    operation.release();
  });
});

describe('with the default clock and timer', () => {
  it('spends a budget of 30 seconds by default', async () => {
    vi.useFakeTimers();
    const scope = createOpenPhysicalScope();
    const earlier = scope.holdHeavy('background presentation', { optional: true });
    const operation = held(scope.holdOperation('undo'));
    const wait = waitForOperation(operation);
    expect(OPERATION_WAIT_DEADLINE_MS).toBe(30_000);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(operation.isHeld()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await expect(wait.end).resolves.toBe('deadline');
    expect(operation.isHeld()).toBe(false);
    earlier?.();
  });
});
