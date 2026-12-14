/**
 * Report-only phase attribution for the filter studio probe (PEWORK-350).
 *
 * `readProbe` in `e2e/filter-studio-dialog.spec.ts` splits one OK press into a run phase (until the progress bar goes
 * away) and a commit phase (until the dialog goes away) and asks, for each, for the longest task and the longest gap
 * between animation frames. Its event windows start 20 ms BEFORE the phase, and the observers that produce the events
 * (a PerformanceObserver for tasks and animation frames, a requestAnimationFrame loop for gaps, a MutationObserver for
 * the phase boundaries) do not share a delivery clock. An event that straddles the run/commit boundary can therefore
 * appear in both phases, and a failure message then blames the commit for a stall the run owns (CI run 384 Linux:
 * Median task 222 ms and frame gap 233 ms; run 375 macOS: Median over 200 ms). Whether that double count is the whole
 * cause is unverified; this module makes the question answerable from the captured numbers.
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
 * - Throws (a caller bug, not a data problem): `events` or `phases` is not an array, `options.skewToleranceMs` is not
 *   a finite number >= 0, or `options.expectedPhases` is not an array of non-empty strings.
 * - Marks `incomplete` (the data is bad; the diagnostic must still report what it can):
 *   - an expected phase is absent from `phases`, has a missing or non-finite timestamp (a negative one is the probe's
 *     "not seen yet" sentinel and counts as missing), is reversed (`endMs < startMs`), repeats another phase's name, has no
 *     usable name or is named `outside`: it is listed in `missingPhases` and is not used for attribution;
 *   - an event is not an object, has a blank `kind`, a start that is not a finite number >= 0, a duration that is not
 *     a finite number >= 0, or an `id` that is neither a non-empty string nor a finite number: it is listed in
 *     `rejected` with a reason and is not attributed.
 *
 * ## Dedupe
 *
 * An event with an `id` is the same event as an earlier one of the same `kind` and `id`; without an `id`, the same
 * `kind`, `startMs` and `durationMs`. The first is kept, later ones are listed in `duplicates` (with `conflicting`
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
  | 'invalid-name';

export type EventProblem = 'not-an-object' | 'invalid-kind' | 'invalid-start' | 'invalid-duration' | 'invalid-id';

export type AttributionBasis = 'overlap' | 'point' | 'skew' | 'outside';

export type AttributedEvent<T extends PhaseEvent> = {
  /** Position in the input array. */
  index: number;
  /** The caller's own object: never copied, rewritten or rounded. */
  event: T;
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

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Length of `[aStart, aEnd) ∩ [bStart, bEnd)`; zero when they only touch or do not meet. */
function intersection(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

type UsablePhase = { name: string; startMs: number; endMs: number; order: number };

function classifyPhase(phase: PhaseWindowInput, seen: Set<string>): { problem?: PhaseProblem } {
  if (seen.has(phase.name)) return { problem: 'duplicate-name' };
  if (phase.name === OUTSIDE_PHASE) return { problem: 'reserved-name' };
  const { startMs, endMs } = phase;
  if (startMs === undefined || startMs === null || endMs === undefined || endMs === null) {
    return { problem: 'missing-timestamp' };
  }
  if (!isFiniteNumber(startMs) || !isFiniteNumber(endMs)) return { problem: 'non-finite-timestamp' };
  // The probe stores -1 for "never seen"; a stamp before the page's time origin is that sentinel.
  if (startMs < 0 || endMs < 0) return { problem: 'missing-timestamp' };
  if (endMs < startMs) return { problem: 'reversed' };
  return {};
}

function classifyEvent(event: unknown): EventProblem | undefined {
  if (typeof event !== 'object' || event === null) return 'not-an-object';
  const value = event as Record<string, unknown>;
  if (typeof value.kind !== 'string' || value.kind.trim() === '') return 'invalid-kind';
  if (!isFiniteNumber(value.startMs) || value.startMs < 0) return 'invalid-start';
  if (!isFiniteNumber(value.durationMs) || value.durationMs < 0) return 'invalid-duration';
  if (value.id !== undefined && !((typeof value.id === 'string' && value.id !== '') || isFiniteNumber(value.id))) {
    return 'invalid-id';
  }
  return undefined;
}

/**
 * Attributes each event to at most one phase and reports where events cross a boundary. See the module comment for
 * the rule, the skew parameter and what throws.
 */
export function attributePhaseEvidence<T extends PhaseEvent>(
  events: readonly T[],
  phases: readonly PhaseWindowInput[],
  options: PhaseEvidenceOptions = {}
): PhaseEvidence<T> {
  if (!Array.isArray(events)) throw new TypeError('attributePhaseEvidence: events must be an array');
  if (!Array.isArray(phases)) throw new TypeError('attributePhaseEvidence: phases must be an array');
  const skew = options.skewToleranceMs ?? 0;
  if (!isFiniteNumber(skew) || skew < 0) {
    throw new RangeError(`attributePhaseEvidence: skewToleranceMs must be a finite number >= 0, got ${String(skew)}`);
  }
  const expected = options.expectedPhases ?? DEFAULT_EXPECTED_PHASES;
  if (!Array.isArray(expected) || expected.some((name) => typeof name !== 'string' || name === '')) {
    throw new TypeError('attributePhaseEvidence: expectedPhases must be an array of non-empty strings');
  }

  // Phases: classify every one, keep the usable ones for attribution, report the rest.
  const reports: PhaseReport[] = [];
  const usable: UsablePhase[] = [];
  const seenNames = new Set<string>();
  const problemOf = new Map<string, PhaseProblem>();
  phases.forEach((phase, order) => {
    const name = phase?.name;
    if (typeof name !== 'string' || name === '') {
      reports.push({
        name: String(name),
        startMs: undefined,
        endMs: undefined,
        usable: false,
        problem: 'invalid-name',
      });
      return;
    }
    const { problem } = classifyPhase(phase, seenNames);
    seenNames.add(name);
    const report: PhaseReport = { name, startMs: phase.startMs, endMs: phase.endMs, usable: problem === undefined };
    if (problem) {
      report.problem = problem;
      // A repeated name must not hide the first, usable phase's problem-free state.
      if (!problemOf.has(name)) problemOf.set(name, problem);
    } else {
      usable.push({ name, startMs: phase.startMs as number, endMs: phase.endMs as number, order });
    }
    reports.push(report);
  });
  usable.sort((a, b) => a.startMs - b.startMs || a.order - b.order);

  const usableNames = new Set(usable.map((phase) => phase.name));
  const missingPhases: PhaseEvidence<T>['missingPhases'] = [];
  for (const name of expected) {
    if (usableNames.has(name)) continue;
    missingPhases.push({ name, reason: problemOf.get(name) ?? 'absent' });
  }
  const phaseIncomplete = missingPhases.length > 0;

  // Events: reject the invalid, drop the duplicates, keep the rest in input order.
  const rejected: PhaseEvidence<T>['rejected'] = [];
  const duplicates: PhaseEvidence<T>['duplicates'] = [];
  const firstByKey = new Map<string, number>();
  const kept: { index: number; event: T }[] = [];
  events.forEach((event, index) => {
    const reason = classifyEvent(event);
    if (reason) {
      rejected.push({ index, reason, event });
      return;
    }
    const key =
      event.id === undefined
        ? `${event.kind}|${event.startMs}|${event.durationMs}`
        : `${event.kind}|id:${typeof event.id}:${event.id}`;
    const firstIndex = firstByKey.get(key);
    if (firstIndex !== undefined) {
      const first = events[firstIndex];
      duplicates.push({
        index,
        firstIndex,
        key,
        conflicting: first.startMs !== event.startMs || first.durationMs !== event.durationMs,
      });
      return;
    }
    firstByKey.set(key, index);
    kept.push({ index, event });
  });

  const tasks = kept.filter(({ event }) => event.kind === TASK_KIND);

  const attributed: AttributedEvent<T>[] = kept.map(({ index, event }) => {
    const start = event.startMs;
    const end = event.startMs + event.durationMs;
    const overlaps = record<number>();
    for (const phase of usable) overlaps[phase.name] = intersection(start, end, phase.startMs, phase.endMs);
    const touching = usable.filter((phase) => overlaps[phase.name] > 0);

    let attributedPhase = OUTSIDE_PHASE;
    let basis: AttributionBasis = 'outside';
    let withinSkew = false;
    if (event.durationMs === 0) {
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

    const taskBacked =
      event.kind === TASK_KIND
        ? null
        : tasks.some(
            ({ event: task }) =>
              intersection(start - skew, end + skew, task.startMs, task.startMs + task.durationMs) > 0
          );
    return {
      index,
      event,
      endMs: end,
      overlaps,
      attributedPhase,
      basis,
      crossing,
      crossingPhases: touching.map((phase) => phase.name),
      withinSkew,
      taskBacked,
      incomplete: phaseIncomplete,
    };
  });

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
        const entry = slot(phase.name, item.event.kind);
        entry.longestOverlapMs = Math.max(entry.longestOverlapMs, share);
      }
    }
    if (item.attributedPhase !== OUTSIDE_PHASE) {
      summary[item.attributedPhase].attributed += 1;
      const entry = slot(item.attributedPhase, item.event.kind);
      entry.count += 1;
      entry.longestCapturedMs = Math.max(entry.longestCapturedMs, item.event.durationMs);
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
