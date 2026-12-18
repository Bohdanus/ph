import { describe, expect, it } from 'vitest';
import {
  attributePhaseEvidence,
  DEFAULT_EXPECTED_PHASES,
  OUTSIDE_PHASE,
  TASK_KIND,
  type PhaseEvent,
  type PhaseWindowInput,
} from '../filter-probe-phase-evidence';

/**
 * The phase attribution helper, driven by plain numbers only: no page, no clock, no browser.
 *
 * The timeline used throughout is the shape `readProbe` sees: OK pressed at 1000 ms, the progress bar gone (the run
 * over, the commit begun) at 2000 ms, and the dialog gone at 2300 ms, so the commit window is `[2000, 2301)` exactly
 * as the spec builds it (`done + 1`). Times are `performance.now()` milliseconds.
 */

const OK = 1000;
const RUN_END = 2000;
const DONE = 2300;
const RUN: PhaseWindowInput = { name: 'run', startMs: OK, endMs: RUN_END };
const COMMIT: PhaseWindowInput = { name: 'commit', startMs: RUN_END, endMs: DONE + 1 };
const PHASES = [RUN, COMMIT];

const task = (startMs: number, durationMs: number, id?: string | number): PhaseEvent => ({
  kind: TASK_KIND,
  startMs,
  durationMs,
  ...(id === undefined ? {} : { id }),
});
const gap = (startMs: number, durationMs: number, id?: string | number): PhaseEvent => ({
  kind: 'frame-gap',
  startMs,
  durationMs,
  ...(id === undefined ? {} : { id }),
});

/** `readProbe`'s window for TASKS: by start, with a 20 ms look-back on each phase. */
const legacyTasksWithin = (events: PhaseEvent[], from: number, to: number) =>
  events.filter((entry) => entry.startMs >= from - 20 && entry.startMs < to);

/**
 * `readProbe`'s treatment of a frame GAP: each gap is cut to the phase window, so a gap holds only the part of it
 * inside the phase, and a gap wholly outside the phase is dropped. There is no look-back and no double count.
 */
const legacyGapCut = (gaps: PhaseEvent[], from: number, to: number) =>
  gaps
    .map((entry) => {
      const start = Math.max(entry.startMs, from);
      return { start, gap: Math.min(entry.startMs + entry.durationMs, to) - start };
    })
    .filter((entry) => entry.gap > 0);

describe('overlap, boundaries and crossing', () => {
  it('attributes an event wholly inside one phase to it with no crossing', () => {
    const evidence = attributePhaseEvidence([task(1100, 80)], PHASES);
    const [only] = evidence.events;
    expect(only.attributedPhase).toBe('run');
    expect(only.basis).toBe('overlap');
    expect(only.overlaps).toEqual({ run: 80, commit: 0 });
    expect(only.crossing).toBe(false);
    expect(only.crossingPhases).toEqual(['run']);
    expect(only.withinSkew).toBe(false);
    expect(evidence.crossings).toEqual([]);
    expect(evidence.incomplete).toBe(false);
  });

  it('puts an event that ends exactly where the commit begins in the run alone', () => {
    const [ending] = attributePhaseEvidence([task(1800, 200)], PHASES).events;
    expect(ending.overlaps).toEqual({ run: 200, commit: 0 });
    expect(ending.attributedPhase).toBe('run');
    expect(ending.crossing).toBe(false);
  });

  it('puts an event that begins exactly where the run ends in the commit alone', () => {
    const [beginning] = attributePhaseEvidence([task(2000, 100)], PHASES).events;
    expect(beginning.overlaps).toEqual({ run: 0, commit: 100 });
    expect(beginning.attributedPhase).toBe('commit');
    expect(beginning.crossing).toBe(false);
  });

  it('counts an event that starts exactly at OK or ends exactly at the end of the commit window as inside', () => {
    const [first, last] = attributePhaseEvidence([task(1000, 60), task(2241, 60)], PHASES).events;
    expect(first.attributedPhase).toBe('run');
    expect(last.overlaps.commit).toBe(60);
    expect(last.attributedPhase).toBe('commit');
  });

  it('attributes a crossing event once, to the phase holding most of it, and keeps both overlaps', () => {
    const evidence = attributePhaseEvidence([task(1900, 250)], PHASES);
    const [crossing] = evidence.events;
    expect(crossing.overlaps).toEqual({ run: 100, commit: 150 });
    expect(crossing.attributedPhase).toBe('commit');
    expect(crossing.crossing).toBe(true);
    expect(crossing.crossingPhases).toEqual(['run', 'commit']);
    expect(evidence.crossings).toEqual([0]);
    // Once in the counts, in the phase it belongs to; its share of the run is still reported.
    expect(evidence.summary.run.attributed).toBe(0);
    expect(evidence.summary.commit.attributed).toBe(1);
    expect(evidence.summary.run.byKind.task).toEqual({ count: 0, longestCapturedMs: 0, longestOverlapMs: 100 });
    expect(evidence.summary.commit.byKind.task).toEqual({ count: 1, longestCapturedMs: 250, longestOverlapMs: 150 });
  });

  it('sends a crossing event with the larger share in the earlier phase to that phase', () => {
    const [crossing] = attributePhaseEvidence([task(1700, 400)], PHASES).events;
    expect(crossing.overlaps).toEqual({ run: 300, commit: 100 });
    expect(crossing.attributedPhase).toBe('run');
    expect(crossing.crossing).toBe(true);
  });

  it('breaks an exact tie in favour of the earlier phase, whatever order the phases are passed in', () => {
    const tied = [task(1900, 200)];
    expect(attributePhaseEvidence(tied, PHASES).events[0].attributedPhase).toBe('run');
    expect(attributePhaseEvidence(tied, [COMMIT, RUN]).events[0].attributedPhase).toBe('run');
  });

  it('keeps an event that spans a whole phase attributed to the phase it overlaps most', () => {
    const [spanning] = attributePhaseEvidence([task(900, 1500)], PHASES).events;
    expect(spanning.overlaps).toEqual({ run: 1000, commit: 301 });
    expect(spanning.attributedPhase).toBe('run');
    expect(spanning.crossing).toBe(true);
  });

  it('calls an event wholly before OK or after the commit outside, with nothing rescued at zero skew', () => {
    const evidence = attributePhaseEvidence([task(900, 50), task(2400, 60)], PHASES);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual([OUTSIDE_PHASE, OUTSIDE_PHASE]);
    expect(evidence.events.map((item) => item.basis)).toEqual(['outside', 'outside']);
    expect(evidence.summary.run.attributed + evidence.summary.commit.attributed).toBe(0);
  });

  it('does not attach an event that merely touches a phase from outside, at zero skew', () => {
    const [before, after] = attributePhaseEvidence([task(900, 100), task(2301, 50)], PHASES).events;
    expect(before.overlaps).toEqual({ run: 0, commit: 0 });
    expect(before.attributedPhase).toBe(OUTSIDE_PHASE);
    expect(after.attributedPhase).toBe(OUTSIDE_PHASE);
  });

  it('attributes a zero-length event to the phase that contains it, half open', () => {
    const evidence = attributePhaseEvidence([task(1500, 0, 'a'), task(2000, 0, 'b'), task(2301, 0, 'c')], PHASES);
    expect(evidence.events.map((item) => [item.attributedPhase, item.basis, item.crossing])).toEqual([
      ['run', 'point', false],
      ['commit', 'point', false],
      [OUTSIDE_PHASE, 'outside', false],
    ]);
  });

  it('handles a zero-length phase: it overlaps nothing and attracts no positive-length event', () => {
    const evidence = attributePhaseEvidence([task(1990, 20)], [RUN, { name: 'commit', startMs: 2000, endMs: 2000 }]);
    expect(evidence.events[0].overlaps).toEqual({ run: 10, commit: 0 });
    expect(evidence.events[0].attributedPhase).toBe('run');
    expect(evidence.events[0].crossing).toBe(false);
  });

  it('works for three phases and is stable under phase order in the input', () => {
    const three: PhaseWindowInput[] = [
      { name: 'late', startMs: 300, endMs: 400 },
      { name: 'early', startMs: 100, endMs: 200 },
      { name: 'mid', startMs: 200, endMs: 300 },
    ];
    const [item] = attributePhaseEvidence([task(150, 130)], three, { expectedPhases: ['early', 'mid', 'late'] }).events;
    expect(item.overlaps).toEqual({ early: 50, mid: 80, late: 0 });
    expect(item.attributedPhase).toBe('mid');
    expect(item.crossingPhases).toEqual(['early', 'mid']);
  });
});

