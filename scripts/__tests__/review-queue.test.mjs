import { describe, expect, it } from 'vitest';

import { main, parseArgs } from '../review-queue.mjs';
import {
  MAX_REVIEWERS,
  createMemoryBoard,
  planReviewRound,
  rankQueue,
  runReviewPool,
  runReviewWorker,
} from '../lib/review-queue.mjs';

const T0 = Date.parse('2026-12-13T12:00:00Z');
const hour = 3_600_000;
const row = (n, extra = {}) => ({
  code: `PEWORK-${n}`,
  state: 'Review',
  owner: 'impl-a',
  lane: null,
  reviewEnteredAt: T0 - (100 - n) * hour,
  reviewer: null,
  reviewUntil: null,
  attempts: 0,
  ...extra,
});
const rows = (count, extra) => Array.from({ length: count }, (_, i) => row(i + 1, extra?.(i + 1)));
const clockAt = () => {
  const clock = { now: T0, tick: (ms) => (clock.now += ms) };
  return clock;
};

describe('planReviewRound', () => {
  it('hands the oldest tickets out round-robin, one per reviewer per pass', () => {
    const plan = planReviewRound(rows(6), ['r1', 'r2', 'r3'], { now: T0, perReviewer: 2 });
    expect(plan.assignments).toEqual({
      r1: ['PEWORK-1', 'PEWORK-4'],
      r2: ['PEWORK-2', 'PEWORK-5'],
      r3: ['PEWORK-3', 'PEWORK-6'],
    });
  });

  it('never assigns a reviewer their own ticket, and gives it to someone else', () => {
    const plan = planReviewRound([row(1, { owner: 'r1' }), row(2)], ['r1', 'r2'], { now: T0 });
    expect(plan.assignments).toEqual({ r1: ['PEWORK-2'], r2: ['PEWORK-1'] });
  });

  it('skips tickets under a live lease, takes over an expired one, and names the reason', () => {
    const data = [
      row(1, { reviewer: 'x', reviewUntil: T0 + 1000, attempts: 1 }),
      row(2, { reviewer: 'x', reviewUntil: T0 - 1, attempts: 1 }),
      row(3),
    ];
    const plan = planReviewRound(data, ['r1'], { now: T0, perReviewer: 3 });
    expect(plan.assignments.r1).toEqual(['PEWORK-2', 'PEWORK-3']);
    expect(plan.skipped).toEqual({ 'PEWORK-1': 'leased' });
  });

  it('parks tickets that used up their attempts or were marked needs-human', () => {
    const data = [row(1, { attempts: 3 }), row(2, { verdict: 'needs-human' }), row(3, { state: 'Done' })];
    const plan = planReviewRound(data, ['r1'], { now: T0, perReviewer: 3 });
    expect(plan.assignments.r1).toEqual([]);
    expect(plan.skipped).toEqual({
      'PEWORK-1': 'attempts-exhausted',
      'PEWORK-2': 'needs-human',
      'PEWORK-3': 'not-in-review',
    });
  });

  it('lets one reviewer at a time into an exclusive lane, counting a lease already live', () => {
    const lane = 'designated-main';
    const data = [row(1, { lane }), row(2, { lane }), row(3)];
    const plan = planReviewRound(data, ['r1', 'r2'], { now: T0, exclusiveLanes: [lane] });
    expect(plan.assignments).toEqual({ r1: ['PEWORK-1'], r2: ['PEWORK-3'] });
    expect(plan.skipped).toEqual({ 'PEWORK-2': 'lane-busy' });
    const busy = planReviewRound(
      [row(1, { lane, reviewer: 'x', reviewUntil: T0 + 5, attempts: 1 }), row(2, { lane })],
      ['r1'],
      {
        now: T0,
        exclusiveLanes: [lane],
      }
    );
    expect(busy.assignments.r1).toEqual([]);
  });

  it('reads ISO timestamps as exported from SQL, and Date objects', () => {
    const live = new Date(T0 + 60_000).toISOString();
    const expired = new Date(T0 - 60_000);
    const data = [
      row(1, { reviewer: 'x', reviewUntil: live, attempts: 1 }),
      row(2, { reviewer: 'x', reviewUntil: expired, attempts: 1 }),
    ];
    const plan = planReviewRound(data, ['r1'], { now: T0, perReviewer: 2 });
    expect(plan.assignments.r1).toEqual(['PEWORK-2']);
    expect(plan.skipped).toEqual({ 'PEWORK-1': 'leased' });
    expect(
      rankQueue([
        row(2, { reviewEnteredAt: new Date(T0).toISOString() }),
        row(1, { reviewEnteredAt: new Date(T0 - 5).toISOString() }),
      ]).map((r) => r.code)
    ).toEqual(['PEWORK-1', 'PEWORK-2']);
  });

  it('a non-exclusive lane is not limited', () => {
    const plan = planReviewRound([row(1, { lane: 'a' }), row(2, { lane: 'a' })], ['r1', 'r2'], { now: T0 });
    expect(plan.assignments).toEqual({ r1: ['PEWORK-1'], r2: ['PEWORK-2'] });
  });

  it('refuses more reviewers than the cap, none, duplicates, and a bad batch size', () => {
    const many = Array.from({ length: MAX_REVIEWERS + 1 }, (_, i) => `r${i}`);
    expect(() => planReviewRound([], many)).toThrow(RangeError);
    expect(() => planReviewRound([], [])).toThrow(RangeError);
    expect(() => planReviewRound([], ['a', 'a'])).toThrow('duplicate reviewer');
    for (const perReviewer of [0, 6, 1.5, Number.NaN]) {
      expect(() => planReviewRound([], ['a'], { perReviewer })).toThrow(RangeError);
    }
  });

  it('rankQueue is oldest first and breaks ties by ticket number, not by string order', () => {
    const same = T0;
    const ranked = rankQueue([
      row(10, { reviewEnteredAt: same }),
      row(9, { reviewEnteredAt: same }),
      row(2, { reviewEnteredAt: same - 1 }),
    ]);
    expect(ranked.map((r) => r.code)).toEqual(['PEWORK-2', 'PEWORK-9', 'PEWORK-10']);
  });
});

