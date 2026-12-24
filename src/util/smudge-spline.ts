/**
 * Stroke geometry for the Smudge pickup engine: a centripetal Catmull-Rom spline through the
 * pointer samples, walked at equal ARC LENGTH to emit dabs, plus the spacing-invariant decay
 * laws that make the result independent of how densely those dabs were emitted.
 *
 * - Centripetal knot spacing (alpha 0.5) cannot form cusps or self-loops on a sharp stylus
 *   reversal, which a uniform Catmull-Rom does.
 * - Evaluation is the Barry-Goldman pyramid, so there is no tangent to derive and a
 *   coincident-knot guard (`1e-3`) is the only special case.
 * - Dabs are placed by walking the chord polyline of each segment with a carried residual,
 *   so spacing stays uniform ACROSS segment boundaries rather than restarting at each one.
 */

export type StrokePoint = { x: number; y: number };

/** One emitted dab. `step` is the arc length travelled since the previous dab (0 for the first). */
export type Dab = { x: number; y: number; step: number };

/** Photoshop-style default: 4% of the tip diameter between dab centres. */
export const SMUDGE_DEFAULT_SPACING = 0.04;

/** Dabs never closer than this, however small the brush or the spacing. */
export const SMUDGE_MIN_STEP_PX = 0.5;

/** Reference travel, as a fraction of the diameter, over which `strength` is the retention. */
export const SMUDGE_REFERENCE_TRAVEL = 0.05;

/** Retention is capped here unless `infiniteCarry` is on, so a "100%" trail still fades eventually. */
export const SMUDGE_MAX_RETENTION = 0.9995;

/**
 * The default `maxDabs`, and the ceiling `emitStrokeDabsChecked` accepts for it. `emitStrokeDabs` treats it as a target,
 * not a bound: a pathological path widens the spacing, but a curved path or the final endpoint dab can still exceed it.
 */
export const SMUDGE_MAX_DABS = 20000;

export type DabWalkOptions = {
  /** Brush diameter in px. */
  diameter: number;
  /** Spacing as a fraction of the diameter. Defaults to `SMUDGE_DEFAULT_SPACING`. */
  spacing?: number;
  /** Smallest allowed dab step in px. */
  minStep?: number;
  /**
   * Target for the number of dabs. `emitStrokeDabs` only widens the step from the straight control-polygon length to
   * approach it and can exceed it; `emitStrokeDabsChecked` enforces it.
   */
  maxDabs?: number;
};

const KNOT_FLOOR = 1e-3;
const COINCIDENT_DISTANCE = 1e-6;
const FINAL_DAB_MIN_FRACTION = 0.5;

const knotInterval = (ax: number, ay: number, bx: number, by: number): number =>
  Math.sqrt(Math.max(Math.hypot(bx - ax, by - ay), KNOT_FLOOR));

/**
 * Barry-Goldman evaluation of the centripetal spline segment between `q1` and `q2`.
 * `t` runs over `[t1, t2]`; the point is written to `out[0..1]`.
 */
const evaluateSegment = (
  q: readonly [StrokePoint, StrokePoint, StrokePoint, StrokePoint],
  t: readonly [number, number, number, number],
  at: number,
  out: Float64Array
): void => {
  const [q0, q1, q2, q3] = q;
  const [t0, t1, t2, t3] = t;

  const lerp = (a: number, b: number, ta: number, tb: number): number =>
    ((tb - at) / (tb - ta)) * a + ((at - ta) / (tb - ta)) * b;

  const a1x = lerp(q0.x, q1.x, t0, t1);
  const a1y = lerp(q0.y, q1.y, t0, t1);
  const a2x = lerp(q1.x, q2.x, t1, t2);
  const a2y = lerp(q1.y, q2.y, t1, t2);
  const a3x = lerp(q2.x, q3.x, t2, t3);
  const a3y = lerp(q2.y, q3.y, t2, t3);

  const b1x = lerp(a1x, a2x, t0, t2);
  const b1y = lerp(a1y, a2y, t0, t2);
  const b2x = lerp(a2x, a3x, t1, t3);
  const b2y = lerp(a2y, a3y, t1, t3);

  out[0] = lerp(b1x, b2x, t1, t2);
  out[1] = lerp(b1y, b2y, t1, t2);
};

const sanitizePoints = (points: readonly StrokePoint[]): StrokePoint[] => {
  const clean: StrokePoint[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const previous = clean[clean.length - 1];
    if (previous && Math.hypot(point.x - previous.x, point.y - previous.y) < COINCIDENT_DISTANCE) continue;
    clean.push({ x: point.x, y: point.y });
  }

  return clean;
};