describe('observer skew', () => {
  it('rescues an event just before the first phase only when the skew covers the distance', () => {
    const early = [task(985, 10)]; // ends 995, 5 ms before OK
    expect(attributePhaseEvidence(early, PHASES, { skewToleranceMs: 4 }).events[0].attributedPhase).toBe(OUTSIDE_PHASE);
    const [rescued] = attributePhaseEvidence(early, PHASES, { skewToleranceMs: 5 }).events;
    expect(rescued.attributedPhase).toBe('run');
    expect(rescued.basis).toBe('skew');
    expect(rescued.withinSkew).toBe(true);
    // The rescue changes the attribution only: the overlap stays the truth.
    expect(rescued.overlaps).toEqual({ run: 0, commit: 0 });
    expect(rescued.crossing).toBe(false);
  });

  it('rescues an event just after the last phase', () => {
    const [late] = attributePhaseEvidence([task(2306, 30)], PHASES, { skewToleranceMs: 5 }).events;
    expect(late.attributedPhase).toBe('commit');
    expect(late.basis).toBe('skew');
    expect(attributePhaseEvidence([task(2307, 30)], PHASES, { skewToleranceMs: 5 }).events[0].attributedPhase).toBe(
      OUTSIDE_PHASE
    );
  });

  it('rescues to the nearest phase across a gap between phases, the earlier one on a tie', () => {
    const apart: PhaseWindowInput[] = [
      { name: 'run', startMs: 0, endMs: 100 },
      { name: 'commit', startMs: 120, endMs: 200 },
    ];
    const pick = (start: number, duration: number) =>
      attributePhaseEvidence([task(start, duration)], apart, { skewToleranceMs: 10 }).events[0].attributedPhase;
    expect(pick(103, 4)).toBe('run'); // 3 from run, 13 from commit
    expect(pick(111, 4)).toBe('commit'); // 11 from run is over the skew, 5 from commit
    expect(pick(105, 10)).toBe('run'); // 5 from run and 5 from commit: the earlier phase
  });

  it('never moves an event that already overlaps a phase', () => {
    const [inside] = attributePhaseEvidence([task(1100, 50)], PHASES, { skewToleranceMs: 500 }).events;
    expect(inside.basis).toBe('overlap');
    expect(inside.withinSkew).toBe(false);
  });

  it('flags a crossing as possibly skew only when its minor share is no larger than the tolerance', () => {
    const crossing = [task(1995, 105)]; // 5 ms in the run, 100 in the commit
    const at = (skewToleranceMs: number) => attributePhaseEvidence(crossing, PHASES, { skewToleranceMs }).events[0];
    expect(at(0).withinSkew).toBe(false);
    expect(at(4).withinSkew).toBe(false);
    expect(at(5).withinSkew).toBe(true);
    expect(at(5).crossing).toBe(true);
    expect(at(5).attributedPhase).toBe('commit');
    expect(at(5).overlaps).toEqual({ run: 5, commit: 100 });
  });

  it('is an explicit parameter with a zero default and does not shift any phase window', () => {
    const evidence = attributePhaseEvidence([task(1985, 30)], PHASES);
    // The 20 ms look-back would have counted this one's start in the run window AND the commit window; skew 0 does not.
    expect(evidence.events[0].overlaps).toEqual({ run: 15, commit: 15 });
    expect(evidence.events[0].attributedPhase).toBe('run');
    expect(evidence.crossings).toEqual([0]);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number])(
    'refuses a skew tolerance of %s',
    (value) => {
      expect(() => attributePhaseEvidence([], PHASES, { skewToleranceMs: value })).toThrow(RangeError);
    }
  );
});