describe('createMemoryBoard + runReviewWorker', () => {
  const approve = async () => ({ verdict: 'approved', note: 'ok' });

  it('one worker drains the queue oldest-first and records verdicts', async () => {
    const clock = clockAt();
    const board = createMemoryBoard(rows(3), { clock: () => clock.now });
    const seen = [];
    const outcome = await runReviewWorker({
      board,
      reviewer: 'r1',
      review: async (r) => {
        seen.push(r.code);
        return { verdict: r.code === 'PEWORK-2' ? 'changes' : 'approved' };
      },
    });
    expect(seen).toEqual(['PEWORK-1', 'PEWORK-2', 'PEWORK-3']);
    expect(outcome.approved).toEqual(['PEWORK-1', 'PEWORK-3']);
    expect(outcome.changes).toEqual(['PEWORK-2']);
    expect(board.rows.get('PEWORK-1').state).toBe('Done');
    expect(board.rows.get('PEWORK-2').state).toBe('Proposed');
  });

  it('several workers in parallel never review the same ticket twice', async () => {
    const board = createMemoryBoard(rows(12));
    const seen = [];
    const outcomes = await runReviewPool({
      board,
      reviewers: ['r1', 'r2', 'r3'],
      review: async (r) => {
        seen.push(r.code);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { verdict: 'approved' };
      },
    });
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect(outcomes.flatMap((o) => o.approved).sort()).toEqual([...seen].sort());
  });

  it('a reviewer is never handed its own ticket', async () => {
    const board = createMemoryBoard([row(1, { owner: 'r1' }), row(2, { owner: 'r1' })]);
    const outcome = await runReviewWorker({ board, reviewer: 'r1', review: approve });
    expect(outcome.approved).toEqual([]);
    expect([...board.rows.values()].every((r) => r.state === 'Review')).toBe(true);
  });

  it('a reviewer that throws releases the ticket; after maxAttempts it is parked for a human', async () => {
    const board = createMemoryBoard([row(1)], { maxAttempts: 2 });
    const failing = async () => {
      throw new Error('model unavailable');
    };
    const first = await runReviewWorker({ board, reviewer: 'r1', review: failing, maxTickets: 1 });
    expect(first.released).toEqual(['PEWORK-1']);
    expect(board.rows.get('PEWORK-1')).toMatchObject({ reviewer: null, attempts: 1, lastFailure: 'model unavailable' });
    const second = await runReviewWorker({ board, reviewer: 'r2', review: failing, maxTickets: 1 });
    expect(second.released).toEqual(['PEWORK-1']);
    expect(board.rows.get('PEWORK-1').verdict).toBe('needs-human');
    const third = await runReviewWorker({ board, reviewer: 'r3', review: approve });
    expect(third.approved).toEqual([]);
  });

  it('a verdict outside approved/changes is a failed attempt, not a recorded verdict', async () => {
    const board = createMemoryBoard([row(1)]);
    const outcome = await runReviewWorker({
      board,
      reviewer: 'r1',
      review: async () => ({ verdict: 'lgtm' }),
      maxTickets: 1,
    });
    expect(outcome.released).toEqual(['PEWORK-1']);
    expect(board.rows.get('PEWORK-1')).toMatchObject({
      state: 'Review',
      lastFailure: 'reviewer returned verdict lgtm',
    });
  });

  it('an expired lease returns the ticket to the queue, and the dead reviewer cannot overwrite its successor', async () => {
    const clock = clockAt();
    const board = createMemoryBoard([row(1)], { clock: () => clock.now });
    const [first] = await board.claimReview({ reviewer: 'dead', leaseMs: 1000 });
    clock.tick(2000);
    const [second] = await board.claimReview({ reviewer: 'live', leaseMs: 1000 });
    expect(second.code).toBe('PEWORK-1');
    expect(second.attempts).toBe(2);
    await expect(
      board.submitReview({ code: 'PEWORK-1', reviewer: 'dead', attempt: first.attempts, verdict: 'approved' })
    ).rejects.toThrow('fenced');
    await board.submitReview({ code: 'PEWORK-1', reviewer: 'live', attempt: second.attempts, verdict: 'changes' });
    expect(board.rows.get('PEWORK-1').state).toBe('Proposed');
  });

  it('the same verdict submitted twice is accepted once and replayed; a different one is refused', async () => {
    const board = createMemoryBoard([row(1)]);
    const [claimed] = await board.claimReview({ reviewer: 'r1' });
    const args = { code: 'PEWORK-1', reviewer: 'r1', attempt: claimed.attempts, verdict: 'approved' };
    expect((await board.submitReview(args)).replayed).toBe(false);
    expect((await board.submitReview(args)).replayed).toBe(true);
    await expect(board.submitReview({ ...args, verdict: 'changes' })).rejects.toThrow('fenced');
    await expect(board.submitReview({ ...args, attempt: args.attempt + 1 })).rejects.toThrow('fenced');
    await expect(board.submitReview({ ...args, reviewer: 'r2' })).rejects.toThrow('fenced');
    await expect(board.submitReview({ ...args, verdict: 'maybe' })).rejects.toThrow(RangeError);
  });

  it('renewing extends only a live lease held at that attempt', async () => {
    const clock = clockAt();
    const board = createMemoryBoard([row(1)], { clock: () => clock.now });
    const [claimed] = await board.claimReview({ reviewer: 'r1', leaseMs: 1000 });
    expect(
      await board.renewReview({ code: 'PEWORK-1', reviewer: 'r1', attempt: claimed.attempts, leaseMs: 5000 })
    ).toBe(true);
    clock.tick(4000);
    expect(board.rows.get('PEWORK-1').reviewer).toBe('r1');
    expect(await board.renewReview({ code: 'PEWORK-1', reviewer: 'r2', attempt: claimed.attempts })).toBe(false);
    expect(await board.renewReview({ code: 'PEWORK-1', reviewer: 'r1', attempt: claimed.attempts + 1 })).toBe(false);
    clock.tick(2000);
    expect(await board.renewReview({ code: 'PEWORK-1', reviewer: 'r1', attempt: claimed.attempts })).toBe(false);
  });

  it('a worker whose lease is lost mid-review records nothing and reports the ticket as lost', async () => {
    const clock = clockAt();
    const board = createMemoryBoard([row(1)], { clock: () => clock.now });
    let beat;
    const outcome = await runReviewWorker({
      board,
      reviewer: 'slow',
      leaseMs: 3000,
      setTimer: (fn) => {
        beat = fn;
        return 1;
      },
      clearTimer: () => {},
      review: async () => {
        clock.tick(10_000); // the lease runs out while the reviewer is thinking
        await board.claimReview({ reviewer: 'other', leaseMs: 60_000 }); // and someone else takes the ticket
        await beat(); // the heartbeat finds the lease gone
        return { verdict: 'approved' };
      },
      maxTickets: 1,
    });
    expect(outcome.lost).toEqual(['PEWORK-1']);
    expect(outcome.approved).toEqual([]);
    expect(board.rows.get('PEWORK-1')).toMatchObject({ state: 'Review', reviewer: 'other' });
  });

  it('exclusive lanes hold across the board: a second claim in a busy lane gets another lane or nothing', async () => {
    const lane = 'history';
    const board = createMemoryBoard([row(1, { lane }), row(2, { lane })], { exclusiveLanes: [lane] });
    expect((await board.claimReview({ reviewer: 'r1' })).map((r) => r.code)).toEqual(['PEWORK-1']);
    expect(await board.claimReview({ reviewer: 'r2' })).toEqual([]);
  });

  it('refuses to start more than the reviewer cap', async () => {
    const many = Array.from({ length: MAX_REVIEWERS + 1 }, (_, i) => `r${i}`);
    await expect(runReviewPool({ board: createMemoryBoard([]), reviewers: many, review: approve })).rejects.toThrow(
      RangeError
    );
  });
});

