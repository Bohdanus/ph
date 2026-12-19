/**
 * Report-only phase attribution for the filter studio probe (PEWORK-350).
 *
 * `readProbe` in `e2e/filter-studio-dialog.spec.ts` splits one OK press into a run phase (until the progress bar goes
 * away) and a commit phase (until the dialog goes away) and asks, for each, for the longest task and the longest gap
 * between animation frames. What it does with each kind of event differs, and only one of them can be counted twice:
 *
 * - Long TASKS are windowed by their START with a 20 ms look-back on each phase (`start >= from - 20 && start < to`).
 *   A task that starts within 20 ms before the run ends is therefore in the run window and again in the commit window:
 *   a real double count, at its whole duration, in both phases.
 * - Frame GAPS are cut to each phase window (a gap is measured by the part of it inside the phase), so a gap straddling
 *   the boundary is NOT double counted by the current spec: a gap that began at 1988 ms for 233 ms with the run ending
 *   at 2000 ms holds 12 ms of the run and 221 ms of the commit. What the cut hides is the whole 233 ms stall.
 * - Long animation frames are one range over the whole run and commit, not split by phase.
 *
 * The observers that produce the events (a PerformanceObserver for tasks and animation frames, a requestAnimationFrame
 * loop for gaps, a MutationObserver for the phase boundaries) do not share a delivery clock, so which side of a boundary
 * an event falls on can be skew alone. CI run 384 (Linux) measured a Median task of 222 ms and a frame gap of 233 ms,
 * and run 375 (macOS) a Median over 200 ms; whether the task double count or a stall that straddles the boundary is
 * the whole cause is unverified. This module makes the question answerable from the captured numbers: one attributed
 * phase per event, the share inside every phase, and the whole captured duration kept apart from both.
 *
 * Everything here is a pure function of plain data. It never reads a clock, a page or the environment, it changes no
 * threshold and it asserts nothing: it returns evidence, and the spec's own performance assertions stay as they are.
 *
 * ## The model
 *
 * An event is an ELAPSED INTERVAL `[startMs, startMs + durationMs)` on the page's `performance.now()` timeline, and a
 * phase is a half-open window `[startMs, endMs)` on the same timeline. The overlap of an event with a phase is the
 * length of the intersection of the two intervals. Overlaps are reported for every usable phase, so nothing is
 * silently dropped.
 *
 * ## The attribution rule (stable and documented)
 *
 * 1. The event is attributed to the phase it overlaps the MOST.
 * 2. A tie goes to the EARLIER phase (smaller `startMs`, then earlier position in the input).
 * 3. An event with a positive length that overlaps no phase is `outside`, unless `skewToleranceMs` rescues it (below).
 * 4. A zero-length event (a point) is attributed to the phase that contains it (`startMs <= t < endMs`), else `outside`.
 *
 * An event that overlaps two or more phases by more than zero is `crossing`: it is counted once, in its attributed
 * phase, and its other overlaps stay visible in `overlaps` and in the per-phase `longestOverlapMs`. An event that
 * ends exactly where a phase begins (or begins exactly where one ends) does not overlap it, so it does not cross.
 *
 * ## Observer skew
 *
 * `skewToleranceMs` (default 0, must be finite and not negative) is the one explicit allowance for observers that
 * disagree about where a boundary is. It is NOT a look-back window and it never changes an overlap. It does three things:
 *
 * - An event that overlaps no phase but lies within `skewToleranceMs` of one (the gap between the event and the
 *   phase, in either direction) is attributed to the nearest such phase (the earlier one on a tie), with
 *   `basis: 'skew'` and `withinSkew: true`.
 * - A non-task event is `taskBacked` when a task overlaps it by more than zero after the event is widened by
 *   `skewToleranceMs` on both sides, so a task that only touches a gap, or misses it by exactly the tolerance, does not
 *   back it.
 * - An event that crosses, and whose overlaps outside its attributed phase all total no more than
 *   `skewToleranceMs`, is flagged `withinSkew: true`: the crossing could be skew alone.
 *
 * ## Passthrough
 *
 * Each result holds the very object that was passed in (`event`), untouched and unrounded, so the independently
 * captured `startMs` and `durationMs` of a task and of a frame gap are never merged, cut or rewritten. The cut-to-phase
 * values live only in `overlaps`. `longestCapturedMs` (the whole captured duration of events attributed to a phase)
 * and `longestOverlapMs` (the largest share inside the phase, crossing events included) are reported separately.
 *
 * ## Strictness: what throws and what marks the report incomplete
 *
 * - Throws (a caller bug, not a data problem): `events` or `phases` is not an array, `options` is neither an object nor
 *   `undefined`/`null` (those two mean the defaults), `options.skewToleranceMs` is not a finite number >= 0, or
 *   `options.expectedPhases` is not an array of non-empty strings. The options object itself is the caller's own
 *   configuration: a throwing getter on it propagates.
 * - Marks `incomplete` (the data is bad; the diagnostic must still report what it can):
 *   - an expected phase is absent from `phases`, has a missing or non-finite timestamp (a negative one is the probe's
 *     "not seen yet" sentinel and counts as missing), is reversed (`endMs < startMs`), repeats another phase's name, has no
 *     usable name (or an unreadable phase could be it) or is named `outside`, even when no phase carries that name: it is listed in `missingPhases` and is not used for attribution;
 *   - an event is not an object, has a blank `kind`, a start that is not a finite number >= 0, a duration that is not
 *     a finite number >= 0, a start plus duration that is not finite (`Number.MAX_VALUE` twice), an `id` that is
 *     neither a non-empty string nor a finite number, or a getter that throws: it is listed in `rejected` with a
 *     reason (`unreadable` for a throw) and is not attributed. The same throw on a phase makes that phase `unreadable`.
 *
 * Every field of every event and phase is read exactly ONCE, into a snapshot, and only the snapshot is used afterwards;
 * a getter that answers differently each time cannot produce an accepted event whose numbers disagree with each other.
 * The result's `event` is still the caller's own object.
 *
 * `kind` is compared exactly: it is not trimmed, so `' task'` is a different kind from `'task'` and is not a task. A
 * kind that is empty or only whitespace is rejected.
 *
 * Numbers beyond 2^53 lose integer precision (`1e16 + 1` is `1e16`): such an event is accepted, its derived end is the
 * float sum, and one whose end rounds to its start has a zero-width interval (no overlap with anything, so it is
 * `outside` unless the skew rescues it). Its captured `durationMs` is still reported untouched.
 *
 * ## Dedupe
 *
 * An event with an `id` is the same event as an earlier one of the same `kind` and `id` (a number and its string are
 * different ids); without an `id`, the same `kind`, `startMs` and `durationMs`. The key is the JSON of a tuple, so no
 * value of a kind or an id can make two different events collide. The first is kept, later ones are listed in `duplicates` (with `conflicting`
 * set when an id matched but the numbers differ) and never counted.
 */