/**
 * Emit equally spaced dabs along the smoothed path.
 *
 * The first dab is on the first point. The last dab is on the last point unless the previous
 * dab is already within half a minimum step of it, so the stroke visibly ends where the
 * pointer lifted without adding a sub-pixel dab that would only resample the canvas again.
 */
export const emitStrokeDabs = (points: readonly StrokePoint[], options: DabWalkOptions): Dab[] =>
  collectStrokeDabs(points, options);

export type ResumableDabs = {
  /** Exactly what `emitStrokeDabs` returns. */
  dabs: Dab[];
  /**
   * How many leading dabs a later point is expected to leave alone: the ones before the last segment,
   * whose shape depends on a phantom end point. 0 once `maxDabs` widens the step, because the step then
   * follows the total length and every further point moves EVERY dab. A hint for where to checkpoint, not
   * a licence to reuse: a caller must still compare the dabs it consumed with the new list.
   */
  stableCount: number;
};

/** `emitStrokeDabs`, plus the length of the prefix that appending points should not change. */
export const emitResumableStrokeDabs = (points: readonly StrokePoint[], options: DabWalkOptions): ResumableDabs => {
  const mark = { stableCount: 0 };
  const dabs = collectStrokeDabs(points, options, undefined, undefined, mark);
  return { dabs, stableCount: mark.stableCount };
};

const collectStrokeDabs = (
  points: readonly StrokePoint[],
  options: DabWalkOptions,
  visit?: (x: number, y: number) => void,
  stop?: () => boolean,
  mark?: { stableCount: number }
): Dab[] => {
  const control = sanitizePoints(points);
  if (control.length === 0) return [];
  if (control.length === 1) {
    visit?.(control[0].x, control[0].y);
    if (mark) mark.stableCount = 1;
    return visit ? [] : [{ x: control[0].x, y: control[0].y, step: 0 }];
  }

  const diameter = Number.isFinite(options.diameter) ? Math.max(1, options.diameter) : 1;
  const spacing =
    Number.isFinite(options.spacing) && (options.spacing as number) > 0
      ? (options.spacing as number)
      : SMUDGE_DEFAULT_SPACING;
  const minStep =
    Number.isFinite(options.minStep) && (options.minStep as number) > 0
      ? (options.minStep as number)
      : SMUDGE_MIN_STEP_PX;
  const maxDabs = Math.max(2, Math.floor(options.maxDabs ?? SMUDGE_MAX_DABS));

  let estimatedLength = 0;
  for (let index = 1; index < control.length; index++) {
    estimatedLength += Math.hypot(control[index].x - control[index - 1].x, control[index].y - control[index - 1].y);
  }
  const baseStep = Math.max(minStep, diameter * spacing);
  const dabStep = Math.max(baseStep, estimatedLength / (maxDabs - 1));

  // The historical walk: no cap on the emitted list beyond the spacing estimate above, no finiteness checks.
  return walkDabs(control, dabStep, minStep, null, visit, stop, dabStep === baseStep ? mark : undefined);
};

/** Visit the same historical dab centres without retaining a dab array. */
export const visitStrokeDabs = (
  points: readonly StrokePoint[],
  options: DabWalkOptions,
  visit: (x: number, y: number) => void,
  stop?: () => boolean
): void => {
  collectStrokeDabs(points, options, visit, stop);
};

type WalkFailure = 'dab-cap-exceeded' | 'nonfinite-geometry';

/**
 * The arc-length walk shared by `emitStrokeDabs` and `emitStrokeDabsChecked`. With `strict` null it is exactly the
 * historical walk. With a strict cap it additionally refuses (returns a failure name, never a partial list) when the
 * next dab, or the final endpoint dab, would exceed `cap`, or when any geometry it computes is not finite.
 */