describe('submit: a task and a frame-only outlier', () => {
  const trace: PhaseEvent[] = [
    task(1200, 60, 't1'),
    gap(1190, 90, 'g1'), // spans the task: task-backed
    gap(1500, 210, 'g2'), // a long gap with no task under it: frame-only
    gap(1262, 40, 'g3'), // starts 2 ms after the task ends
  ];

  it('marks a gap with no overlapping task as frame-only and leaves tasks unmarked', () => {
    const evidence = attributePhaseEvidence(trace, PHASES);
    expect(evidence.events.map((item) => item.taskBacked)).toEqual([null, true, false, false]);
    expect(evidence.frameOnly).toEqual([2, 3]);
  });

  it('lets the skew bridge a task and a gap that only miss each other by observer delay', () => {
    // g3 starts 2 ms after t1 ends; widening each side by the skew must overlap by more than zero, so 2 only touches.
    expect(attributePhaseEvidence(trace, PHASES, { skewToleranceMs: 2 }).events[3].taskBacked).toBe(false);
    const evidence = attributePhaseEvidence(trace, PHASES, { skewToleranceMs: 3 });
    expect(evidence.events[3].taskBacked).toBe(true);
    expect(evidence.events[2].taskBacked).toBe(false);
    expect(evidence.frameOnly).toEqual([2]);
  });

  it('does not count a gap that merely touches a task as backed', () => {
    const touching = attributePhaseEvidence([task(1200, 60), gap(1260, 80)], PHASES);
    expect(touching.events[1].taskBacked).toBe(false);
  });

  it('keeps the task and the gap as separate captured values in the summary', () => {
    const { summary } = attributePhaseEvidence([task(1200, 222.5), gap(1190, 233.25)], PHASES);
    expect(summary.run.byKind.task.longestCapturedMs).toBe(222.5);
    expect(summary.run.byKind['frame-gap'].longestCapturedMs).toBe(233.25);
  });

  it('treats a long animation frame like any other non-task kind', () => {
    const loaf: PhaseEvent = { kind: 'long-animation-frame', startMs: 1500, durationMs: 120 };
    const evidence = attributePhaseEvidence([loaf, task(1550, 60)], PHASES);
    expect(evidence.events[0].taskBacked).toBe(true);
    expect(evidence.events[1].taskBacked).toBeNull();
  });
});