/** The event kind that backs other kinds: a frame gap or long animation frame with no task under it is frame-only. */
export const TASK_KIND = 'task';

/** The attribution of an event that overlaps no usable phase. */
export const OUTSIDE_PHASE = 'outside';

/** The phases `readProbe` records. */
export const DEFAULT_EXPECTED_PHASES: readonly string[] = ['run', 'commit'];

/** A captured event: a long task, a gap between frames, a long animation frame. Extra fields pass through. */
export type PhaseEvent = {
  /** `task`, `frame-gap`, `long-animation-frame`, ... A free string; only `task` has a meaning here. */
  kind: string;
  /** Start on the page's `performance.now()` timeline, ms. */
  startMs: number;
  /** Captured duration (a task's `duration`, a frame gap's `gap`), ms. */
  durationMs: number;
  /** The observer's own identity for the event, when it has one. */
  id?: string | number;
};

/** A phase window as the caller recorded it. Both stamps are optional so a phase that was never seen can be passed. */
export type PhaseWindowInput = { name: string; startMs?: number | null; endMs?: number | null };

export type PhaseEvidenceOptions = {
  /** Allowance for observers that disagree about a boundary, ms. Default 0. See the module comment. */
  skewToleranceMs?: number;
  /** Phase names that must be usable for the report to be complete. Default `run` and `commit`. */
  expectedPhases?: readonly string[];
};