function walkDabs(
  control: readonly StrokePoint[],
  dabStep: number,
  minStep: number,
  strict: null,
  visit?: (x: number, y: number) => void,
  stop?: () => boolean,
  mark?: { stableCount: number }
): Dab[];
function walkDabs(
  control: readonly StrokePoint[],
  dabStep: number,
  minStep: number,
  strict: { cap: number }
): Dab[] | WalkFailure;
function walkDabs(
  control: readonly StrokePoint[],
  dabStep: number,
  minStep: number,
  strict: { cap: number } | null,
  visit?: (x: number, y: number) => void,
  stop?: () => boolean,
  mark?: { stableCount: number }
): Dab[] | WalkFailure {
  const first = control[0];
  const second = control[1];
  const last = control[control.length - 1];
  const beforeLast = control[control.length - 2];
  // Phantom end points reflect the neighbouring sample, so the end segments curve naturally.
  const phantomStart: StrokePoint = { x: 2 * first.x - second.x, y: 2 * first.y - second.y };
  const phantomEnd: StrokePoint = { x: 2 * last.x - beforeLast.x, y: 2 * last.y - beforeLast.y };
  const extended = [phantomStart, ...control, phantomEnd];

  const dabs: Dab[] = visit ? [] : [{ x: first.x, y: first.y, step: 0 }];
  visit?.(first.x, first.y);
  if (stop?.()) return dabs;
  const sample = new Float64Array(2);
  let arc = 0;
  let lastDabArc = 0;
  let nextDabArc = dabStep;
  let previousX = first.x;
  let previousY = first.y;

  for (let segment = 1; segment < extended.length - 2; segment++) {
    if (mark) mark.stableCount = dabs.length;
    const q0 = extended[segment - 1];
    const q1 = extended[segment];
    const q2 = extended[segment + 1];
    const q3 = extended[segment + 2];
    const t0 = 0;
    const t1 = t0 + knotInterval(q0.x, q0.y, q1.x, q1.y);
    const t2 = t1 + knotInterval(q1.x, q1.y, q2.x, q2.y);
    const t3 = t2 + knotInterval(q2.x, q2.y, q3.x, q3.y);
    const chordCount = Math.min(64, Math.max(4, Math.ceil(Math.hypot(q2.x - q1.x, q2.y - q1.y) / 2)));

    for (let chord = 1; chord <= chordCount; chord++) {
      if (chord === chordCount) {
        // Land exactly on the control point: Barry-Goldman at t2 is exact up to rounding, and
        // snapping removes that drift from the cumulative arc length.
        sample[0] = q2.x;
        sample[1] = q2.y;
      } else {
        evaluateSegment([q0, q1, q2, q3], [t0, t1, t2, t3], t1 + ((t2 - t1) * chord) / chordCount, sample);
      }

      const chordLength = Math.hypot(sample[0] - previousX, sample[1] - previousY);
      if (strict !== null && !Number.isFinite(chordLength)) return 'nonfinite-geometry';
      if (chordLength > 0) {
        const chordStartArc = arc;
        while (nextDabArc <= chordStartArc + chordLength + 1e-9) {
          if (strict !== null && dabs.length >= strict.cap) return 'dab-cap-exceeded';
          const along = Math.min(1, Math.max(0, (nextDabArc - chordStartArc) / chordLength));
          const x = previousX + (sample[0] - previousX) * along;
          const y = previousY + (sample[1] - previousY) * along;
          if (visit) {
            visit(x, y);
            if (stop?.()) return dabs;
          } else dabs.push({ x, y, step: nextDabArc - lastDabArc });
          lastDabArc = nextDabArc;
          nextDabArc += dabStep;
        }
        arc += chordLength;
      }

      previousX = sample[0];
      previousY = sample[1];
    }
  }

  if (strict !== null && !Number.isFinite(arc)) return 'nonfinite-geometry';
  if (arc - lastDabArc >= minStep * FINAL_DAB_MIN_FRACTION) {
    if (strict !== null && dabs.length >= strict.cap) return 'dab-cap-exceeded';
    if (visit) visit(last.x, last.y);
    else dabs.push({ x: last.x, y: last.y, step: arc - lastDabArc });
  }

  return dabs;
}

export type CheckedDabWalkOptions = DabWalkOptions;

export type CheckedDabWalk =
  | Readonly<{ kind: 'dabs'; dabs: Dab[] }>
  | Readonly<{
      kind: 'unsupported';
      reason: 'invalid-options' | 'nonfinite-geometry' | 'dab-cap-exceeded';
      detail: string;
    }>;

const unsupported = (
  reason: Extract<CheckedDabWalk, { kind: 'unsupported' }>['reason'],
  detail: string
): CheckedDabWalk => ({
  kind: 'unsupported',
  reason,
  detail,
});