describe('missing and reversed timestamps', () => {
  const run = (phases: PhaseWindowInput[]) => attributePhaseEvidence([task(1500, 100), task(2100, 100)], phases);

  it('is incomplete when the commit phase is absent, and still attributes what it can', () => {
    const evidence = run([RUN]);
    expect(evidence.incomplete).toBe(true);
    expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'absent' }]);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual(['run', OUTSIDE_PHASE]);
    expect(evidence.events.every((item) => item.incomplete)).toBe(true);
    expect(evidence.summary.commit).toBeUndefined();
  });

  it('is incomplete when a phase stamp is the never-seen sentinel, undefined or null', () => {
    for (const bad of [-1, undefined, null]) {
      const evidence = run([RUN, { name: 'commit', startMs: RUN_END, endMs: bad }]);
      expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'missing-timestamp' }]);
      expect(evidence.incomplete).toBe(true);
      expect(evidence.phases[1]).toMatchObject({ name: 'commit', usable: false, problem: 'missing-timestamp' });
    }
  });

  it('is incomplete when a phase stamp is NaN or infinite', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2300' as unknown as number]) {
      const evidence = run([RUN, { name: 'commit', startMs: RUN_END, endMs: bad }]);
      expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'non-finite-timestamp' }]);
    }
  });

  it('is incomplete when a phase is reversed, and does not attribute into it', () => {
    const evidence = run([RUN, { name: 'commit', startMs: 2300, endMs: 2000 }]);
    expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'reversed' }]);
    expect(evidence.events[1].attributedPhase).toBe(OUTSIDE_PHASE);
    expect(evidence.events[1].overlaps).toEqual({ run: 0 });
  });

  it('is incomplete when both phases are unusable, reporting each', () => {
    const evidence = run([
      { name: 'run', startMs: 1000, endMs: undefined },
      { name: 'commit', startMs: 5, endMs: 1 },
    ]);
    expect(evidence.missingPhases.map((item) => item.name)).toEqual(['run', 'commit']);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual([OUTSIDE_PHASE, OUTSIDE_PHASE]);
  });

  it('refuses a repeated or reserved phase name instead of letting the later one shadow the first', () => {
    const repeated = run([RUN, COMMIT, { name: 'run', startMs: 0, endMs: 5000 }]);
    expect(repeated.phases[2]).toMatchObject({ usable: false, problem: 'duplicate-name' });
    expect(repeated.incomplete).toBe(false);
    expect(repeated.events.map((item) => item.attributedPhase)).toEqual(['run', 'commit']);
    const reserved = run([RUN, COMMIT, { name: OUTSIDE_PHASE, startMs: 0, endMs: 5 }]);
    expect(reserved.phases[2]).toMatchObject({ usable: false, problem: 'reserved-name' });
    const nameless = run([RUN, COMMIT, { name: '' }]);
    expect(nameless.phases[2]).toMatchObject({ usable: false, problem: 'invalid-name' });
  });

  it('reports an expected reserved name as reserved-name even when no phase carries it', () => {
    const evidence = attributePhaseEvidence([task(1500, 100)], [RUN, COMMIT], {
      expectedPhases: ['run', 'commit', OUTSIDE_PHASE],
    });
    expect(evidence.missingPhases).toEqual([{ name: OUTSIDE_PHASE, reason: 'reserved-name' }]);
    expect(evidence.incomplete).toBe(true);
  });

  it('reports the first problem when an expected name appears twice and both copies are bad', () => {
    const evidence = run([
      { name: 'run', startMs: 9, endMs: 1 },
      { name: 'run', startMs: 1, endMs: undefined },
      COMMIT,
    ]);
    expect(evidence.missingPhases).toEqual([{ name: 'run', reason: 'reversed' }]);
  });

  it('only requires the phases the caller expects', () => {
    const evidence = attributePhaseEvidence([task(1500, 10)], [RUN], { expectedPhases: ['run'] });
    expect(evidence.incomplete).toBe(false);
    expect(evidence.missingPhases).toEqual([]);
    expect(DEFAULT_EXPECTED_PHASES).toEqual(['run', 'commit']);
  });

  it('still reports an unexpected extra phase that is unusable without calling the report incomplete', () => {
    const evidence = attributePhaseEvidence([task(1500, 10)], [RUN, { name: 'extra', startMs: 9, endMs: 1 }], {
      expectedPhases: ['run'],
    });
    expect(evidence.incomplete).toBe(false);
    expect(evidence.phases[1].problem).toBe('reversed');
  });

  it('throws a descriptive error for caller bugs: non-array inputs and a bad expectedPhases', () => {
    expect(() => attributePhaseEvidence('x' as never, PHASES)).toThrow(/events must be an array/);
    expect(() => attributePhaseEvidence([], null as never)).toThrow(/phases must be an array/);
    expect(() => attributePhaseEvidence([], PHASES, { expectedPhases: 'run' as never })).toThrow(/expectedPhases/);
    expect(() => attributePhaseEvidence([], PHASES, { expectedPhases: [''] })).toThrow(/expectedPhases/);
    expect(() => attributePhaseEvidence([], PHASES, { expectedPhases: [1 as never] })).toThrow(/expectedPhases/);
  });

  it('reports an empty trace as complete when the phases are usable', () => {
    const evidence = attributePhaseEvidence([], PHASES);
    expect(evidence.incomplete).toBe(false);
    expect(evidence.events).toEqual([]);
    expect(evidence.summary).toEqual({ run: { attributed: 0, byKind: {} }, commit: { attributed: 0, byKind: {} } });
  });
});

describe('invalid events', () => {
  const bad: [string, unknown, string][] = [
    ['a NaN start', { kind: 'task', startMs: Number.NaN, durationMs: 5 }, 'invalid-start'],
    ['an infinite start', { kind: 'task', startMs: Infinity, durationMs: 5 }, 'invalid-start'],
    ['a negative start', { kind: 'task', startMs: -1, durationMs: 5 }, 'invalid-start'],
    ['a missing start', { kind: 'task', durationMs: 5 }, 'invalid-start'],
    ['a string start', { kind: 'task', startMs: '1100', durationMs: 5 }, 'invalid-start'],
    ['a NaN duration', { kind: 'task', startMs: 1100, durationMs: Number.NaN }, 'invalid-duration'],
    ['an infinite duration', { kind: 'task', startMs: 1100, durationMs: Infinity }, 'invalid-duration'],
    ['a negative duration', { kind: 'task', startMs: 1100, durationMs: -0.5 }, 'invalid-duration'],
    ['a missing duration', { kind: 'task', startMs: 1100 }, 'invalid-duration'],
    ['a blank kind', { kind: '  ', startMs: 1100, durationMs: 5 }, 'invalid-kind'],
    ['a missing kind', { startMs: 1100, durationMs: 5 }, 'invalid-kind'],
    ['an empty id', { kind: 'task', startMs: 1100, durationMs: 5, id: '' }, 'invalid-id'],
    ['an object id', { kind: 'task', startMs: 1100, durationMs: 5, id: {} }, 'invalid-id'],
    ['a NaN id', { kind: 'task', startMs: 1100, durationMs: 5, id: Number.NaN }, 'invalid-id'],
    ['null', null, 'not-an-object'],
    ['a number', 7, 'not-an-object'],
  ];

  it.each(bad)('rejects %s, marks the report incomplete and attributes nothing from it', (_name, event, reason) => {
    const good = task(1500, 100);
    const evidence = attributePhaseEvidence([event as PhaseEvent, good], PHASES);
    expect(evidence.rejected).toEqual([{ index: 0, reason, event }]);
    expect(evidence.incomplete).toBe(true);
    expect(evidence.events).toHaveLength(1);
    expect(evidence.events[0].index).toBe(1);
    expect(evidence.events[0].event).toBe(good);
    expect(evidence.summary.run.attributed).toBe(1);
  });

  it('accepts a start of exactly zero, the time origin', () => {
    const evidence = attributePhaseEvidence([task(0, 30)], PHASES);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.events[0].attributedPhase).toBe(OUTSIDE_PHASE);
  });

  it('accepts a numeric id and a zero duration as valid', () => {
    const evidence = attributePhaseEvidence([task(1100, 0, 0), task(1100, 5, 7)], PHASES);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.events).toHaveLength(2);
  });
});

