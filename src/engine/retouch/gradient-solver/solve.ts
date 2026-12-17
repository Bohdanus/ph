/**
 * The bounded CPU solver for the weighted gradient-domain operator (PH-16 / PEWORK-99).
 *
 * Jacobi-preconditioned conjugate gradients in float64 over `operator.ts`. Three properties are the
 * point of this module, because a retouch result must either be right or say that it is not:
 *
 *  - It is BOUNDED. `maxUnknowns` refuses an oversized problem before allocating the work, and
 *    `workBudget` (unknowns x iterations) caps what a large one may cost.
 *  - It is CANCELLABLE. `shouldCancel` is polled between iteration batches; a cancelled solve returns no
 *    field at all, so there is nothing partial to commit.
 *  - It REPORTS. The receipt carries the TRUE residual recomputed from the final iterate, not the
 *    recurrence value CG drifts away from, and `admitted` is true only when that residual met the gate.
 *    A solve that did not converge still returns its best iterate, marked not admitted, so a caller can
 *    preview it but cannot mistake it for a final result.
 *
 * Components with no known neighbour and no screening are singular (a constant nullspace). They are
 * left out of the system, their pixels are set to `fallback`, and the receipt counts them, rather than
 * pretending a clamped denominator answered the question.
 */

import { analyzeAnchoring, applyOperator, assembleRhs, diagonal, type WeightedDomain } from './operator.ts';

export type SolveStatus = 'converged' | 'nonconverged' | 'cancelled' | 'refused' | 'unanchored';

export type SolveReceipt = {
  status: SolveStatus;
  /** True only for a converged solve with every component constrained: the one result a tool may commit. */
  admitted: boolean;
  unknowns: number;
  iterations: number;
  /** ||b - A x||_2 recomputed from the final iterate (not the CG recurrence). */
  residualNorm: number;
  /** residualNorm / ||b||_2 (0 when b is 0). */
  relativeResidual: number;
  components: number;
  unanchoredComponents: number;
  unanchoredPixels: number;
  /** Why a solve was refused or stopped early, for a log line. */
  reason?: string;
};

export type SolveOptions = {
  /** Value of each known pixel (Dirichlet data). Length `width * height`. */
  boundary: ArrayLike<number>;
  /** What screening pulls toward, per pixel or one number. Default 0. */
  anchor?: ArrayLike<number> | number;
  /** Starting vector. Default 0. */
  initial?: ArrayLike<number>;
  /** Value written to pixels of unanchored components. Default 0. */
  fallback?: number;
  /** Stop when ||b - A x|| <= relativeTolerance * ||b||. Default 1e-9. */
  relativeTolerance?: number;
  /** Also stop when ||b - A x|| <= absoluteTolerance (needed when ||b|| is tiny). Default 1e-12. */
  absoluteTolerance?: number;
  /** Hard iteration cap. Default `min(10 * sqrt-ish bound, ...)`: `10 * unknowns^0.5 + 200`. */
  maxIterations?: number;
  /** Refuse above this many unknown pixels. Default 4,000,000. */
  maxUnknowns?: number;
  /** Refuse a raster with more pixels than this, before any per-pixel work. Default 25,000,000. */
  maxPixels?: number;
  /** Cap on unknowns x iterations. Default 3e8. */
  workBudget?: number;
  /** Polled every `cancelCheckInterval` iterations; return true to abandon the solve. */
  shouldCancel?: () => boolean;
  cancelCheckInterval?: number;
};

export type SolveResult = {
  /** The solution over the whole raster (known pixels hold 0), or null when refused or cancelled. */
  field: Float64Array | null;
  receipt: SolveReceipt;
};

export const DEFAULT_MAX_UNKNOWNS = 4_000_000;
/**
 * The size of a raster the solver will look at at all, not a memory budget. Measured by the PEWORK-99 review: about
 * 84 bytes per pixel of solver arrays (a 2000 x 2000 raster takes about 336 MB), so a raster at this limit needs about
 * 2.1 GB. A caller that owns a memory ledger (PEWORK-90) must pass its own `maxPixels` derived from what it can reserve.
 */
export const DEFAULT_MAX_PIXELS = 25_000_000;
export const DEFAULT_WORK_BUDGET = 3e8;

const norm2 = (vector: Float64Array, unknown: Uint8Array): number => {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) if (unknown[i]) sum += vector[i]! * vector[i]!;
  return Math.sqrt(sum);
};

const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

