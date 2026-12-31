/**
 * PEWORK-1393: valid input gives what the module gave before the work bounds, the signal and the invalid-pixel count, to the bit for
 * the rendered bytes and to the solver's own accuracy for the fit. The values below were recorded by the module as it was before those changes
 * (the parent of the first commit of the card's bounds work) from the seeded inputs that the two generators here make, 40 renders
 * and 14 fits. The fits end after 0 to 60 iterations, converged and not, with weights, short lines, a ridge and iteration limits.
 *
 * The rendered bytes are exact on every platform. The fit is an iterative least-squares solve whose answers move with the last bit of
 * the trigonometry it calls, and that last bit differs between builds of the maths library: on hosted Linux the recorded fits came out
 * 3e-9 to 7e-9 away in the parameters, some after two fewer or four more iterations, and one fit held at the iteration limit 7e-6 away.
 * Emulating one-unit noise in `sin`, `cos`, `tan`, `atan`, `atan2`, `pow`, `exp`, `log` and `hypot` over six seeds reproduced that spread
 * (parameters up to 4e-8, 1e-5 for the fit held at the limit, iteration counts up to 12 apart), so the fits are compared to a bound 25 times the
 * first (1e-6) and 9 times the second (1e-4), and the iteration count is compared exactly only where the limit sets it, not the solver.
 */
import { describe, expect, it } from 'vitest';

import {
  renderWideAngleCorrected,
  solveWideAngleCorrection,
  sourcePointForOutput,
  type LineConstraint,
  type WideAngleGeometry,
  type WideAngleParams,
} from '../wide-angle-correction.ts';