describe('event dedupe', () => {
  it('drops a later event with the same kind and id and counts the first once', () => {
    const evidence = attributePhaseEvidence([task(1100, 80, 'a'), task(1100, 80, 'a')], PHASES);
    expect(evidence.events).toHaveLength(1);
    expect(evidence.duplicates).toEqual([
      { index: 1, firstIndex: 0, key: JSON.stringify(['task', 'id', 'string', 'a']), conflicting: false },
    ]);
    expect(evidence.summary.run.byKind.task.count).toBe(1);
    expect(evidence.incomplete).toBe(false);
  });

  it('flags an id that repeats with different numbers and keeps the first', () => {
    const first = task(1100, 80, 'a');
    const evidence = attributePhaseEvidence([first, task(1100, 90, 'a'), task(1105, 80, 'a')], PHASES);
    expect(evidence.events.map((item) => item.event)).toEqual([first]);
    expect(evidence.duplicates.map((item) => item.conflicting)).toEqual([true, true]);
  });

  it('dedupes events without an id by kind, start and duration', () => {
    const evidence = attributePhaseEvidence([task(1100, 80), task(1100, 80), task(1100, 81), task(1101, 80)], PHASES);
    expect(evidence.events.map((item) => item.index)).toEqual([0, 2, 3]);
    expect(evidence.duplicates).toEqual([
      { index: 1, firstIndex: 0, key: JSON.stringify(['task', 'span', 1100, 80]), conflicting: false },
    ]);
  });

  it('keeps the same numbers under another kind', () => {
    const evidence = attributePhaseEvidence([task(1100, 80), gap(1100, 80)], PHASES);
    expect(evidence.events).toHaveLength(2);
    expect(evidence.duplicates).toEqual([]);
  });

  it('keeps the same id under another kind, and a numeric id apart from its string', () => {
    const evidence = attributePhaseEvidence([task(1100, 80, 1), gap(1100, 80, 1), task(1300, 80, '1')], PHASES);
    expect(evidence.events).toHaveLength(3);
  });

  it('does not match an event with an id against one without', () => {
    const evidence = attributePhaseEvidence([task(1100, 80, 'a'), task(1100, 80)], PHASES);
    expect(evidence.events).toHaveLength(2);
  });

  it('counts a duplicated crossing event once', () => {
    const evidence = attributePhaseEvidence([task(1900, 250, 'x'), task(1900, 250, 'x')], PHASES);
    expect(evidence.crossings).toEqual([0]);
    expect(evidence.summary.commit.attributed).toBe(1);
  });
});

describe('passthrough of the captured values', () => {
  it('returns the caller objects themselves, unrounded and unmodified', () => {
    const odd = { kind: 'frame-gap', startMs: 1987.3000000000002, durationMs: 233.20000000000005, extra: 'kept' };
    const frozen = Object.freeze({ ...odd });
    const phases = Object.freeze([Object.freeze({ ...RUN }), Object.freeze({ ...COMMIT })]);
    const evidence = attributePhaseEvidence([frozen], phases);
    expect(evidence.events[0].event).toBe(frozen);
    expect(evidence.events[0].event.startMs).toBe(1987.3000000000002);
    expect(evidence.events[0].event.durationMs).toBe(233.20000000000005);
    expect((evidence.events[0].event as typeof odd).extra).toBe('kept');
    expect(evidence.events[0].endMs).toBe(1987.3000000000002 + 233.20000000000005);
    expect(evidence.phases[0]).toMatchObject({ name: 'run', startMs: OK, endMs: RUN_END });
  });

  it('never merges a task and a gap: both keep their own start and duration', () => {
    const t = task(1990, 222.4);
    const g = gap(1985, 233.1);
    const evidence = attributePhaseEvidence([t, g], PHASES);
    expect(evidence.events[0].event).toBe(t);
    expect(evidence.events[1].event).toBe(g);
    expect([t.startMs, t.durationMs, g.startMs, g.durationMs]).toEqual([1990, 222.4, 1985, 233.1]);
  });

  it('is deterministic: the same input gives the same evidence', () => {
    const events = [task(1900, 250, 'a'), gap(1950, 300, 'b'), task(1100, 70)];
    expect(attributePhaseEvidence(events, PHASES, { skewToleranceMs: 3 })).toEqual(
      attributePhaseEvidence([...events], [...PHASES], { skewToleranceMs: 3 })
    );
  });

  it('keeps a phase named like an object property usable', () => {
    const evidence = attributePhaseEvidence([task(10, 5)], [{ name: '__proto__', startMs: 0, endMs: 100 }], {
      expectedPhases: ['__proto__'],
    });
    expect(evidence.events[0].attributedPhase).toBe('__proto__');
    expect(Object.keys(evidence.summary)).toEqual(['__proto__']);
  });
});