/**
 * `emitStrokeDabs` with the hard `maxDabs` cap actually enforced, for a caller that must not receive a stroke longer
 * than it budgeted. The historical function only WIDENS the step from the straight control-polygon length, so a curved
 * path (whose true arc is longer) or the final endpoint dab can still exceed `maxDabs`, and a coordinate whose lengths
 * overflow makes the step infinite and the walk loop forever. A non-finite OPTION does not: the historical function
 * replaces a non-finite diameter, spacing or minStep with a default, and a NaN or infinite `maxDabs` only changes or
 * disables the widening. This entry point instead:
 * - validates every option it is given (a bad one is `invalid-options`, not silently replaced by a default);
 * - never returns more than `maxDabs` dabs, counting the final endpoint, and refuses a `maxDabs` above
 *   `SMUDGE_MAX_DABS` so the cap is also a bound on memory;
 * - checks that every length it computes is finite;
 * - returns a typed `unsupported` result, never a truncated or partial stroke, when any of that fails.
 * When it returns `dabs` they are exactly what `emitStrokeDabs` returns for the same input. `emitStrokeDabs` itself is
 * unchanged, so existing strokes replay bit-for-bit.
 */
export const emitStrokeDabsChecked = (
  points: readonly StrokePoint[],
  options: CheckedDabWalkOptions
): CheckedDabWalk => {
  const positive = (value: number | undefined): boolean => value === undefined || (Number.isFinite(value) && value > 0);
  if (!Number.isFinite(options.diameter)) return unsupported('invalid-options', 'diameter must be a finite number');
  if (!positive(options.spacing)) return unsupported('invalid-options', 'spacing must be a finite number above 0');
  if (!positive(options.minStep)) return unsupported('invalid-options', 'minStep must be a finite number above 0');
  const requestedCap = options.maxDabs ?? SMUDGE_MAX_DABS;
  if (!Number.isFinite(requestedCap) || requestedCap < 2) {
    return unsupported('invalid-options', 'maxDabs must be a finite number of at least 2');
  }
  // The cap is also the allocation bound, so a caller cannot ask for an unbounded one.
  if (requestedCap > SMUDGE_MAX_DABS) {
    return unsupported('invalid-options', `maxDabs must not exceed SMUDGE_MAX_DABS (${SMUDGE_MAX_DABS})`);
  }
  const cap = Math.floor(requestedCap);

  const control = sanitizePoints(points);
  if (control.length === 0) return { kind: 'dabs', dabs: [] };
  if (control.length === 1) return { kind: 'dabs', dabs: [{ x: control[0].x, y: control[0].y, step: 0 }] };

  const diameter = Math.max(1, options.diameter);
  const spacing = options.spacing ?? SMUDGE_DEFAULT_SPACING;
  const minStep = options.minStep ?? SMUDGE_MIN_STEP_PX;
  let estimatedLength = 0;
  for (let index = 1; index < control.length; index++) {
    estimatedLength += Math.hypot(control[index].x - control[index - 1].x, control[index].y - control[index - 1].y);
  }
  const dabStep = Math.max(minStep, diameter * spacing, estimatedLength / (cap - 1));
  if (!Number.isFinite(dabStep) || !Number.isFinite(estimatedLength)) {
    return unsupported('nonfinite-geometry', 'the path length or the dab step is not finite');
  }

  const walked = walkDabs(control, dabStep, minStep, { cap });
  if (typeof walked === 'string') {
    return unsupported(
      walked,
      walked === 'dab-cap-exceeded'
        ? `the walk needs more than ${cap} dabs, including the final endpoint`
        : 'a length computed along the path is not finite'
    );
  }
  return { kind: 'dabs', dabs: walked };
};

/**
 * Per-dab retention `r` of the carried pickup colour.
 *
 * `strength` is the retention over a reference travel of `0.05 * diameter`; for a step of any
 * other length it is raised to the matching power, so halving the spacing doubles the dab
 * count and squares each `r` and the trail comes out the same length. `infiniteCarry` lets
 * strength 1 mean "never fade".
 */
export const smudgeRetention = (strength: number, step: number, diameter: number, infiniteCarry = false): number => {
  const s = Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 0;
  if (!(step > 0)) return 1;
  if (s >= 1 && infiniteCarry) return 1;
  if (s <= 0) return 0;

  const reference = SMUDGE_REFERENCE_TRAVEL * Math.max(1, diameter);

  return Math.pow(Math.min(s, SMUDGE_MAX_RETENTION), step / reference);
};

/**
 * Spacing-compensate a per-reference-travel rate (flow, colour rate): the fraction applied
 * over `step` such that applying it repeatedly over the reference travel gives `rate`.
 */
export const compensatedRate = (rate: number, step: number, diameter: number): number => {
  const clamped = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0;
  if (clamped >= 1) return 1;
  if (clamped <= 0 || !(step > 0)) return 0;

  return 1 - Math.pow(1 - clamped, step / (SMUDGE_REFERENCE_TRAVEL * Math.max(1, diameter)));
};