function seeded(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over the bytes, as eight hex digits. */
function fnv(bytes: ArrayLike<number>): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ (bytes[i] ?? 0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

type RenderInput = {
  source: ImageData;
  params: WideAngleParams;
  fit: { principal?: { x: number; y: number }; focal?: number };
};

/** Sources of 1 to 40 pixels a side with partly transparent texels, strengths over the solver's range, some off-centre fits. */
function renderInput(seed: number): RenderInput {
  const rnd = seeded(seed);
  const width = 1 + Math.floor(rnd() * 40);
  const height = 1 + Math.floor(rnd() * 40);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++)
    data.set([rnd() * 256, rnd() * 256, rnd() * 256, rnd() < 0.25 ? rnd() * 256 : 255], i * 4);
  const params = { k1: (rnd() * 2 - 1) * 0.6, blend: rnd() < 0.2 ? 0 : rnd() };
  const fit: RenderInput['fit'] = {};
  if (rnd() < 0.3) fit.focal = 0.4 + rnd() * 2;
  if (rnd() < 0.3) fit.principal = { x: rnd() * width, y: rnd() * height };
  return { source: { data, width, height, colorSpace: 'srgb' } as ImageData, params, fit };
}

type SolveInput = {
  geometry: WideAngleGeometry;
  constraints: LineConstraint[];
  options: { maxIterations?: number; ridge?: number };
};

/** Lines through a lens of random strength, with noise, a few junk lines and options. */
function solveInput(seed: number): SolveInput {
  const rnd = seeded(seed);
  const width = 200 + Math.floor(rnd() * 3000);
  const height = 150 + Math.floor(rnd() * 2000);
  const geometry: WideAngleGeometry = { width, height };
  const f = Math.hypot(width, height) / 2;
  const truth = { k1: (rnd() * 2 - 1) * 0.4, blend: rnd() };
  const noise = [0, 0, 0.3, 2][Math.floor(rnd() * 4)]!;
  const constraints: LineConstraint[] = [];
  const count = 3 + Math.floor(rnd() * 8);
  for (let i = 0; i < count; i++) {
    const kind = (['horizontal', 'vertical', 'straight'] as const)[Math.floor(rnd() * 3)]!;
    const offset = (rnd() * 2 - 1) * 0.7;
    const half = 0.2 + rnd() * 0.6;
    const n = 2 + Math.floor(rnd() * 12);
    const points = Array.from({ length: n }, (_, k) => {
      const t = n === 1 ? 0 : -half + (2 * half * k) / (n - 1);
      const scene =
        kind === 'horizontal'
          ? { x: width / 2 + t * f, y: height / 2 + offset * f }
          : kind === 'vertical'
            ? { x: width / 2 + offset * f, y: height / 2 + t * f }
            : { x: width / 2 + t * f, y: height / 2 + (t * 0.5 + offset * 0.4) * f };
      const source = sourcePointForOutput(truth, geometry, scene);
      return { x: source.x + (rnd() * 2 - 1) * noise, y: source.y + (rnd() * 2 - 1) * noise };
    });
    constraints.push({ kind, points, ...(rnd() < 0.2 ? { weight: [0, 0.5, 4][Math.floor(rnd() * 3)]! } : {}) });
  }
  if (rnd() < 0.2) constraints.push({ kind: 'straight', points: [{ x: 1, y: 1 }] });
  const options: SolveInput['options'] = {};
  if (rnd() < 0.3) options.maxIterations = [0, 1, 5, 60][Math.floor(rnd() * 4)]!;
  if (rnd() < 0.2) options.ridge = [0, 1e-9, 1e-3][Math.floor(rnd() * 3)]!;
  return { geometry, constraints, options };
}

// recorded by the module before the work bounds. Since then a line with weight 0 is no longer measured, which changed the two
// residual figures and the point count of fits 3 and 12, the ones that have such a line; their parameters and status did not move.
const RENDER_HASHES = [
  '7220dad0',
  '5e1b91d8',
  'fcc9efbe',
  'e8f79412',
  '52f94cc1',
  '4acab0ca',
  'f623c7b7',
  '54185862',
  'dbfd5581',
  '752c5bd3',
  '84b7e3e2',
  '1406eb70',
  '6c2d1cb2',
  '3ff26c54',
  '592833b8',
  '6d5f4c50',
  'f3405cb8',
  '23ded990',
  '38ead9dd',
  '09e408e2',
  '9e5e7763',
  '26d23124',
  'a1a6066d',
  '3d74dccd',
  'b8cf6d6b',
  '5068b422',
  '88b973ab',
  '0c3040a8',
  'b739b65d',
  '1053e2f8',
  '671e4b12',
  'aec49f12',
  '9f24de55',
  '6c6d6e4a',
  '88caadc3',
  '57af1175',
  'ea0ce523',
  '6491f213',
  'bfa10af8',
  'd62d830e',
];
const SOLVES: (readonly [number, number, number, number, number, boolean, boolean, number, number] | string)[] = [
  [-0.23612706003182218, 0.6096228392019902, 11.234039129934182, 0.004969113447020401, 10, true, true, 57, 0],
  [0.332898566828481, 0.2754552480213361, 8.687332414761363, 0.02193007616663768, 7, true, true, 19, 1],
  [0.2796006786695636, 0.16355800253281327, 13.631494435687989, 0.008352435953000508, 12, true, true, 71, 0],
  [-0.41519007923681306, 0.05603140631971705, 3.1944212609875122, 1.3008120702284303, 9, true, true, 74, 0],
  [-0.2028282818774986, 0.7000238055883473, 6.162152338877442, 0.005135756618092433, 5, true, true, 51, 0],
  [-0.2751357213638251, 0.3248564064473179, 6.315862730477929, 0.19854905628454428, 11, true, true, 35, 0],
  [0.3140137793588258, 0.17314785759907225, 7.215010388249927, 0.12124561983651153, 8, true, true, 32, 1],
  [0.3546502852609614, 0.1487733110634351, 8.734944325868796, 0.03134839027045265, 11, true, true, 48, 0],
  [-0.2392497235844843, 0.6343147004547095, 8.546424963052111, 0.18095652645566834, 8, true, true, 62, 0],
  [-0.371097175498546, 0.4922034701739383, 11.422183526904544, 0.000982660041209893, 11, true, true, 55, 0],
  [0.19118893832887893, 0, 0.5888772426219508, 0.0010624280361319174, 60, false, true, 56, 0],
  [0.2432145508355589, 0.20011717682498506, 5.2448197003653885, 0.2329132721537702, 1, false, true, 43, 0],
  [-0.29362721887499843, 0.03905537247428254, 10.10546342440235, 0.2031587389841996, 5, true, true, 54, 0],
  [0.425274337444372, 0.9316108911776062, 2.149320566001938, 0.918490014783122, 10, true, true, 49, 1],
];

/** The solver's default iteration limit (see `maxIterations` in the module). */
const DEFAULT_MAX_ITERATIONS = 60;
/** The most steps a fit may stop away from the recorded count: the measured spread under library noise was 12. */
const ITERATION_SPREAD = 15;
/** A fit cut off at or below this many steps has not travelled far enough for library noise to move it. */
const FEW_STEPS = 5;
/** How far a fit that stopped by itself may land from the recorded one: about 25 times the largest spread measured. */
const STOPPED_BOUND = 1e-6;
/** The same for a fit held at its iteration limit: about 9 times the largest spread measured. */
const HELD_AT_LIMIT_BOUND = 1e-4;

describe('valid input still gives what it gave before the work bounds (PEWORK-1393)', () => {
  it.each(RENDER_HASHES.map((hash, i) => [i + 1, hash] as const))('render %s gives the recorded bytes', (n, hash) => {
    const { source, params, fit } = renderInput(n * 7919);
    const out = renderWideAngleCorrected(source, params, fit);
    expect(fnv(out.data)).toBe(hash);
    expect(out.width).toBe(source.width);
    expect(out.height).toBe(source.height);
  });

  it.each(SOLVES.map((recorded, i) => [i + 1, recorded] as const))(
    'fit %s gives the recorded parameters, residuals and status',
    (n, recorded) => {
      const { geometry, constraints, options } = solveInput(n * 104729);
      const solution = solveWideAngleCorrection(geometry, constraints, options);
      if (typeof recorded === 'string') {
        expect(solution).toEqual({ ok: false, reason: recorded });
        return;
      }
      if (!solution.ok) throw new Error(solution.reason);
      const limit = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
      // A fit that ran into its iteration limit is still on a slope, so the library's last bit moves it further.
      const heldAtLimit = recorded[4] >= limit;
      // Only a fit held after many steps is still travelling along a slope; one cut off after a few has none to amplify.
      const bound = heldAtLimit && limit > FEW_STEPS ? HELD_AT_LIMIT_BOUND : STOPPED_BOUND;
      expect(Math.abs(solution.params.k1 - recorded[0])).toBeLessThanOrEqual(bound);
      expect(Math.abs(solution.params.blend - recorded[1])).toBeLessThanOrEqual(bound);
      // The residual before the fit is a closed form at the identity: no solver, so the tight digits stay.
      expect(solution.rmsBefore).toBeCloseTo(recorded[2], 9);
      expect(Math.abs(solution.rmsAfter - recorded[3])).toBeLessThanOrEqual(bound);
      if (heldAtLimit) expect(solution.iterations).toBe(recorded[4]);
      else {
        expect(solution.iterations).toBeLessThan(limit);
        expect(Math.abs(solution.iterations - recorded[4])).toBeLessThanOrEqual(ITERATION_SPREAD);
      }
      expect(solution.converged).toBe(recorded[5]);
      expect(solution.identifiable).toBe(recorded[6]);
      expect(solution.residualCount).toBe(recorded[7]);
      expect(solution.ignoredConstraints).toBe(recorded[8]);
    }
  );
});