describe('regression: the 222 ms task and 233 ms gap straddling the run/commit boundary', () => {
  // The shape of CI run 384 (Linux Median): the last frame of the run is drawn, the progress bar goes away, and the
  // commit then holds the main thread. The task starts 10 ms before the run ends and lasts 222 ms; the frame gap
  // began at the same last frame, 12 ms before the run ended, and lasts 233 ms.
  const theTask = task(1990, 222, 'task-222');
  const theGap = gap(1988, 233, 'gap-233');
  const events: PhaseEvent[] = [theTask, theGap];

  it('reproduces the legacy double count for the TASK only: it is in the run window and again in the commit window', () => {
    // It starts before the run ends, so the run window takes it; the commit window's 20 ms look-back takes it again,
    // at its whole 222 ms each time.
    expect(legacyTasksWithin([theTask], OK, RUN_END)).toEqual([theTask]);
    expect(legacyTasksWithin([theTask], RUN_END, DONE + 1)).toEqual([theTask]);
  });

  it('shows that the legacy spec does not double count the GAP: it cuts it to 12 ms in the run and 221 ms in the commit', () => {
    expect(legacyGapCut([theGap], OK, RUN_END)).toEqual([{ start: 1988, gap: 12 }]);
    expect(legacyGapCut([theGap], RUN_END, DONE + 1)).toEqual([{ start: 2000, gap: 221 }]);
    // Neither phase sees the whole 233 ms stall, which is what the cut hides.
  });

  it('attributes each event once under the helper, with crossing set and both overlaps preserved', () => {
    const evidence = attributePhaseEvidence(events, PHASES);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual(['commit', 'commit']);
    expect(evidence.events.map((item) => item.crossing)).toEqual([true, true]);
    expect(evidence.events[0].overlaps).toEqual({ run: 10, commit: 212 });
    // The gap's overlaps are exactly the legacy per-phase cut: 12 and 221.
    expect(evidence.events[1].overlaps).toEqual({ run: 12, commit: 221 });
    expect(evidence.crossings).toEqual([0, 1]);
    // Each event is counted exactly once across the phases.
    const counted = Object.values(evidence.summary).reduce((sum, phase) => sum + phase.attributed, 0);
    expect(counted).toBe(events.length);
    expect(evidence.summary.run.attributed).toBe(0);
    // The captured values are intact: 222 ms and the WHOLE 233 ms gap, next to the 212 and 221 ms the commit holds.
    expect(evidence.summary.commit.byKind.task.longestCapturedMs).toBe(222);
    expect(evidence.summary.commit.byKind['frame-gap'].longestCapturedMs).toBe(233);
    expect(evidence.summary.commit.byKind['frame-gap'].longestOverlapMs).toBe(221);
    expect(evidence.summary.run.byKind['frame-gap'].longestOverlapMs).toBe(12);
    expect(evidence.summary.commit.byKind.task.longestOverlapMs).toBe(212);
    expect(evidence.summary.run.byKind.task.longestOverlapMs).toBe(10);
    expect(evidence.events[1].event).toBe(theGap);
    expect(evidence.incomplete).toBe(false);
  });

  it('says the crossing could be skew alone only when the allowance is at least the run share', () => {
    const at = (skewToleranceMs: number) => attributePhaseEvidence(events, PHASES, { skewToleranceMs });
    expect(at(9).events.map((item) => item.withinSkew)).toEqual([false, false]);
    expect(at(10).events.map((item) => item.withinSkew)).toEqual([true, false]);
    expect(at(12).events.map((item) => item.withinSkew)).toEqual([true, true]);
  });

  it('also holds when the task lies mostly in the run and spills into the commit', () => {
    const spill = attributePhaseEvidence([task(1790, 222, 'spill')], PHASES).events[0];
    expect(spill.overlaps).toEqual({ run: 210, commit: 12 });
    expect(spill.attributedPhase).toBe('run');
    expect(spill.crossing).toBe(true);
    expect(legacyTasksWithin([task(1790, 222)], RUN_END, DONE + 1)).toHaveLength(0);
  });
});

describe('an ordinary trace', () => {
  const trace: PhaseEvent[] = [
    task(1050, 62, 'a'), // run
    gap(1040, 80, 'b'), // run, task-backed
    task(1400, 55, 'c'), // run
    gap(1600, 120, 'd'), // run, frame-only
    task(2010, 140, 'e'), // commit
    gap(2000, 150, 'f'), // commit, starts exactly at the boundary
    task(2100, 90, 'g'), // commit
    gap(2200, 40, 'h'), // commit, frame-only
  ];

  it('attributes every event once, with no crossing and a stable summary', () => {
    const evidence = attributePhaseEvidence(trace, PHASES);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual([
      'run',
      'run',
      'run',
      'run',
      'commit',
      'commit',
      'commit',
      'commit',
    ]);
    expect(evidence.crossings).toEqual([]);
    expect(evidence.frameOnly).toEqual([3, 7]);
    expect(evidence.summary.run).toEqual({
      attributed: 4,
      byKind: {
        task: { count: 2, longestCapturedMs: 62, longestOverlapMs: 62 },
        'frame-gap': { count: 2, longestCapturedMs: 120, longestOverlapMs: 120 },
      },
    });
    expect(evidence.summary.commit).toEqual({
      attributed: 4,
      byKind: {
        task: { count: 2, longestCapturedMs: 140, longestOverlapMs: 140 },
        'frame-gap': { count: 2, longestCapturedMs: 150, longestOverlapMs: 150 },
      },
    });
    expect(evidence.incomplete).toBe(false);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.duplicates).toEqual([]);
  });

  it('counts the same events regardless of input order, apart from the index', () => {
    const forward = attributePhaseEvidence(trace, PHASES);
    const backward = attributePhaseEvidence([...trace].reverse(), PHASES);
    expect(backward.summary).toEqual(forward.summary);
    expect(backward.frameOnly).toHaveLength(forward.frameOnly.length);
  });
});

describe('dedupe keys cannot collide', () => {
  it('keeps two different events whose joined strings would have been equal', () => {
    // With a '|'-joined key, kind 'a' with id 'string|id:string:b' and kind 'a|id:string:string' with id 'b' were one key.
    const first: PhaseEvent = { kind: 'a', startMs: 1100, durationMs: 10, id: 'string|id:string:b' };
    const second: PhaseEvent = { kind: 'a|id:string:string', startMs: 1100, durationMs: 10, id: 'b' };
    const evidence = attributePhaseEvidence([first, second], PHASES);
    expect(evidence.events.map((item) => item.event)).toEqual([first, second]);
    expect(evidence.duplicates).toEqual([]);
  });

  it('keeps an id event apart from a span event whose numbers spell the same text', () => {
    const evidence = attributePhaseEvidence(
      [
        { kind: 'a', startMs: 1100, durationMs: 10, id: '1100|10' },
        { kind: 'a', startMs: 1100, durationMs: 10 },
      ],
      PHASES
    );
    expect(evidence.events).toHaveLength(2);
  });
});