/** `||b - A x||_2` over the unknown pixels. */
export function residualNorm(domain: WeightedDomain, x: Float64Array, rhs: Float64Array): number {
  const ax = new Float64Array(x.length);
  applyOperator(domain, x, ax);
  let sum = 0;
  for (let i = 0; i < x.length; i++) {
    if (!domain.unknown[i]) continue;
    const r = rhs[i]! - ax[i]!;
    sum += r * r;
  }
  return Math.sqrt(sum);
}

export function solveWeighted(domain: WeightedDomain, options: SolveOptions): SolveResult {
  const { width, height } = domain;
  const total = width * height;

  // The unknown count is only known after analyzeAnchoring, which allocates per raster pixel, so a raster-size limit
  // has to come first or one unknown on a huge raster is not bounded by anything (PEWORK-325, review of PEWORK-99).
  const maxPixels = finiteOr(options.maxPixels, DEFAULT_MAX_PIXELS);
  // Validate both dimensions and their product before allocating or walking the raster. A NaN dimension makes
  // `total > maxPixels` false, two negative dimensions multiply to a positive count, a fractional one is no raster at all,
  // and a large product can lose precision, so only safe-integer dimensions with a safe-integer product pass (an Infinity
  // dimension is not an integer) (paid and independent reviews of PEWORK-99).
  const admissibleDimensions =
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width >= 0 &&
    height >= 0 &&
    Number.isSafeInteger(total);
  if (!admissibleDimensions || total > maxPixels) {
    return {
      field: null,
      receipt: {
        status: 'refused',
        admitted: false,
        iterations: 0,
        residualNorm: 0,
        relativeResidual: 0,
        unknowns: 0,
        components: 0,
        unanchoredComponents: 0,
        unanchoredPixels: 0,
        reason: admissibleDimensions
          ? `${total} pixels exceed the limit of ${maxPixels}`
          : `${width}x${height} is not an admissible raster size`,
      },
    };
  }
  // An empty raster has no components or unknowns. Avoid row-wise operator loops when only one
  // dimension is zero and the other is very large.
  if (total === 0) {
    return {
      field: new Float64Array(0),
      receipt: {
        status: 'converged',
        admitted: true,
        iterations: 0,
        residualNorm: 0,
        relativeResidual: 0,
        unknowns: 0,
        components: 0,
        unanchoredComponents: 0,
        unanchoredPixels: 0,
      },
    };
  }
  const anchoring = analyzeAnchoring(domain);

  // Pixels of unanchored components become known, with no edge to anything solved: A on the rest is
  // unchanged, because those components have no edge above the floor to any other unknown.
  const unanchoredIds = new Set(anchoring.unanchored);
  const active = new Uint8Array(domain.unknown);
  for (let i = 0; i < total; i++) {
    const id = anchoring.componentOf[i]!;
    if (id !== -1 && unanchoredIds.has(id)) active[i] = 0;
  }
  const system: WeightedDomain = { ...domain, unknown: active };

  let unknowns = 0;
  for (let i = 0; i < total; i++) if (active[i]) unknowns++;

  const base = {
    unknowns,
    components: anchoring.componentCount,
    unanchoredComponents: anchoring.unanchored.length,
    unanchoredPixels: anchoring.unanchoredPixels,
  };
  const receipt = (
    status: SolveStatus,
    iterations: number,
    residual: number,
    rhsNorm: number,
    reason?: string
  ): SolveReceipt => ({
    ...base,
    status,
    admitted: status === 'converged',
    iterations,
    residualNorm: residual,
    relativeResidual: rhsNorm > 0 ? residual / rhsNorm : 0,
    ...(reason ? { reason } : {}),
  });

  const maxUnknowns = finiteOr(options.maxUnknowns, DEFAULT_MAX_UNKNOWNS);
  if (unknowns > maxUnknowns) {
    return {
      field: null,
      receipt: receipt('refused', 0, 0, 0, `${unknowns} unknowns exceed the limit of ${maxUnknowns}`),
    };
  }

  const fallback = Number.isFinite(options.fallback) ? options.fallback! : 0;
  const x = new Float64Array(total);
  if (options.initial) for (let i = 0; i < total; i++) if (active[i]) x[i] = options.initial[i] ?? 0;
  const fillFallback = () => {
    for (let i = 0; i < total; i++) if (domain.unknown[i] && !active[i]) x[i] = fallback;
  };

  const rhs = assembleRhs(system, options.boundary, options.anchor);
  const rhsNorm = norm2(rhs, active);
  // A squared norm that overflows makes the tolerance Infinity, and the first convergence check then admits a NaN
  // residual with the field still 0. Finite input this large cannot be solved to a checkable tolerance: refuse it.
  if (!Number.isFinite(rhsNorm)) {
    return {
      field: null,
      receipt: receipt(
        'refused',
        0,
        0,
        0,
        'the right-hand side norm is not finite (input magnitude overflows when squared)'
      ),
    };
  }
  const absoluteTolerance = finiteOr(options.absoluteTolerance, 1e-12);
  const tolerance = Math.max(absoluteTolerance, finiteOr(options.relativeTolerance, 1e-9) * rhsNorm);

  const diag = diagonal(system);
  const ax = new Float64Array(total);
  const r = new Float64Array(total);
  applyOperator(system, x, ax);
  for (let i = 0; i < total; i++) r[i] = active[i] ? rhs[i]! - ax[i]! : 0;

  const finish = (status: SolveStatus, iterations: number, reason?: string): SolveResult => {
    fillFallback();
    const finalStatus = status === 'converged' && anchoring.unanchored.length > 0 ? 'unanchored' : status;
    return {
      field: x,
      receipt: receipt(
        finalStatus,
        iterations,
        unknowns > 0 ? residualNorm(system, x, rhs) : 0,
        rhsNorm,
        finalStatus === 'unanchored'
          ? `${anchoring.unanchored.length} component(s) had no boundary or screening and were set to the fallback`
          : reason
      ),
    };
  };

  if (unknowns === 0 || norm2(r, active) <= tolerance) return finish('converged', 0);

  const maxIterations = Math.max(1, Math.floor(finiteOr(options.maxIterations, 10 * Math.sqrt(unknowns) + 200)));
  const budgetIterations = Math.max(1, Math.floor(finiteOr(options.workBudget, DEFAULT_WORK_BUDGET) / unknowns));
  const cap = Math.min(maxIterations, budgetIterations);
  const interval = Math.max(1, Math.floor(finiteOr(options.cancelCheckInterval, 16)));

  const z = new Float64Array(total);
  const p = new Float64Array(total);
  const q = new Float64Array(total);
  let rz = 0;
  for (let i = 0; i < total; i++) {
    if (!active[i]) continue;
    z[i] = r[i]! / diag[i]!;
    p[i] = z[i]!;
    rz += r[i]! * z[i]!;
  }

  let iterations = 0;
  while (iterations < cap) {
    if (options.shouldCancel && iterations % interval === 0 && options.shouldCancel()) {
      return { field: null, receipt: receipt('cancelled', iterations, 0, rhsNorm, 'cancelled by the caller') };
    }
    applyOperator(system, p, q);
    let pq = 0;
    for (let i = 0; i < total; i++) if (active[i]) pq += p[i]! * q[i]!;
    if (!(pq > 0)) break;
    const alpha = rz / pq;
    let rr = 0;
    for (let i = 0; i < total; i++) {
      if (!active[i]) continue;
      x[i] += alpha * p[i]!;
      r[i] -= alpha * q[i]!;
      rr += r[i]! * r[i]!;
    }
    iterations++;
    if (Math.sqrt(rr) <= tolerance) break;
    let rzNext = 0;
    for (let i = 0; i < total; i++) {
      if (!active[i]) continue;
      z[i] = r[i]! / diag[i]!;
      rzNext += r[i]! * z[i]!;
    }
    const beta = rzNext / rz;
    rz = rzNext;
    for (let i = 0; i < total; i++) if (active[i]) p[i] = z[i]! + beta * p[i]!;
  }

  // The gate uses the true residual of the final iterate, not the recurrence that got us here.
  const truth = residualNorm(system, x, rhs);
  // Finite input can still overflow inside the iteration (a tiny conductance against a huge boundary): a NaN field must
  // never leave this function as a result, whatever the status says (PEWORK-325, review of PEWORK-99).
  let finiteField = Number.isFinite(truth);
  for (let i = 0; finiteField && i < total; i++) if (active[i] && !Number.isFinite(x[i])) finiteField = false;
  if (!finiteField) {
    return {
      field: null,
      receipt: receipt(
        'refused',
        iterations,
        0,
        rhsNorm,
        'the solve produced a non-finite value (input magnitude overflowed)'
      ),
    };
  }
  if (truth <= tolerance) return finish('converged', iterations);
  return finish(
    'nonconverged',
    iterations,
    `stopped at ${iterations} iterations (cap ${cap}) with residual ${truth.toExponential(2)} above ${tolerance.toExponential(2)}`
  );
}