describe('review-queue: defects found by the independent review', () => {
  const approve = async () => ({ verdict: 'approved' });

  it('an exclusive lane keeps draining: finishing a ticket frees the lane for the next one', async () => {
    const lane = 'history';
    const board = createMemoryBoard(
      rows(3, () => ({ lane })),
      { exclusiveLanes: [lane] }
    );
    const outcomes = await runReviewPool({ board, reviewers: ['r1', 'r2'], review: approve });
    expect(outcomes.flatMap((o) => o.approved).sort()).toEqual(['PEWORK-1', 'PEWORK-2', 'PEWORK-3']);
  });

  it('a finished ticket with a leftover lease does not make its lane look busy to the planner', () => {
    const lane = 'history';
    const done = row(1, { lane, state: 'Done', reviewer: 'x', reviewUntil: T0 + 1000 });
    const plan = planReviewRound([done, row(2, { lane })], ['r1'], { now: T0, exclusiveLanes: [lane] });
    expect(plan.assignments.r1).toEqual(['PEWORK-2']);
  });

  it('a lease that dies on the last allowed attempt parks the ticket for a human instead of stranding it', async () => {
    const clock = clockAt();
    const board = createMemoryBoard([row(1)], { clock: () => clock.now, maxAttempts: 2 });
    await board.claimReview({ reviewer: 'a', leaseMs: 100 });
    clock.tick(200);
    await board.claimReview({ reviewer: 'b', leaseMs: 100 });
    clock.tick(200);
    expect(await board.claimReview({ reviewer: 'c' })).toEqual([]);
    expect(board.rows.get('PEWORK-1')).toMatchObject({ reviewer: null, verdict: 'needs-human', attempts: 2 });
  });

  it('a review that hangs and ignores its abort signal is cut off at reviewTimeoutMs and released', async () => {
    const board = createMemoryBoard([row(1)]);
    const started = Date.now();
    const outcome = await runReviewWorker({
      board,
      reviewer: 'r1',
      // The lease must outlive the timeout by a wide margin: this test runs on real clocks, and on a loaded runner a
      // 30 ms lease whose 10 ms heartbeat is starved expires first, which makes the worker report a lost lease instead
      // of the timeout the test is about (seen on hosted CI, shard 3 of run 50197879448).
      leaseMs: 1000,
      reviewTimeoutMs: 60,
      maxTickets: 1,
      review: () => new Promise(() => {}),
    });
    expect(outcome.released).toEqual(['PEWORK-1']);
    expect(board.rows.get('PEWORK-1')).toMatchObject({ reviewer: null, lastFailure: 'review exceeded 60 ms' });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it.each([
    { stateAtSubmit: 'live', approved: ['PEWORK-1'], lost: [] },
    { stateAtSubmit: 'expired', approved: [], lost: ['PEWORK-1'] },
  ])(
    'retries a thrown renewal and fences submission with a $stateAtSubmit lease',
    async ({ stateAtSubmit, approved, lost }) => {
      const clock = clockAt();
      const board = createMemoryBoard([row(1)], { clock: () => clock.now });
      const renewReview = board.renewReview.bind(board);
      const renewalTimes = [];
      board.renewReview = async (args) => {
        renewalTimes.push(clock.now);
        if (renewalTimes.length === 1) throw new Error('network blip');
        return renewReview(args);
      };
      const timer = Symbol('heartbeat timer');
      let beat;
      let intervalMs;
      const cleared = [];
      const outcome = await runReviewWorker({
        board,
        reviewer: 'r1',
        leaseMs: 300,
        maxTickets: 1,
        setTimer: (fn, delay) => {
          beat = fn;
          intervalMs = delay;
          return timer;
        },
        clearTimer: (handle) => cleared.push(handle),
        review: async (_, { signal }) => {
          clock.tick(intervalMs);
          await beat();
          expect(signal.aborted).toBe(false);
          expect(board.rows.get('PEWORK-1').reviewUntil).toBe(T0 + 300);
          clock.tick(intervalMs);
          await beat();
          expect(signal.aborted).toBe(false);
          expect(board.rows.get('PEWORK-1').reviewUntil).toBe(T0 + 500);
          // Both verdicts arrive after the initial lease would have expired.
          clock.tick(stateAtSubmit === 'expired' ? 301 : 150);
          return { verdict: 'approved' };
        },
      });
      expect(renewalTimes).toEqual([T0 + 100, T0 + 200]);
      expect(cleared).toEqual([timer]);
      expect(outcome).toEqual({ reviewer: 'r1', approved, changes: [], released: [], lost });
      expect(board.rows.get('PEWORK-1').state).toBe(stateAtSubmit === 'live' ? 'Done' : 'Review');
    }
  );

  it('a fenced refusal at submit means the ticket is lost, not "released" (someone else holds it)', async () => {
    const clock = clockAt();
    const board = createMemoryBoard([row(1)], { clock: () => clock.now });
    const outcome = await runReviewWorker({
      board,
      reviewer: 'slow',
      leaseMs: 1000,
      setTimer: () => 1,
      clearTimer: () => {},
      maxTickets: 1,
      review: async () => {
        clock.tick(5000);
        await board.claimReview({ reviewer: 'other', leaseMs: 60_000 });
        return { verdict: 'approved' };
      },
    });
    expect(outcome.lost).toEqual(['PEWORK-1']);
    expect(outcome.released).toEqual([]);
    expect(board.rows.get('PEWORK-1')).toMatchObject({ state: 'Review', reviewer: 'other' });
  });

  it('one worker failing to reach the board does not hide what the others recorded', async () => {
    const board = createMemoryBoard(rows(2));
    const original = board.claimReview.bind(board);
    board.claimReview = async (args) => {
      if (args.reviewer === 'bad') throw new Error('board unreachable');
      return original(args);
    };
    const outcomes = await runReviewPool({ board, reviewers: ['bad', 'good'], review: approve });
    expect(outcomes.find((o) => o.reviewer === 'bad').error).toBe('board unreachable');
    expect(outcomes.find((o) => o.reviewer === 'good').approved).toEqual(['PEWORK-1', 'PEWORK-2']);
  });

  it('a ticket with no recorded entry time sorts first, as SQL nulls-first does', () => {
    const ranked = rankQueue([row(1), row(2, { reviewEnteredAt: null }), row(3, { reviewEnteredAt: undefined })]);
    expect(ranked.map((r) => r.code)).toEqual(['PEWORK-2', 'PEWORK-3', 'PEWORK-1']);
  });

  it('a lone reviewer who owns a ticket sees it listed as skipped, not silently dropped', () => {
    const plan = planReviewRound([row(1, { owner: 'r1' }), row(2)], ['r1'], { now: T0 });
    expect(plan.assignments.r1).toEqual(['PEWORK-2']);
    expect(plan.skipped).toEqual({ 'PEWORK-1': 'own-ticket' });
  });
});

describe('review-queue CLI', () => {
  it('plans from an exported file and prints JSON', () => {
    let printed = '';
    const plan = main(['plan', '--input', 'rows.json', '--reviewers', 'r1,r2', '--per-reviewer', '1'], {
      read: () => JSON.stringify(rows(3)),
      out: (text) => {
        printed += text;
      },
    });
    expect(plan.assignments).toEqual({ r1: ['PEWORK-1'], r2: ['PEWORK-2'] });
    expect(JSON.parse(printed)).toEqual(plan);
  });

  it('rejects an unknown command, a missing input, and a non-array file', () => {
    expect(() => main(['run'])).toThrow('usage');
    expect(() => main(['plan', '--reviewers', 'a'])).toThrow('--input');
    expect(() => main(['plan', '--input', 'x', '--reviewers', 'a'], { read: () => '{}' })).toThrow('JSON array');
    expect(() => parseArgs(['plan', '--bogus', '1'])).toThrow('unknown option');
    expect(() => parseArgs(['plan', '--input'])).toThrow('needs a value');
  });
});