describe('hardening', () => {
  it('reads each field once: a getter that changes its answer cannot yield an event with inconsistent numbers', () => {
    let reads = 0;
    const shifty = {
      kind: 'task',
      get startMs() {
        reads += 1;
        return reads === 1 ? 1100 : Number.NaN;
      },
      get durationMs() {
        return reads === 1 ? 80 : null;
      },
    } as unknown as PhaseEvent;
    const evidence = attributePhaseEvidence([shifty], PHASES);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.events[0].endMs).toBe(1180);
    expect(evidence.events[0].overlaps).toEqual({ run: 80, commit: 0 });
    expect(reads).toBe(1);
  });

  it('rejects an event with a throwing getter as unreadable, and keeps going', () => {
    const hostile = {
      kind: 'task',
      startMs: 1100,
      get durationMs(): number {
        throw new Error('boom');
      },
    } as unknown as PhaseEvent;
    const good = task(1500, 100);
    const evidence = attributePhaseEvidence([hostile, good], PHASES);
    expect(evidence.rejected).toEqual([{ index: 0, reason: 'unreadable', event: hostile }]);
    expect(evidence.incomplete).toBe(true);
    expect(evidence.events.map((item) => item.event)).toEqual([good]);
  });

  it('rejects an element that cannot even be read from the array', () => {
    const trap = new Proxy([task(1500, 100), task(1600, 100)], {
      get(target, key, receiver) {
        if (key === '1') throw new Error('boom');
        return Reflect.get(target, key, receiver);
      },
    });
    const evidence = attributePhaseEvidence(trap, PHASES);
    expect(evidence.rejected).toEqual([{ index: 1, reason: 'unreadable', event: undefined }]);
    expect(evidence.events).toHaveLength(1);
  });

  it('rejects a hole in a sparse array as not-an-object', () => {
    const sparse: PhaseEvent[] = [task(1500, 100)];
    sparse.length = 3;
    sparse[2] = task(1600, 100);
    const evidence = attributePhaseEvidence(sparse, PHASES);
    expect(evidence.rejected.map((item) => [item.index, item.reason])).toEqual([[1, 'not-an-object']]);
  });

  it('marks a phase with a throwing getter or a hostile name unreadable or invalid instead of throwing', () => {
    const throwing = {
      name: 'commit',
      get startMs(): number {
        throw new Error('boom');
      },
      endMs: 5,
    } as unknown as PhaseWindowInput;
    const nameless = {
      name: {
        toString: () => {
          throw new Error('boom');
        },
      },
      startMs: 1,
      endMs: 2,
    } as unknown as PhaseWindowInput;
    const evidence = attributePhaseEvidence([task(1500, 10)], [RUN, throwing, nameless]);
    expect(evidence.phases.map((item) => item.problem)).toEqual([undefined, 'unreadable', 'invalid-name']);
    expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'unreadable' }]);
    expect(evidence.incomplete).toBe(true);
    expect(evidence.events[0].attributedPhase).toBe('run');
  });

  it('reads a phase name once too', () => {
    let reads = 0;
    const shifty = {
      get name() {
        reads += 1;
        return reads === 1 ? 'run' : 'other';
      },
      startMs: OK,
      endMs: RUN_END,
    } as PhaseWindowInput;
    const evidence = attributePhaseEvidence([task(1500, 10)], [shifty, COMMIT]);
    expect(evidence.events[0].attributedPhase).toBe('run');
    expect(evidence.incomplete).toBe(false);
  });

  it('treats null and undefined options as the defaults and refuses a non-object', () => {
    const viaNull = attributePhaseEvidence([task(1500, 100)], PHASES, null);
    expect(viaNull).toEqual(attributePhaseEvidence([task(1500, 100)], PHASES));
    expect(viaNull).toEqual(attributePhaseEvidence([task(1500, 100)], PHASES, undefined));
    expect(() => attributePhaseEvidence([], PHASES, 'x' as never)).toThrow(/options must be an object/);
    expect(() => attributePhaseEvidence([], PHASES, 5 as never)).toThrow(/options must be an object/);
    for (const falsy of [0, '', false]) {
      expect(() => attributePhaseEvidence([], PHASES, falsy as never)).toThrow(/options must be an object/);
    }
  });

  it('reports an events array whose length getter throws as unreadable instead of throwing', () => {
    const trap = new Proxy([task(1500, 100)], {
      get(target, key, receiver) {
        if (key === 'length') throw new Error('boom');
        return Reflect.get(target, key, receiver);
      },
    });
    const evidence = attributePhaseEvidence(trap, PHASES);
    expect(evidence.rejected).toEqual([{ index: 0, reason: 'unreadable', event: undefined }]);
    expect(evidence.events).toEqual([]);
    expect(evidence.incomplete).toBe(true);
  });

  it('reports a phases array whose length getter throws as unreadable instead of throwing', () => {
    const trap = new Proxy([...PHASES], {
      get(target, key, receiver) {
        if (key === 'length') throw new Error('boom');
        return Reflect.get(target, key, receiver);
      },
    });
    const evidence = attributePhaseEvidence([task(1500, 100)], trap);
    expect(evidence.missingPhases).toEqual([
      { name: 'run', reason: 'unreadable' },
      { name: 'commit', reason: 'unreadable' },
    ]);
    expect(evidence.events.map((item) => item.attributedPhase)).toEqual(['outside']);
    expect(evidence.incomplete).toBe(true);
  });

  it('treats null option fields as the defaults without throwing', () => {
    const expected = attributePhaseEvidence([task(1500, 100)], PHASES);
    const viaNullFields = attributePhaseEvidence([task(1500, 100)], PHASES, {
      skewToleranceMs: null as never,
      expectedPhases: null as never,
    });
    expect(viaNullFields).toEqual(expected);
  });

  it('rejects an event whose end is not finite even though start and duration each are', () => {
    const huge: PhaseEvent = { kind: 'task', startMs: Number.MAX_VALUE, durationMs: Number.MAX_VALUE };
    const evidence = attributePhaseEvidence([huge], PHASES);
    expect(evidence.rejected).toEqual([{ index: 0, reason: 'invalid-end', event: huge }]);
    expect(evidence.incomplete).toBe(true);
  });

  it('accepts an event beyond 2^53 whose end rounds to its start, as a zero-width interval, keeping its duration', () => {
    const lost: PhaseEvent = { kind: 'task', startMs: 1e16, durationMs: 1 };
    const evidence = attributePhaseEvidence([lost], PHASES, { skewToleranceMs: 5 });
    expect(evidence.rejected).toEqual([]);
    expect(evidence.events[0].endMs).toBe(1e16);
    expect(evidence.events[0].overlaps).toEqual({ run: 0, commit: 0 });
    expect(evidence.events[0].attributedPhase).toBe(OUTSIDE_PHASE);
    expect(evidence.events[0].event.durationMs).toBe(1);
  });

  it('compares kinds exactly: a padded kind is neither rejected nor a task', () => {
    const padded: PhaseEvent = { kind: ' task', startMs: 1100, durationMs: 50 };
    const evidence = attributePhaseEvidence([padded, gap(1100, 50)], PHASES);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.events[0].taskBacked).toBe(false);
    expect(evidence.events[1].taskBacked).toBe(false);
  });
});