export type PhaseProblem =
  | 'absent'
  | 'missing-timestamp'
  | 'non-finite-timestamp'
  | 'reversed'
  | 'duplicate-name'
  | 'reserved-name'
  | 'invalid-name'
  | 'unreadable';

export type EventProblem =
  'not-an-object' | 'invalid-kind' | 'invalid-start' | 'invalid-duration' | 'invalid-end' | 'invalid-id' | 'unreadable';

export type AttributionBasis = 'overlap' | 'point' | 'skew' | 'outside';

export type AttributedEvent<T extends PhaseEvent> = {
  /** Position in the input array. */
  index: number;
  /** The caller's own object: never copied, rewritten or rounded. */
  event: T;
  /** The event's kind, as read once when the event was snapshotted. */
  kind: string;
  /** `startMs + durationMs`, derived for convenience; the captured values are on `event`. */
  endMs: number;
  /** Intersection length with every usable phase, zero included. */
  overlaps: Record<string, number>;
  /** The phase the event is counted in, or `outside`. */
  attributedPhase: string;
  basis: AttributionBasis;
  /** Overlaps two or more usable phases by more than zero. */
  crossing: boolean;
  /** Names of the phases with a positive overlap, in phase order. */
  crossingPhases: string[];
  /** The crossing (or the attribution) could be observer skew alone; see the module comment. */
  withinSkew: boolean;
  /** For a kind other than `task`: a task event overlaps it (within the skew). `null` for a task. */
  taskBacked: boolean | null;
  /** An expected phase is missing, so `outside` and `crossing` cannot be trusted. */
  incomplete: boolean;
};

export type PhaseReport = {
  name: string;
  /** As the caller gave them; `undefined` when absent. */
  startMs: number | null | undefined;
  endMs: number | null | undefined;
  usable: boolean;
  problem?: PhaseProblem;
};

export type KindSummary = {
  /** Events of this kind attributed to the phase, each counted once. */
  count: number;
  /** The longest WHOLE captured duration among events attributed to the phase. */
  longestCapturedMs: number;
  /** The largest share of any event of this kind inside the phase, crossing events included. */
  longestOverlapMs: number;
};

export type PhaseEvidence<T extends PhaseEvent> = {
  events: AttributedEvent<T>[];
  phases: PhaseReport[];
  missingPhases: { name: string; reason: PhaseProblem }[];
  rejected: { index: number; reason: EventProblem; event: unknown }[];
  duplicates: { index: number; firstIndex: number; key: string; conflicting: boolean }[];
  /** Per usable phase: attributed counts and longest values by kind. */
  summary: Record<string, { attributed: number; byKind: Record<string, KindSummary> }>;
  /** Input indexes of the events that cross a phase boundary. */
  crossings: number[];
  /** Input indexes of non-task events with no task event under them. */
  frameOnly: number[];
  /** An expected phase is missing or an event was rejected. */
  incomplete: boolean;
};

const record = <V>(): Record<string, V> => Object.create(null) as Record<string, V>;