describe('phase stamps: each side of the never-seen sentinel counts', () => {
  it('marks a phase whose START is the sentinel missing, not only one whose end is', () => {
    const evidence = attributePhaseEvidence([task(1500, 10)], [RUN, { name: 'commit', startMs: -1, endMs: 2300 }]);
    expect(evidence.missingPhases).toEqual([{ name: 'commit', reason: 'missing-timestamp' }]);
  });
});

describe('summary slots', () => {
  it('leaves no empty slot in a phase an event has no overlap with', () => {
    const evidence = attributePhaseEvidence([task(1100, 80)], PHASES);
    expect(evidence.summary.commit).toEqual({ attributed: 0, byKind: {} });
    expect(evidence.summary.run.byKind).toEqual({ task: { count: 1, longestCapturedMs: 80, longestOverlapMs: 80 } });
  });
});

describe('task backing at scale', () => {
  /** A small deterministic generator, so a failure replays. */
  const generator = (seed: number) => () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  /** The definition, by brute force: some task overlaps the skew-widened event by more than zero. */
  const bruteForce = (events: PhaseEvent[], skew: number) =>
    events.map((event) =>
      event.kind === TASK_KIND
        ? null
        : events.some(
            (other) =>
              other.kind === TASK_KIND &&
              Math.max(
                0,
                Math.min(event.startMs + event.durationMs + skew, other.startMs + other.durationMs) -
                  Math.max(event.startMs - skew, other.startMs)
              ) > 0
          )
    );

  it('agrees with the brute-force definition on 3000 random traces, including skew and zero-length events', () => {
    const random = generator(350);
    const skews = [0, 0, 0.5, 2, 10, 75];
    for (let round = 0; round < 3000; round += 1) {
      const count = 1 + Math.floor(random() * 12);
      const events: PhaseEvent[] = [];
      for (let index = 0; index < count; index += 1) {
        // Coarse values, so touching, equal and zero-length cases are common.
        const startMs = Math.floor(random() * 40) * 5;
        const durationMs = random() < 0.15 ? 0 : Math.floor(random() * 12) * 5 + (random() < 0.3 ? 0.5 : 0);
        events.push({ kind: random() < 0.5 ? TASK_KIND : 'frame-gap', startMs, durationMs, id: index });
      }
      const skewToleranceMs = skews[Math.floor(random() * skews.length)];
      const evidence = attributePhaseEvidence(events, PHASES, { skewToleranceMs });
      expect(
        evidence.events.map((item) => item.taskBacked),
        `round ${round}: ${JSON.stringify({ events, skewToleranceMs })}`
      ).toEqual(bruteForce(events, skewToleranceMs));
    }
  });

  it('handles 50 000 tasks and 50 000 gaps well inside a generous bound', () => {
    const random = generator(7);
    const events: PhaseEvent[] = [];
    for (let index = 0; index < 50_000; index += 1) {
      events.push({
        kind: TASK_KIND,
        startMs: index * 0.2 + random(),
        durationMs: 50 + random() * 20,
        id: `t${index}`,
      });
      events.push({ kind: 'frame-gap', startMs: 20_000 + index * 0.2 + random(), durationMs: 30, id: `g${index}` });
    }
    const began = performance.now();
    const evidence = attributePhaseEvidence(events, [{ name: 'run', startMs: 0, endMs: 15_000 }, COMMIT], {
      skewToleranceMs: 5,
    });
    const took = performance.now() - began;
    expect(evidence.events).toHaveLength(100_000);
    // Tasks end at about 10 000 + 70 ms; gaps begin at 20 000: every gap is frame-only, every task is null.
    expect(evidence.frameOnly).toHaveLength(50_000);
    // The quadratic version took seconds at a fifth of this size; this one takes well under a second.
    expect(took).toBeLessThan(8_000);
  });
});