const readLength = (list: readonly unknown[]): number | undefined => {
  try {
    return list.length;
  } catch {
    return undefined;
  }
};

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Length of `[aStart, aEnd) ∩ [bStart, bEnd)`; zero when they only touch or do not meet. */
function intersection(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

type UsablePhase = { name: string; startMs: number; endMs: number; order: number };

/** Every field of a phase, read exactly once; `unreadable` when reading threw. */
type PhaseSnapshot = { name: unknown; startMs: unknown; endMs: unknown } | 'unreadable';

function snapshotPhase(phase: unknown): PhaseSnapshot {
  try {
    if (typeof phase !== 'object' || phase === null) return { name: undefined, startMs: undefined, endMs: undefined };
    const value = phase as Record<string, unknown>;
    return { name: value.name, startMs: value.startMs, endMs: value.endMs };
  } catch {
    return 'unreadable';
  }
}

function classifyPhase(name: string, startMs: unknown, endMs: unknown, seen: Set<string>): PhaseProblem | undefined {
  if (seen.has(name)) return 'duplicate-name';
  if (name === OUTSIDE_PHASE) return 'reserved-name';
  if (startMs === undefined || startMs === null || endMs === undefined || endMs === null) return 'missing-timestamp';
  if (!isFiniteNumber(startMs) || !isFiniteNumber(endMs)) return 'non-finite-timestamp';
  // The probe stores -1 for "never seen"; a stamp before the page's time origin is that sentinel, on either side.
  if (startMs < 0 || endMs < 0) return 'missing-timestamp';
  if (endMs < startMs) return 'reversed';
  return undefined;
}

/** What one event looked like when it was read, once. */
type EventSnapshot = { kind: string; startMs: number; durationMs: number; id: string | number | undefined };

function snapshotEvent(event: unknown): EventSnapshot | EventProblem {
  try {
    if (typeof event !== 'object' || event === null) return 'not-an-object';
    const value = event as Record<string, unknown>;
    const { kind, startMs, durationMs, id } = value;
    if (typeof kind !== 'string' || kind.trim() === '') return 'invalid-kind';
    if (!isFiniteNumber(startMs) || startMs < 0) return 'invalid-start';
    if (!isFiniteNumber(durationMs) || durationMs < 0) return 'invalid-duration';
    if (!isFiniteNumber(startMs + durationMs)) return 'invalid-end';
    if (id !== undefined && !((typeof id === 'string' && id !== '') || isFiniteNumber(id))) return 'invalid-id';
    return { kind, startMs, durationMs, id };
  } catch {
    return 'unreadable';
  }
}

/**
 * For each interval `[start, end]` (already widened by the skew), whether some task with a positive length overlaps it
 * by more than zero: `taskStart < end && taskEnd > start`, and the interval itself must have `end > start`. Tasks are
 * sorted by start with a running maximum of their ends, so each query is a binary search: O((tasks + queries) log tasks).
 */
function taskIndex(tasks: { startMs: number; endMs: number }[]) {
  const sorted = tasks.filter((task) => task.endMs > task.startMs).sort((a, b) => a.startMs - b.startMs);
  const maxEnd: number[] = [];
  for (const task of sorted) maxEnd.push(Math.max(task.endMs, maxEnd.length ? maxEnd[maxEnd.length - 1] : -Infinity));
  return (start: number, end: number): boolean => {
    if (!(end > start)) return false;
    // The first task that starts at or after `end` cannot overlap; everything before it might.
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (sorted[middle].startMs < end) low = middle + 1;
      else high = middle;
    }
    return low > 0 && maxEnd[low - 1] > start;
  };
}

/**
 * Attributes each event to at most one phase and reports where events cross a boundary. See the module comment for
 * the rule, the skew parameter and what throws.
 */
export function attributePhaseEvidence<T extends PhaseEvent>(
  events: readonly T[],
  phases: readonly PhaseWindowInput[],
  options?: PhaseEvidenceOptions | null
): PhaseEvidence<T> {
  if (!Array.isArray(events)) throw new TypeError('attributePhaseEvidence: events must be an array');
  if (!Array.isArray(phases)) throw new TypeError('attributePhaseEvidence: phases must be an array');
  // `undefined` and `null` mean "defaults"; anything else that is not an object is a caller bug.
  const opts: PhaseEvidenceOptions = options ?? {};
  if (typeof opts !== 'object') throw new TypeError('attributePhaseEvidence: options must be an object');
  const skew = opts.skewToleranceMs ?? 0;
  if (!isFiniteNumber(skew) || skew < 0) {
    throw new RangeError(`attributePhaseEvidence: skewToleranceMs must be a finite number >= 0, got ${String(skew)}`);
  }
  const expected = opts.expectedPhases ?? DEFAULT_EXPECTED_PHASES;
  if (!Array.isArray(expected) || expected.some((name) => typeof name !== 'string' || name === '')) {
    throw new TypeError('attributePhaseEvidence: expectedPhases must be an array of non-empty strings');
  }

  // Phases: classify every one, keep the usable ones for attribution, report the rest.
  const reports: PhaseReport[] = [];
  const usable: UsablePhase[] = [];
  const seenNames = new Set<string>();
  const problemOf = new Map<string, PhaseProblem>();
  // An array whose length cannot be read is reported like an unreadable element, never thrown.
  const phaseCount = readLength(phases);
  if (phaseCount === undefined) {
    reports.push({ name: '<unreadable>', startMs: undefined, endMs: undefined, usable: false, problem: 'unreadable' });
  }
  for (let order = 0; order < (phaseCount ?? 0); order += 1) {
    const snapshot = snapshotPhase(phases[order]);
    if (snapshot === 'unreadable') {
      reports.push({
        name: '<unreadable>',
        startMs: undefined,
        endMs: undefined,
        usable: false,
        problem: 'unreadable',
      });
      continue;
    }
    const { name, startMs, endMs } = snapshot;
    if (typeof name !== 'string' || name === '') {
      reports.push({
        name: '<invalid name>',
        startMs: undefined,
        endMs: undefined,
        usable: false,
        problem: 'invalid-name',
      });
      continue;
    }
    const problem = classifyPhase(name, startMs, endMs, seenNames);
    seenNames.add(name);
    const report: PhaseReport = {
      name,
      startMs: startMs as PhaseReport['startMs'],
      endMs: endMs as PhaseReport['endMs'],
      usable: problem === undefined,
    };
    if (problem) {
      report.problem = problem;
      // A repeated name must not hide the first, usable phase's problem-free state.
      if (!problemOf.has(name)) problemOf.set(name, problem);
    } else {
      usable.push({ name, startMs: startMs as number, endMs: endMs as number, order });
    }
    reports.push(report);
  }
  usable.sort((a, b) => a.startMs - b.startMs || a.order - b.order);

  const usableNames = new Set(usable.map((phase) => phase.name));
  const missingPhases: PhaseEvidence<T>['missingPhases'] = [];
  const hasUnreadablePhase = reports.some((report) => report.problem === 'unreadable');
  for (const name of expected) {
    if (usableNames.has(name)) continue;
    // An unreadable phase has no knowable name, so it may be this expected one: report the read failure, not 'absent'.
    // The reserved name can never be a usable phase, whether or not a phase carries it.
    const fallback: PhaseProblem | 'absent' =
      name === OUTSIDE_PHASE ? 'reserved-name' : hasUnreadablePhase ? 'unreadable' : 'absent';
    missingPhases.push({ name, reason: problemOf.get(name) ?? fallback });
  }
  const phaseIncomplete = missingPhases.length > 0;

  // Events: read each once, reject the invalid, drop the duplicates, keep the rest in input order.
  const rejected: PhaseEvidence<T>['rejected'] = [];
  const duplicates: PhaseEvidence<T>['duplicates'] = [];
  const firstByKey = new Map<string, number>();
  const kept: { index: number; event: T; seen: EventSnapshot }[] = [];
  const byIndex = new Map<number, EventSnapshot>();
  const eventCount = readLength(events);
  if (eventCount === undefined) rejected.push({ index: 0, reason: 'unreadable', event: undefined });
  for (let index = 0; index < (eventCount ?? 0); index += 1) {
    let event: T;
    try {
      event = events[index];
    } catch {
      rejected.push({ index, reason: 'unreadable', event: undefined });
      continue;
    }
    const seen = snapshotEvent(event);
    if (typeof seen === 'string') {
      rejected.push({ index, reason: seen, event });
      continue;
    }
    // A tuple, not a joined string: no choice of kind or id can make two different events collide.
    const key = JSON.stringify(
      seen.id === undefined
        ? [seen.kind, 'span', seen.startMs, seen.durationMs]
        : [seen.kind, 'id', typeof seen.id, seen.id]
    );
    const firstIndex = firstByKey.get(key);
    if (firstIndex !== undefined) {
      const first = byIndex.get(firstIndex) as EventSnapshot;
      duplicates.push({
        index,
        firstIndex,
        key,
        conflicting: first.startMs !== seen.startMs || first.durationMs !== seen.durationMs,
      });
      continue;
    }
    firstByKey.set(key, index);
    byIndex.set(index, seen);
    kept.push({ index, event, seen });
  }

  const isTaskBacked = taskIndex(
    kept
      .filter(({ seen }) => seen.kind === TASK_KIND)
      .map(({ seen }) => ({ startMs: seen.startMs, endMs: seen.startMs + seen.durationMs }))
  );

  const attributed: AttributedEvent<T>[] = kept.map(({ index, event, seen }) => {
    const start = seen.startMs;
    const end = seen.startMs + seen.durationMs;
    const overlaps = record<number>();
    for (const phase of usable) overlaps[phase.name] = intersection(start, end, phase.startMs, phase.endMs);
    const touching = usable.filter((phase) => overlaps[phase.name] > 0);

    let attributedPhase = OUTSIDE_PHASE;
    let basis: AttributionBasis = 'outside';
    let withinSkew = false;
    if (seen.durationMs === 0) {
      const holder = usable.find((phase) => phase.startMs <= start && start < phase.endMs);
      if (holder) {
        attributedPhase = holder.name;
        basis = 'point';
      }
    } else if (touching.length > 0) {
      // `usable` is sorted by start, so on equal overlap the earlier phase is the first one seen and is kept.
      let best = touching[0];
      for (const phase of touching) if (overlaps[phase.name] > overlaps[best.name]) best = phase;
      attributedPhase = best.name;
      basis = 'overlap';
    }
    if (basis === 'outside' && skew > 0) {
      let nearest: UsablePhase | undefined;
      let nearestGap = Infinity;
      for (const phase of usable) {
        const gap = Math.max(phase.startMs - end, start - phase.endMs, 0);
        if (gap <= skew && gap < nearestGap) {
          nearest = phase;
          nearestGap = gap;
        }
      }
      if (nearest) {
        attributedPhase = nearest.name;
        basis = 'skew';
        withinSkew = true;
      }
    }
    const crossing = touching.length >= 2;
    if (crossing) {
      const outsideShare = touching.reduce(
        (sum, phase) => (phase.name === attributedPhase ? sum : sum + overlaps[phase.name]),
        0
      );
      withinSkew = outsideShare <= skew;
    }

    return {
      index,
      event,
      kind: seen.kind,
      endMs: end,
      overlaps,
      attributedPhase,
      basis,
      crossing,
      crossingPhases: touching.map((phase) => phase.name),
      withinSkew,
      taskBacked: seen.kind === TASK_KIND ? null : isTaskBacked(start - skew, end + skew),
      incomplete: phaseIncomplete,
    };
  });

  const durationOf = new Map(kept.map(({ index, seen }) => [index, seen.durationMs]));
  const summary: PhaseEvidence<T>['summary'] = record();
  for (const phase of usable) summary[phase.name] = { attributed: 0, byKind: record<KindSummary>() };
  const slot = (phaseName: string, kind: string): KindSummary => {
    const byKind = summary[phaseName].byKind;
    return (byKind[kind] ??= { count: 0, longestCapturedMs: 0, longestOverlapMs: 0 });
  };
  for (const item of attributed) {
    for (const phase of usable) {
      const share = item.overlaps[phase.name];
      if (share > 0) {
        const entry = slot(phase.name, item.kind);
        entry.longestOverlapMs = Math.max(entry.longestOverlapMs, share);
      }
    }
    if (item.attributedPhase !== OUTSIDE_PHASE) {
      summary[item.attributedPhase].attributed += 1;
      const entry = slot(item.attributedPhase, item.kind);
      entry.count += 1;
      entry.longestCapturedMs = Math.max(entry.longestCapturedMs, durationOf.get(item.index) as number);
    }
  }

  return {
    events: attributed,
    phases: reports,
    missingPhases,
    rejected,
    duplicates,
    summary,
    crossings: attributed.filter((item) => item.crossing).map((item) => item.index),
    frameOnly: attributed.filter((item) => item.taskBacked === false).map((item) => item.index),
    incomplete: phaseIncomplete || rejected.length > 0,
  };
}
