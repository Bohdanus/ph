import { describe, expect, it } from 'vitest';

import { applyHomography, solveHomography, type Homography } from '../homography.ts';
import {
  IDENTITY_MAT3,
  PanoramaInputError,
  determinantMat3,
  imageOutline,
  multiplyMat3,
  nearestRotation,
  orthonormalityError,
  panoramaMemoryModel,
  pixelToWorldRay,
  projectionToRay,
  rayToProjection,
  relativeAngleDegrees,
  rotationAngleDegrees,
  rotationFromHomography,
  rotationFromYawPitchRoll,
  rotationHomography,
  solvePanoramaLayout,
  transposeMat3,
  worldRayToPixel,
  yawPitchRollDegrees,
  type Intrinsics,
  type Mat3,
  type PairRegistration,
  type PanoramaProjection,
} from '../panorama-layout.ts';

const K: Intrinsics = { focal: 1000, cx: 500, cy: 500 };

const generator = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 0) / 4294967296;
  };
};

const codeOf = (run: () => unknown): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof PanoramaInputError ? error.code : `other:${String(error)}`;
  }
};

const entries = (h: Homography): number[] => [h.a, h.b, h.c, h.d, h.e, h.f, h.g, h.h, h.i];

/** An exact registration between two cameras, as the contract would deliver it for a good pair. */
const exactPair = (
  rotations: readonly Mat3[],
  from: number,
  to: number,
  inliers = 200,
  matches = 250
): PairRegistration => ({
  from,
  to,
  homography: rotationHomography(K, rotations[from]!, rotations[to]!),
  inliers,
  matches,
});

/** The same pair estimated the way a matcher would: four correspondences with noise, solved exactly. */
const noisyPair = (
  rotations: readonly Mat3[],
  from: number,
  to: number,
  noisePx: number,
  rand: () => number
): PairRegistration => {
  const exact = rotationHomography(K, rotations[from]!, rotations[to]!);
  const source = [
    { x: 80, y: 90 },
    { x: 920, y: 110 },
    { x: 100, y: 880 },
    { x: 900, y: 910 },
  ];
  const destination = source.map((p) => {
    const q = applyHomography(exact, p)!;
    return { x: q.x + (rand() - 0.5) * 2 * noisePx, y: q.y + (rand() - 0.5) * 2 * noisePx };
  });
  return { from, to, homography: solveHomography(source, destination)!, inliers: 150, matches: 200 };
};

const yaws = (...degrees: number[]): number[][] => degrees.map((d) => rotationFromYawPitchRoll(d, 0, 0));

/** Truth relative to image `root`: `R_i R_root^T`, which is what a layout reports. */
const relativeToRoot = (rotations: readonly Mat3[], root: number): number[][] =>
  rotations.map((r) => multiplyMat3(r, transposeMat3(rotations[root]!)));

const worstAngle = (found: readonly Mat3[], truth: readonly Mat3[]): number =>
  Math.max(...found.map((r, i) => relativeAngleDegrees(r, truth[i]!)));

describe('rotation helpers', () => {
  it('multiply, transpose and determinant are the usual ones', () => {
    const a = [1, 2, 3, 4, 5, 6, 7, 8, 10];
    expect(determinantMat3(a)).toBe(-3);
    expect(multiplyMat3(a, IDENTITY_MAT3)).toEqual(a);
    expect(transposeMat3(a)).toEqual([1, 4, 7, 2, 5, 8, 3, 6, 10]);
    expect(multiplyMat3([0, 1, 0, 0, 0, 1, 1, 0, 0], [1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual([4, 5, 6, 7, 8, 9, 1, 2, 3]);
  });

  it('yaw, pitch and roll build a rotation and come back out of it', () => {
    const rand = generator(4);
    for (let n = 0; n < 50; n++) {
      const yaw = (rand() - 0.5) * 300;
      const pitch = (rand() - 0.5) * 160;
      const roll = (rand() - 0.5) * 300;
      const r = rotationFromYawPitchRoll(yaw, pitch, roll);
      expect(determinantMat3(r)).toBeCloseTo(1, 12);
      expect(orthonormalityError(r)).toBeLessThan(1e-14);
      const back = yawPitchRollDegrees(r);
      expect(back.yaw).toBeCloseTo(yaw, 9);
      expect(back.pitch).toBeCloseTo(pitch, 9);
      expect(back.roll).toBeCloseTo(roll, 9);
    }
    // A pure yaw is the standard rotation about the vertical axis.
    const r = rotationFromYawPitchRoll(90, 0, 0);
    expect(r.map((v) => Math.round(v) + 0)).toEqual([0, 0, 1, 0, 1, 0, -1, 0, 0]);
  });

  it('the angle of a rotation is exact, also for angles far too small for an arccosine', () => {
    expect(rotationAngleDegrees(IDENTITY_MAT3)).toBe(0);
    expect(rotationAngleDegrees(rotationFromYawPitchRoll(37, 0, 0))).toBeCloseTo(37, 12);
    expect(rotationAngleDegrees(rotationFromYawPitchRoll(179, 0, 0))).toBeCloseTo(179, 10);
    expect(rotationAngleDegrees(rotationFromYawPitchRoll(1e-7, 0, 0))).toBeCloseTo(1e-7, 15);
    expect(rotationAngleDegrees(rotationFromYawPitchRoll(0, 20, 0))).toBeCloseTo(20, 12);
    expect(rotationAngleDegrees(rotationFromYawPitchRoll(0, 0, 33))).toBeCloseTo(33, 12);
    const a = rotationFromYawPitchRoll(10, 5, 2);
    const b = rotationFromYawPitchRoll(13, 5, 2);
    expect(relativeAngleDegrees(a, b)).toBeGreaterThan(2);
    expect(relativeAngleDegrees(a, a)).toBeLessThan(1e-12);
    expect(relativeAngleDegrees(a, b)).toBeCloseTo(relativeAngleDegrees(b, a), 12);
  });

  it('orthonormalityError is 0 for a rotation and the size of the scale error otherwise', () => {
    expect(orthonormalityError(IDENTITY_MAT3)).toBe(0);
    expect(orthonormalityError(IDENTITY_MAT3.map((v) => v / 1.0397725694655746))).toBeCloseTo(0.0750393, 6);
    expect(orthonormalityError([1, 0, 0, 0, 1, 0, 0, 0, 3])).toBe(8);
    expect(orthonormalityError([1, 0, 0, 0, 1, 0, 0.3, 0, 1])).toBeCloseTo(0.3, 12);
  });

  it('nearestRotation returns a rotation, leaves one alone, and refuses a reflection or a singular matrix', () => {
    const r = rotationFromYawPitchRoll(25, 10, -5);
    const same = nearestRotation(r)!;
    expect(relativeAngleDegrees(same, r)).toBeLessThan(1e-9);
    const scaled = nearestRotation(r.map((v) => v * 7))!;
    expect(relativeAngleDegrees(scaled, r)).toBeLessThan(1e-9);
    const rand = generator(6);
    const noisy = r.map((v) => v + (rand() - 0.5) * 0.02);
    const fixed = nearestRotation(noisy)!;
    expect(orthonormalityError(fixed)).toBeLessThan(1e-12);
    expect(determinantMat3(fixed)).toBeCloseTo(1, 12);
    expect(relativeAngleDegrees(fixed, r)).toBeLessThan(1.5);
    expect(nearestRotation([1, 0, 0, 0, 1, 0, 0, 0, -1])).toBeNull();
    expect(nearestRotation([1, 2, 3, 2, 4, 6, 1, 1, 1])).toBeNull();
    expect(nearestRotation([Number.NaN, 0, 0, 0, 1, 0, 0, 0, 1])).toBeNull();
  });
});

describe('the homography of a rotating camera', () => {
  it('the ticket vector: yaw 5 degrees with K = [[1000, 0, 500], [0, 1000, 500], [0, 0, 1]]', () => {
    const h = rotationHomography(K, IDENTITY_MAT3, rotationFromYawPitchRoll(5, 0, 0));
    const want = [0.952617, 0, 108.944678, -0.043578, 1, 19.886285, -0.000087, 0, 1.039773];
    entries(h).forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 5));
    expect(applyHomography(h, { x: 500, y: 500 })!.x).toBeCloseTo(587.4887, 4);
    expect(applyHomography(h, { x: 500, y: 500 })!.y).toBeCloseTo(500, 9);
    expect(applyHomography(h, { x: 0, y: 0 })!.x).toBeCloseTo(104.7774, 4);
    expect(applyHomography(h, { x: 0, y: 0 })!.y).toBeCloseTo(19.1256, 4);
  });

  it('recovering H from four correspondences with H33 = 1 and extracting the yaw needs the determinant division', () => {
    const h = rotationHomography(K, IDENTITY_MAT3, rotationFromYawPitchRoll(5, 0, 0));
    const source = [
      { x: 0, y: 0 },
      { x: 1000, y: 0 },
      { x: 0, y: 1000 },
      { x: 1000, y: 1000 },
    ];
    const solved = solveHomography(
      source,
      source.map((p) => applyHomography(h, p)!)
    )!;
    expect(solved.i).toBe(1);
    // Without the division the matrix is off orthonormal by 0.075, as the ticket says.
    const raw = [1 / 1000, 0, -0.5, 0, 1 / 1000, -0.5, 0, 0, 1];
    const rawM = multiplyMat3(raw, multiplyMat3(entries(solved), [1000, 0, 500, 0, 1000, 500, 0, 0, 1]));
    expect(orthonormalityError(rawM)).toBeCloseTo(0.075, 3);
    const found = rotationFromHomography(solved, K)!;
    expect(found.scale).toBeCloseTo(0.96175, 5);
    expect(found.orthonormalityError).toBeLessThan(1e-12);
    const angles = yawPitchRollDegrees(found.rotation);
    expect(angles.yaw).toBeCloseTo(5, 9);
    expect(angles.pitch).toBeCloseTo(0, 9);
    expect(angles.roll).toBeCloseTo(0, 9);
  });

  it('any scale of the homography, negative ones included, gives the same rotation', () => {
    const truth = rotationFromYawPitchRoll(12, -4, 3);
    const h = rotationHomography(K, IDENTITY_MAT3, truth);
    for (const scale of [1, 7.5, 0.001, -1, -3.25]) {
      const m = entries(h).map((v) => v * scale);
      const scaled: Homography = {
        a: m[0]!,
        b: m[1]!,
        c: m[2]!,
        d: m[3]!,
        e: m[4]!,
        f: m[5]!,
        g: m[6]!,
        h: m[7]!,
        i: m[8]!,
      };
      const found = rotationFromHomography(scaled, K)!;
      expect(relativeAngleDegrees(found.rotation, truth)).toBeLessThan(1e-9);
      expect(found.orthonormalityError).toBeLessThan(1e-9);
      expect(found.scale).toBeCloseTo(Math.cbrt(scale ** 3), 12);
    }
  });

  it('composes: a -> b then b -> c is a -> c', () => {
    const [a, b, c] = [
      rotationFromYawPitchRoll(0, 0, 0),
      rotationFromYawPitchRoll(20, 3, 1),
      rotationFromYawPitchRoll(41, -2, 2),
    ];
    const ab = rotationFromHomography(rotationHomography(K, a, b), K)!.rotation;
    const bc = rotationFromHomography(rotationHomography(K, b, c), K)!.rotation;
    const ac = rotationFromHomography(rotationHomography(K, a, c), K)!.rotation;
    expect(relativeAngleDegrees(multiplyMat3(bc, ab), ac)).toBeLessThan(1e-9);
  });

  it('refuses what is not a rotation: a translation, a singular matrix, an overflow', () => {
    const translation: Homography = { a: 1, b: 0, c: 200, d: 0, e: 1, f: 0, g: 0, h: 0, i: 1 };
    const result = rotationFromHomography(translation, K)!;
    expect(result.orthonormalityError).toBeCloseTo(0.2, 9);
    expect(rotationFromHomography({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0, i: 0 }, K)).toBeNull();
    expect(rotationFromHomography({ a: 1, b: 2, c: 3, d: 2, e: 4, f: 6, g: 1, h: 1, i: 1 }, K)).toBeNull();
    expect(rotationFromHomography({ a: Number.NaN, b: 0, c: 0, d: 0, e: 1, f: 0, g: 0, h: 0, i: 1 }, K)).toBeNull();
  });

  it('refuses intrinsics that are not a camera', () => {
    const h = rotationHomography(K, IDENTITY_MAT3, IDENTITY_MAT3);
    for (const bad of [
      { focal: 0, cx: 500, cy: 500 },
      { focal: -1, cx: 500, cy: 500 },
      { focal: Infinity, cx: 500, cy: 500 },
      { focal: 1000, cx: 0, cy: 500 },
      { focal: 1000, cx: 500, cy: -2 },
      { focal: Number.NaN, cx: 500, cy: 500 },
    ]) {
      expect(codeOf(() => rotationFromHomography(h, bad))).toBe('intrinsics');
      expect(codeOf(() => rotationHomography(bad, IDENTITY_MAT3, IDENTITY_MAT3))).toBe('intrinsics');
    }
  });
});

describe('layout on a synthetic scene of known rotations', () => {
  const truth = [0, 1, 2, 3, 4, 5].map((i) => rotationFromYawPitchRoll(11 * i, (i % 2) * 1.5, 0.4 * i));
  const pairs = (): PairRegistration[] => {
    const out: PairRegistration[] = [];
    for (let i = 0; i + 1 < truth.length; i++)
      out.push(i % 2 === 0 ? exactPair(truth, i, i + 1) : exactPair(truth, i + 1, i));
    for (let i = 0; i + 2 < truth.length; i += 2) out.push(exactPair(truth, i, i + 2, 80, 160));
    return out;
  };

  it('recovers every rotation relative to the root, to rounding, with no residual', () => {
    const layout = solvePanoramaLayout(6, pairs(), K);
    expect(layout.status).toBe('ok');
    expect(layout.refusals).toEqual([]);
    expect(layout.components).toEqual([[0, 1, 2, 3, 4, 5]]);
    expect(layout.roots).toEqual([0]);
    expect(worstAngle(layout.rotations, relativeToRoot(truth, 0))).toBeLessThan(1e-9);
    expect(layout.rotations[0]).toEqual(Array.from(IDENTITY_MAT3));
    expect(layout.residual.rmsPx).toBeLessThan(1e-6);
    expect(layout.residual.maxPx).toBeLessThan(1e-5);
    expect(layout.acceptedPairs).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(layout.rejectedPairs).toEqual([]);
    expect(layout.residual.perPairDegrees.map((p) => p.pair)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(Math.max(...layout.residual.perPairDegrees.map((p) => p.degrees))).toBeLessThan(1e-9);
  });

  it('with four-point estimates carrying 0.3 px of noise it stays within 0.1 degrees and 1 px', () => {
    const rand = generator(12);
    const noisy: PairRegistration[] = [];
    for (let i = 0; i + 1 < truth.length; i++) noisy.push(noisyPair(truth, i, i + 1, 0.3, rand));
    for (let i = 0; i + 2 < truth.length; i += 2) noisy.push(noisyPair(truth, i, i + 2, 0.3, rand));
    const layout = solvePanoramaLayout(6, noisy, K);
    expect(layout.status).toBe('ok');
    const error = worstAngle(layout.rotations, relativeToRoot(truth, 0));
    expect(error).toBeLessThan(0.1);
    expect(error).toBeGreaterThan(1e-5); // the noise is really there
    expect(layout.residual.rmsPx).toBeLessThan(1);
  });

  it('is a function of the evidence: the order of the pairs changes nothing, bit for bit', () => {
    const base = solvePanoramaLayout(6, pairs(), K);
    const rand = generator(3);
    for (let n = 0; n < 10; n++) {
      const shuffled = pairs()
        .map((p) => ({ p, k: rand() }))
        .sort((x, y) => x.k - y.k)
        .map((x) => x.p);
      const again = solvePanoramaLayout(6, shuffled, K);
      expect(again.rotations).toEqual(base.rotations);
      expect(again.components).toEqual(base.components);
      expect(again.status).toBe(base.status);
      expect(again.residual.rmsPx).toBe(base.residual.rmsPx);
    }
  });

  it('is a function of the evidence: renumbering the images gives the same relative rotations', () => {
    const permutation = [3, 5, 0, 4, 1, 2]; // old index -> new index
    const relabelled = pairs().map((p) => ({ ...p, from: permutation[p.from]!, to: permutation[p.to]! }));
    const base = solvePanoramaLayout(6, pairs(), K);
    const other = solvePanoramaLayout(6, relabelled, K);
    expect(other.status).toBe('ok');
    expect(other.roots).toEqual([0]);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        const was = multiplyMat3(base.rotations[j]!, transposeMat3(base.rotations[i]!));
        const now = multiplyMat3(other.rotations[permutation[j]!]!, transposeMat3(other.rotations[permutation[i]!]!));
        expect(relativeAngleDegrees(was, now)).toBeLessThan(1e-8);
      }
    }
  });

  it('a pair given in either direction is the same pair', () => {
    const forward = solvePanoramaLayout(2, [exactPair(truth, 0, 1)], K);
    const backward = solvePanoramaLayout(2, [exactPair(truth, 1, 0)], K);
    expect(worstAngle(backward.rotations, forward.rotations)).toBeLessThan(1e-9);
    expect(relativeAngleDegrees(forward.rotations[1]!, relativeToRoot(truth, 0)[1]!)).toBeLessThan(1e-9);
  });

  it('one image is a layout of its own', () => {
    const layout = solvePanoramaLayout(1, [], K);
    expect(layout).toMatchObject({ status: 'ok', components: [[0]], roots: [0], refusals: [] });
    expect(layout.residual).toEqual({ rmsPx: 0, maxPx: 0, perPairDegrees: [] });
  });
});

describe('three views: A overlaps B, B overlaps C, A does not overlap C', () => {
  const truth = yaws(0, 30, 60);
  const ab = () => exactPair(truth, 0, 1);
  const bc = () => exactPair(truth, 1, 2);

  it('still gives one consistent layout, in any order', () => {
    for (const order of [
      [ab(), bc()],
      [bc(), ab()],
    ]) {
      const layout = solvePanoramaLayout(3, order, K);
      expect(layout.status).toBe('ok');
      expect(layout.components).toEqual([[0, 1, 2]]);
      expect(relativeAngleDegrees(layout.rotations[2]!, truth[2]!)).toBeLessThan(1e-9);
      expect(rotationAngleDegrees(layout.rotations[2]!)).toBeCloseTo(60, 9);
    }
  });

  it('without the B-C pair, C is reported disconnected and not placed', () => {
    const layout = solvePanoramaLayout(3, [ab()], K);
    expect(layout.status).toBe('refused');
    expect(layout.refusals.map((r) => r.code)).toEqual(['disconnected']);
    expect(layout.refusals[0]!.detail).toContain('[0,1] [2]');
    expect(layout.components).toEqual([[0, 1], [2]]);
    expect(layout.roots).toEqual([0, 2]);
    // C keeps the identity of its own component; it is not given a position in the other one.
    expect(layout.rotations[2]).toEqual(Array.from(IDENTITY_MAT3));
  });

  it('the caller may ask for the components separately instead of a refusal', () => {
    const layout = solvePanoramaLayout(3, [ab()], K, { allowDisconnected: true });
    expect(layout.status).toBe('ok');
    expect(layout.refusals).toEqual([]);
    expect(layout.components).toEqual([[0, 1], [2]]);
    expect(rotationAngleDegrees(layout.rotations[1]!)).toBeCloseTo(30, 9);
  });

  it('components are ordered largest first, then by first image', () => {
    const t = yaws(0, 20, 40, 60, 80, 100);
    const layout = solvePanoramaLayout(6, [exactPair(t, 4, 5), exactPair(t, 1, 2), exactPair(t, 2, 3)], K, {
      allowDisconnected: true,
    });
    expect(layout.components).toEqual([[1, 2, 3], [4, 5], [0]]);
    expect(layout.roots).toEqual([1, 4, 0]);
    expect(rotationAngleDegrees(layout.rotations[3]!)).toBeCloseTo(40, 9);
    expect(rotationAngleDegrees(layout.rotations[5]!)).toBeCloseTo(20, 9);
  });

  it('no usable pair at all is its own refusal', () => {
    const layout = solvePanoramaLayout(3, [], K);
    expect(layout.status).toBe('refused');
    expect(layout.refusals.map((r) => r.code)).toEqual(['no-usable-pairs']);
    expect(layout.components).toEqual([[0], [1], [2]]);
    const weak = solvePanoramaLayout(2, [exactPair(truth, 0, 1, 3)], K);
    expect(weak.refusals.map((r) => r.code)).toEqual(['no-usable-pairs']);
    expect(weak.rejectedPairs).toEqual([{ pair: 0, from: 0, to: 1, reason: 'too-few-inliers' }]);
  });
});

describe('a loop that does not close', () => {
  /** Relative rotations measured with a bias: each pair is a perfectly good homography on its own. */
  const loop = (ab: number, bc: number, ac: number): PairRegistration[] => {
    const relative = (yaw: number) => rotationHomography(K, IDENTITY_MAT3, rotationFromYawPitchRoll(yaw, 0, 0));
    return [
      { from: 0, to: 1, homography: relative(ab), inliers: 200, matches: 250 },
      { from: 1, to: 2, homography: relative(bc), inliers: 200, matches: 250 },
      { from: 0, to: 2, homography: relative(ac), inliers: 200, matches: 250 },
    ];
  };

  it('closing loop: 10 + 10 = 20 passes with no residual', () => {
    const layout = solvePanoramaLayout(3, loop(10, 10, 20), K);
    expect(layout.status).toBe('ok');
    expect(layout.residual.rmsPx).toBeLessThan(1e-6);
  });

  it('every pair passes alone, but a 3 degree bias around the loop is refused on the aggregate residual', () => {
    const layout = solvePanoramaLayout(3, loop(13, 13, 23), K);
    // Each pair is accepted on its own evidence: they are all valid rotations with plenty of inliers.
    expect(layout.rejectedPairs).toEqual([]);
    expect(layout.acceptedPairs).toEqual([0, 1, 2]);
    expect(layout.status).toBe('refused');
    expect(layout.refusals.map((r) => r.code)).toEqual(['loop-inconsistent']);
    expect(layout.refusals[0]!.detail).toContain('px');
    expect(layout.residual.rmsPx).toBeGreaterThan(2);
    expect(layout.residual.rmsPx).toBeLessThan(40);
    expect(layout.residual.maxPx).toBeGreaterThanOrEqual(layout.residual.rmsPx);
    // The disagreement is shared: no edge carries all of the 3 degrees.
    const worst = Math.max(...layout.residual.perPairDegrees.map((p) => p.degrees));
    expect(worst).toBeGreaterThan(0.5);
    expect(worst).toBeLessThan(1.5);
  });

  it('the threshold is declared, not fixed', () => {
    const biased = loop(13, 13, 23);
    expect(solvePanoramaLayout(3, biased, K, { maxRmsReprojectionPx: 100 }).status).toBe('ok');
    expect(solvePanoramaLayout(3, biased, K, { maxRmsReprojectionPx: 0.01 }).status).toBe('refused');
    expect(solvePanoramaLayout(3, loop(10.01, 10, 20), K, { maxRmsReprojectionPx: 2 }).status).toBe('ok');
  });

  it('spreading the error over the loop beats leaving it on the pair the tree did not use', () => {
    const biased = loop(13, 13, 23);
    const treeOnly = solvePanoramaLayout(3, biased, K, { refineIterations: 0 });
    const spread = solvePanoramaLayout(3, biased, K);
    expect(spread.residual.rmsPx).toBeLessThan(treeOnly.residual.rmsPx);
    expect(Math.max(...spread.residual.perPairDegrees.map((p) => p.degrees))).toBeLessThan(
      Math.max(...treeOnly.residual.perPairDegrees.map((p) => p.degrees))
    );
    // Tree only: the pair not in the tree carries the whole 3 degrees.
    expect(Math.max(...treeOnly.residual.perPairDegrees.map((p) => p.degrees))).toBeCloseTo(3, 6);
  });

  it('the pair with more evidence moves less: the tree follows the inliers, and so does the spreading', () => {
    const pairs = loop(10, 10, 23);
    pairs[2] = { ...pairs[2]!, inliers: 20, matches: 25 };
    const treeOnly = solvePanoramaLayout(3, pairs, K, { refineIterations: 0 });
    // The tree takes the two strong pairs, so C is placed exactly by them.
    expect(rotationAngleDegrees(treeOnly.rotations[2]!)).toBeCloseTo(20, 9);
    const spread = solvePanoramaLayout(3, pairs, K);
    const error = relativeAngleDegrees(spread.rotations[2]!, rotationFromYawPitchRoll(20, 0, 0));
    expect(error).toBeGreaterThan(0.05);
    expect(error).toBeLessThan(0.5); // a tenth of the weight takes about a tenth of the 3 degrees
  });
});

describe('pairs refused on their own evidence', () => {
  const t = yaws(0, 25, 50, 75);
  const rejects = (pair: PairRegistration, options = {}) =>
    solvePanoramaLayout(2, [pair], K, options).rejectedPairs.map((r) => r.reason);

  it('too few inliers, at the default and at a declared minimum', () => {
    expect(rejects(exactPair(t, 0, 1, 11, 20))).toEqual(['too-few-inliers']);
    expect(rejects(exactPair(t, 0, 1, 12, 20))).toEqual([]);
    expect(rejects(exactPair(t, 0, 1, 40, 100), { minInliers: 41 })).toEqual(['too-few-inliers']);
    expect(rejects(exactPair(t, 0, 1, 40, 100), { minInliers: 40 })).toEqual([]);
  });

  it('a low inlier ratio, only when the matches are given', () => {
    expect(rejects(exactPair(t, 0, 1, 40, 400))).toEqual(['low-inlier-ratio']);
    expect(rejects(exactPair(t, 0, 1, 120, 400))).toEqual([]);
    expect(rejects({ ...exactPair(t, 0, 1, 40), matches: undefined })).toEqual([]);
    expect(rejects(exactPair(t, 0, 1, 40, 100), { minInlierRatio: 0.5 })).toEqual(['low-inlier-ratio']);
    expect(rejects(exactPair(t, 0, 1, 50, 100), { minInlierRatio: 0.5 })).toEqual([]);
    expect(rejects(exactPair(t, 0, 1, 40, 0))).toEqual(['low-inlier-ratio']);
  });

  it('a pair that is not a rotation: parallax or a translation of the image', () => {
    const translation: Homography = { a: 1, b: 0, c: 200, d: 0, e: 1, f: 0, g: 0, h: 0, i: 1 };
    expect(rejects({ from: 0, to: 1, homography: translation, inliers: 100, matches: 120 })).toEqual([
      'not-a-rotation',
    ]);
    expect(
      rejects({ from: 0, to: 1, homography: translation, inliers: 100, matches: 120 }, { maxOrthonormalityError: 0.25 })
    ).toEqual([]);
    const scaled: Homography = { a: 1.3, b: 0, c: 0, d: 0, e: 1.3, f: 0, g: 0, h: 0, i: 1 };
    expect(rejects({ from: 0, to: 1, homography: scaled, inliers: 100, matches: 120 })).toEqual(['not-a-rotation']);
  });

  it('a degenerate or non-finite homography', () => {
    const flat: Homography = { a: 1, b: 2, c: 3, d: 2, e: 4, f: 6, g: 1, h: 1, i: 1 };
    expect(rejects({ from: 0, to: 1, homography: flat, inliers: 100 })).toEqual(['degenerate-homography']);
    const nan: Homography = { ...rotationHomography(K, t[0]!, t[1]!), c: Number.NaN };
    expect(rejects({ from: 0, to: 1, homography: nan, inliers: 100 })).toEqual(['non-finite']);
    expect(rejects({ ...exactPair(t, 0, 1), inliers: Number.NaN })).toEqual(['non-finite']);
  });

  it('one pair per two images: the one with more inliers stays, either direction, and an equal one loses to the earlier', () => {
    const strong = exactPair(t, 0, 1, 300, 320);
    const weak = { ...exactPair(t, 1, 0, 90, 120), homography: rotationHomography(K, t[1]!, yaws(0, 99)[1]!) };
    const layout = solvePanoramaLayout(2, [weak, strong], K);
    expect(layout.acceptedPairs).toEqual([1]);
    expect(layout.rejectedPairs).toEqual([{ pair: 0, from: 1, to: 0, reason: 'duplicate-pair' }]);
    expect(rotationAngleDegrees(layout.rotations[1]!)).toBeCloseTo(25, 9);
    const first = exactPair(t, 0, 1, 100, 120);
    const second = { ...exactPair(t, 0, 1, 100, 120), homography: rotationHomography(K, t[0]!, yaws(0, 77)[1]!) };
    const tie = solvePanoramaLayout(2, [first, second], K);
    expect(tie.rejectedPairs).toEqual([{ pair: 1, from: 0, to: 1, reason: 'duplicate-pair' }]);
    expect(rotationAngleDegrees(tie.rotations[1]!)).toBeCloseTo(25, 9);
  });

  it('a rejected pair is reported with its images and its index in the input, in order', () => {
    const layout = solvePanoramaLayout(
      4,
      [exactPair(t, 0, 1), exactPair(t, 2, 3, 3), exactPair(t, 1, 2), exactPair(t, 3, 0, 5)],
      K
    );
    // Image 3 loses both of its pairs, so it is left on its own and the layout is refused for it.
    expect(layout.refusals.map((r) => r.code)).toEqual(['disconnected']);
    expect(layout.rejectedPairs).toEqual([
      { pair: 1, from: 2, to: 3, reason: 'too-few-inliers' },
      { pair: 3, from: 3, to: 0, reason: 'too-few-inliers' },
    ]);
    expect(layout.components).toEqual([[0, 1, 2], [3]]);
  });
});

describe('input errors', () => {
  const good = exactPair(yaws(0, 10), 0, 1);

  it('an image count that is not a whole number of at least one', () => {
    expect(codeOf(() => solvePanoramaLayout(0, [], K))).toBe('image-count');
    expect(codeOf(() => solvePanoramaLayout(1.5, [], K))).toBe('image-count');
    expect(codeOf(() => solvePanoramaLayout(Number.NaN, [], K))).toBe('image-count');
  });

  it('a pair that names an image that is not there, or joins an image to itself', () => {
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, to: 2 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, from: -1 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, from: 0.5 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, to: 0 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [good], K))).toBeNull();
  });

  it('intrinsics that are not a camera, and options out of range', () => {
    expect(codeOf(() => solvePanoramaLayout(2, [good], { focal: 0, cx: 1, cy: 1 }))).toBe('intrinsics');
    for (const options of [
      { minInliers: -1 },
      { minInlierRatio: 1.5 },
      { minInlierRatio: -0.1 },
      { maxOrthonormalityError: 0 },
      { maxRmsReprojectionPx: 0 },
      { refineIterations: -1 },
      { refineIterations: 2.5 },
    ]) {
      expect(codeOf(() => solvePanoramaLayout(2, [good], K, options))).toBe('option');
    }
    expect(
      codeOf(() => solvePanoramaLayout(2, [good], K, { minInliers: 0, minInlierRatio: 0, refineIterations: 0 }))
    ).toBeNull();
    expect(codeOf(() => solvePanoramaLayout(2, [good], K, { minInlierRatio: 1 }))).toBeNull();
  });
});

describe('projections', () => {
  const kinds: PanoramaProjection[] = ['perspective', 'cylindrical', 'spherical'];

  it('an output position and its ray are each other, for every projection', () => {
    const rand = generator(15);
    for (const kind of kinds) {
      for (let n = 0; n < 100; n++) {
        const x = (rand() - 0.5) * (kind === 'perspective' ? 1200 : 2400);
        const y = (rand() - 0.5) * (kind === 'perspective' ? 1200 : 1400);
        const ray = projectionToRay(kind, x, y, 1000);
        expect(Math.hypot(...ray)).toBeCloseTo(1, 12);
        const back = rayToProjection(kind, ray, 1000)!;
        expect(back.x).toBeCloseTo(x, 8);
        expect(back.y).toBeCloseTo(y, 8);
      }
    }
  });

  it('known values: a yaw of 10 degrees and a pitch of 20', () => {
    const f = 1000;
    const yaw = (10 * Math.PI) / 180;
    const pitch = (20 * Math.PI) / 180;
    const ray: [number, number, number] = [
      Math.cos(pitch) * Math.sin(yaw),
      Math.sin(pitch),
      Math.cos(pitch) * Math.cos(yaw),
    ];
    const perspective = rayToProjection('perspective', ray, f)!;
    expect(perspective.x).toBeCloseTo(f * Math.tan(yaw), 9);
    expect(perspective.y).toBeCloseTo((f * Math.tan(pitch)) / Math.cos(yaw), 9);
    const cylinder = rayToProjection('cylindrical', ray, f)!;
    expect(cylinder.x).toBeCloseTo(f * yaw, 9);
    expect(cylinder.y).toBeCloseTo(f * Math.tan(pitch), 9);
    const sphere = rayToProjection('spherical', ray, f)!;
    expect(sphere.x).toBeCloseTo(f * yaw, 9);
    expect(sphere.y).toBeCloseTo(f * pitch, 9);
  });

  it('what a projection cannot show is null: behind the viewer for a plane, the poles for a cylinder', () => {
    expect(rayToProjection('perspective', [0, 0, -1], 1000)).toBeNull();
    expect(rayToProjection('perspective', [1, 0, 0], 1000)).toBeNull();
    expect(rayToProjection('perspective', [0, 0, 1], 1000)).toEqual({ x: 0, y: 0 });
    expect(rayToProjection('cylindrical', [0, 1, 0], 1000)).toBeNull();
    expect(rayToProjection('cylindrical', [0, 0, -1], 1000)!.x).toBeCloseTo(1000 * Math.PI, 9);
    expect(rayToProjection('spherical', [0, 1, 0], 1000)!.y).toBeCloseTo((1000 * Math.PI) / 2, 9);
    expect(rayToProjection('spherical', [0, 0, -1], 1000)!.x).toBeCloseTo(1000 * Math.PI, 9);
  });

  it('a pixel of an image and the ray it sees round-trip through any rotation', () => {
    const rand = generator(22);
    for (let n = 0; n < 40; n++) {
      const r = rotationFromYawPitchRoll((rand() - 0.5) * 80, (rand() - 0.5) * 40, (rand() - 0.5) * 20);
      const x = rand() * 1000;
      const y = rand() * 1000;
      const ray = pixelToWorldRay(K, r, x, y);
      expect(Math.hypot(...ray)).toBeCloseTo(1, 12);
      const back = worldRayToPixel(K, r, ray)!;
      expect(back.x).toBeCloseTo(x, 7);
      expect(back.y).toBeCloseTo(y, 7);
    }
    expect(pixelToWorldRay(K, IDENTITY_MAT3, 500, 500)).toEqual([0, 0, 1]);
    expect(worldRayToPixel(K, IDENTITY_MAT3, [0, 0, -1])).toBeNull();
    expect(worldRayToPixel(K, IDENTITY_MAT3, [1, 0, 0])).toBeNull();
  });

  it('two images and the homography between them see the same ray: pixel -> ray -> pixel is the homography', () => {
    const [a, b] = [rotationFromYawPitchRoll(0, 0, 0), rotationFromYawPitchRoll(18, 4, -2)];
    const h = rotationHomography(K, a, b);
    for (const p of [
      { x: 100, y: 200 },
      { x: 700, y: 650 },
    ]) {
      const via = worldRayToPixel(K, b, pixelToWorldRay(K, a, p.x, p.y))!;
      const direct = applyHomography(h, p)!;
      expect(via.x).toBeCloseTo(direct.x, 7);
      expect(via.y).toBeCloseTo(direct.y, 7);
    }
  });

  it('the outline of the first image on a perspective plane is its frame, centred on the optical axis', () => {
    const outline = imageOutline('perspective', K, IDENTITY_MAT3, 1000, 4);
    expect(outline).toHaveLength(16);
    expect(Math.min(...outline.map((p) => p.x))).toBeCloseTo(-500, 9);
    expect(Math.max(...outline.map((p) => p.x))).toBeCloseTo(500, 9);
    expect(Math.min(...outline.map((p) => p.y))).toBeCloseTo(-500, 9);
    expect(Math.max(...outline.map((p) => p.y))).toBeCloseTo(500, 9);
    expect(outline[0]!.x).toBeCloseTo(-500, 9);
    expect(outline[0]!.y).toBeCloseTo(-500, 9);
  });

  it('on a cylinder a yawed image sits where the yaw says, and the points that are behind a plane are dropped', () => {
    const turned = rotationFromYawPitchRoll(-30, 0, 0); // camera rotated 30 degrees: its axis is at +30 degrees in the world
    const outline = imageOutline('cylindrical', K, turned, 1000, 8);
    const centre = rayToProjection('cylindrical', pixelToWorldRay(K, turned, 500, 500), 1000)!;
    expect(centre.x).toBeCloseTo((1000 * 30 * Math.PI) / 180, 9);
    expect(outline).toHaveLength(32);
    const away = rotationFromYawPitchRoll(100, 0, 0);
    const clipped = imageOutline('perspective', K, away, 1000, 8);
    expect(clipped.length).toBeLessThan(32);
    expect(imageOutline('perspective', K, rotationFromYawPitchRoll(180, 0, 0), 1000, 8)).toEqual([]);
    expect(codeOf(() => imageOutline('perspective', K, IDENTITY_MAT3, 1000, 0))).toBe('option');
  });
});

describe('the memory model', () => {
  const base = {
    imageCount: 10,
    megapixelsPerImage: 24,
    bytesPerPixel: 8,
    tileSide: 512,
    maxOverlap: 10,
    pyramidLevels: 5,
  };

  it('ten 24 MP RGBA16F images held whole are 1.92 GB', () => {
    expect(panoramaMemoryModel(base).fullResidentBytes).toBe(1.92e9);
  });

  it('a tile at a time is bounded: 576 px padded, 58,392,576 bytes for ten overlapping images', () => {
    const model = panoramaMemoryModel(base);
    expect(model.paddedTileSide).toBe(576);
    // plane = 576^2 = 331,776 px; per image 12 bytes per px (8 colour + 4 weight); ten images plus the accumulator; x 4/3 for the pyramid.
    expect(model.tileWorkingSetBytes).toBe(((10 * 331776 * 12 + 331776 * 12) * 4) / 3);
    expect(model.tileWorkingSetBytes).toBe(58392576);
    expect(model.tileWorkingSetBytes).toBeLessThan(model.fullResidentBytes / 30);
  });

  it('the working set does not grow with the number of images, only with the overlap, the tile and the pyramid', () => {
    const small = panoramaMemoryModel(base);
    const many = panoramaMemoryModel({ ...base, imageCount: 200 });
    expect(many.tileWorkingSetBytes).toBe(small.tileWorkingSetBytes);
    expect(many.fullResidentBytes).toBe(20 * small.fullResidentBytes);
    expect(panoramaMemoryModel({ ...base, maxOverlap: 4 }).tileWorkingSetBytes).toBeLessThan(small.tileWorkingSetBytes);
    expect(panoramaMemoryModel({ ...base, tileSide: 1024 }).tileWorkingSetBytes).toBeGreaterThan(
      small.tileWorkingSetBytes
    );
    expect(panoramaMemoryModel({ ...base, pyramidLevels: 0 }).paddedTileSide).toBe(514);
    expect(panoramaMemoryModel({ ...base, bytesPerPixel: 4 }).tileWorkingSetBytes).toBeLessThan(
      small.tileWorkingSetBytes
    );
    expect(panoramaMemoryModel({ ...base, bytesPerPixel: 4 }).fullResidentBytes).toBe(0.96e9);
  });

  it('refuses inputs that are not sizes', () => {
    for (const bad of [
      { imageCount: 0 },
      { imageCount: 1.5 },
      { tileSide: 0 },
      { maxOverlap: 0 },
      { pyramidLevels: -1 },
      { pyramidLevels: 1.5 },
      { megapixelsPerImage: 0 },
      { bytesPerPixel: -8 },
    ]) {
      expect(codeOf(() => panoramaMemoryModel({ ...base, ...bad }))).toBe('option');
    }
  });
});

describe('pinned boundaries, orderings and non-square intrinsics', () => {
  const wide: Intrinsics = { focal: 800, cx: 640, cy: 360 };
  const toHomography = (m: readonly number[]): Homography => ({
    a: m[0]!,
    b: m[1]!,
    c: m[2]!,
    d: m[3]!,
    e: m[4]!,
    f: m[5]!,
    g: m[6]!,
    h: m[7]!,
    i: m[8]!,
  });
  /** `K S R K^-1` for the 1000 px, 500/500 camera: a rotation followed by a stretch, so not quite a rotation. */
  const stretched = (yaw: number, stretch: number, pitch = 0): Homography => {
    const kMatrix = [1000, 0, 500, 0, 1000, 500, 0, 0, 1];
    const kInverse = [0.001, 0, -0.5, 0, 0.001, -0.5, 0, 0, 1];
    const s = [stretch, 0, 0, 0, 1, 0, 0, 0, 1];
    const r = rotationFromYawPitchRoll(yaw, pitch, 0);
    return toHomography(multiplyMat3(kMatrix, multiplyMat3(multiplyMat3(s, r), kInverse)));
  };

  it('orthonormalityError is the largest entry of M^T M - I, not of M M^T - I', () => {
    // M^T M - I = [[4, 1, 0], [1, 0, 0], [0, 0, 0]]; M M^T - I would give a largest entry of 3.
    expect(orthonormalityError([2, 0, 0, 1, 1, 0, 0, 0, 1])).toBe(4);
    expect(orthonormalityError(IDENTITY_MAT3)).toBe(0);
  });

  it('nearestRotation gives up on a matrix that does not iterate to finite numbers', () => {
    expect(nearestRotation([1, 0, 0, 0, 1, 0, 0, 0, 1e-320])).toBeNull();
    expect(nearestRotation([1, 0, 0, 0, 1, 0, 0, 0, 1])).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it('yawPitchRollDegrees survives a pitch of 90 degrees that rounding pushed past the pole', () => {
    const r = rotationFromYawPitchRoll(0, 90, 0);
    r[7] = 1.0000000000000002;
    const angles = yawPitchRollDegrees(r);
    expect(angles.pitch).toBeCloseTo(90, 9);
    expect(Number.isFinite(angles.yaw)).toBe(true);
  });

  it('intrinsics must be finite: an infinite principal point is refused', () => {
    for (const k of [
      { focal: 1000, cx: Number.POSITIVE_INFINITY, cy: 500 },
      { focal: 1000, cx: 500, cy: Number.POSITIVE_INFINITY },
      { focal: Number.POSITIVE_INFINITY, cx: 500, cy: 500 },
      { focal: 1000, cx: 0, cy: 500 },
      { focal: 1000, cx: 500, cy: 0 },
    ]) {
      expect(codeOf(() => rotationHomography(k, IDENTITY_MAT3, IDENTITY_MAT3))).toBe('intrinsics');
    }
  });

  it('a camera whose principal point is not square: a yaw moves the principal point along x only', () => {
    const yaw = 20;
    const h = rotationHomography(wide, IDENTITY_MAT3, rotationFromYawPitchRoll(yaw, 0, 0));
    const centre = applyHomography(h, { x: wide.cx, y: wide.cy })!;
    expect(centre.x).toBeCloseTo(wide.cx + wide.focal * Math.tan((yaw * Math.PI) / 180), 9);
    expect(centre.y).toBeCloseTo(wide.cy, 9);
  });

  it('a camera whose principal point is not square: homography and rotation round-trip', () => {
    const from = rotationFromYawPitchRoll(10, 4, -3);
    const to = rotationFromYawPitchRoll(31, -2, 5);
    const back = rotationFromHomography(rotationHomography(wide, from, to), wide)!;
    expect(back.orthonormalityError).toBeLessThan(1e-12);
    expect(relativeAngleDegrees(back.rotation, multiplyMat3(to, transposeMat3(from)))).toBeLessThan(1e-9);
  });

  it('a camera whose principal point is not square: pixel to ray and back', () => {
    const r = rotationFromYawPitchRoll(15, -7, 2);
    for (const [x, y] of [
      [100, 600],
      [1200, 40],
      [640, 360],
    ] as const) {
      const back = worldRayToPixel(wide, r, pixelToWorldRay(wide, r, x, y))!;
      expect(back.x).toBeCloseTo(x, 8);
      expect(back.y).toBeCloseTo(y, 8);
    }
  });

  it('a pair is judged on the orthonormality error with the boundary included, and the default is 0.05', () => {
    const h = stretched(20, 1.03);
    const error = rotationFromHomography(h, K)!.orthonormalityError;
    expect(error).toBeGreaterThan(0.011);
    expect(error).toBeLessThan(0.049);
    const pair: PairRegistration = { from: 0, to: 1, homography: h, inliers: 100, matches: 120 };
    const reasons = (options = {}) => solvePanoramaLayout(2, [pair], K, { maxRmsReprojectionPx: 1e6, ...options });
    expect(reasons().rejectedPairs).toEqual([]); // the default admits it
    expect(reasons({ maxOrthonormalityError: error }).rejectedPairs).toEqual([]); // equal is allowed
    expect(reasons({ maxOrthonormalityError: error * 0.999999 }).rejectedPairs.map((r) => r.reason)).toEqual([
      'not-a-rotation',
    ]);
  });

  it('the residual is the RMS of the five sample points, in pixels, against the measured homography', () => {
    const h = stretched(20, 1.03, 9); // a pitch too, so the top and bottom of the frame differ
    const layout = solvePanoramaLayout(2, [{ from: 0, to: 1, homography: h, inliers: 100, matches: 120 }], K, {
      maxRmsReprojectionPx: 1e6,
    });
    const laid = rotationHomography(K, IDENTITY_MAT3, layout.rotations[1]!);
    const distances = [
      { x: 0, y: 0 },
      { x: 1000, y: 0 },
      { x: 0, y: 1000 },
      { x: 1000, y: 1000 },
      { x: 500, y: 500 },
    ].map((p) => {
      const want = applyHomography(h, p)!;
      const got = applyHomography(laid, p)!;
      return Math.hypot(want.x - got.x, want.y - got.y);
    });
    expect(Math.min(...distances)).toBeGreaterThan(0.05); // every point carries some of it
    expect(layout.residual.rmsPx).toBeCloseTo(Math.sqrt(distances.reduce((s, d) => s + d * d, 0) / 5), 9);
    expect(layout.residual.maxPx).toBeCloseTo(Math.max(...distances), 9);
  });

  it('a point at infinity in both the measured and the laid-out homography is agreement, not an error', () => {
    // A 90 degree yaw sends the principal point to infinity in the measured homography and in the layout.
    const t = yaws(0, 90);
    const layout = solvePanoramaLayout(2, [exactPair(t, 0, 1)], K);
    const laid = rotationHomography(K, IDENTITY_MAT3, layout.rotations[1]!);
    expect(applyHomography(laid, { x: 500, y: 500 })).toBeNull();
    expect(applyHomography(exactPair(t, 0, 1).homography, { x: 500, y: 500 })).toBeNull();
    expect(layout.status).toBe('ok');
    expect(Number.isFinite(layout.residual.rmsPx)).toBe(true);
    expect(layout.residual.rmsPx).toBeLessThan(1e-3);
  });

  it('a point at infinity in only one of them is a disagreement without bound', () => {
    // The pair 0-2 is a 90 degree yaw, so the measured homography sends the principal point to infinity; the
    // other two pairs say 45 and 44, so the layout puts image 2 a third of a degree short of that.
    const relative = (yaw: number) => rotationHomography(K, IDENTITY_MAT3, rotationFromYawPitchRoll(yaw, 0, 0));
    const pairs: PairRegistration[] = [
      { from: 0, to: 1, homography: relative(45), inliers: 200, matches: 250 },
      { from: 1, to: 2, homography: relative(44), inliers: 200, matches: 250 },
      { from: 0, to: 2, homography: relative(90), inliers: 200, matches: 250 },
    ];
    const layout = solvePanoramaLayout(3, pairs, K);
    const laid = rotationHomography(K, IDENTITY_MAT3, layout.rotations[2]!);
    expect(applyHomography(pairs[2]!.homography, { x: 500, y: 500 })).toBeNull();
    expect(applyHomography(laid, { x: 500, y: 500 })).not.toBeNull();
    expect(layout.rejectedPairs).toEqual([]);
    expect(layout.residual.maxPx).toBe(Number.POSITIVE_INFINITY);
    expect(layout.residual.rmsPx).toBe(Number.POSITIVE_INFINITY);
    expect(layout.refusals.map((refusal) => refusal.code)).toEqual(['loop-inconsistent']);
  });

  const biased = (ab: number, bc: number, ac: number): PairRegistration[] => {
    const relative = (yaw: number) => rotationHomography(K, IDENTITY_MAT3, rotationFromYawPitchRoll(yaw, 0, 0));
    return [
      { from: 0, to: 1, homography: relative(ab), inliers: 200, matches: 250 },
      { from: 1, to: 2, homography: relative(bc), inliers: 200, matches: 250 },
      { from: 0, to: 2, homography: relative(ac), inliers: 200, matches: 250 },
    ];
  };

  it('the default threshold is 2 px: a one degree bias is refused, and the boundary is included', () => {
    const loop = biased(10.5, 10.5, 20);
    const layout = solvePanoramaLayout(3, loop, K);
    expect(layout.residual.rmsPx).toBeGreaterThan(2);
    expect(layout.residual.rmsPx).toBeLessThan(20);
    expect(layout.refusals.map((r) => r.code)).toEqual(['loop-inconsistent']);
    const exact = layout.residual.rmsPx;
    expect(solvePanoramaLayout(3, loop, K, { maxRmsReprojectionPx: exact }).status).toBe('ok');
    expect(solvePanoramaLayout(3, loop, K, { maxRmsReprojectionPx: exact * 0.999999 }).status).toBe('refused');
  });

  it('a pair listed with the later image first is composed the right way round, with no spreading at all', () => {
    // 0 - 2 and 1 - 2 only: the tree reaches image 1 from image 2, the larger index of the pair.
    const t = yaws(0, 30, 70);
    const pairs = [exactPair(t, 0, 2), exactPair(t, 1, 2, 150, 200)];
    const layout = solvePanoramaLayout(3, pairs, K, { refineIterations: 0 });
    expect(layout.status).toBe('ok');
    expect(worstAngle(layout.rotations, relativeToRoot(t, 0))).toBeLessThan(1e-9);
  });

  it('the order of the pairs changes nothing, bit for bit, when every pair carries equal evidence', () => {
    const t = [0, 1, 2, 3, 4].map((i) => rotationFromYawPitchRoll(9 * i, i % 3, 0.5 * i));
    const make = (): PairRegistration[] => {
      const rand = generator(41);
      const out: PairRegistration[] = [];
      for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) out.push(noisyPair(t, a, b, 0.4, rand));
      return out;
    };
    const base = solvePanoramaLayout(5, make(), K);
    expect(base.acceptedPairs).toHaveLength(10);
    const rand = generator(8);
    for (let n = 0; n < 16; n++) {
      const shuffled = make()
        .map((p) => ({ p, k: rand() }))
        .sort((x, y) => x.k - y.k)
        .map((x) => x.p);
      const again = solvePanoramaLayout(5, shuffled, K);
      expect(again.rotations).toEqual(base.rotations);
      expect(again.residual.rmsPx).toBe(base.residual.rmsPx);
      expect(again.residual.maxPx).toBe(base.residual.maxPx);
    }
  });

  it('rejected pairs and per-pair angles are listed by input index, whatever order they were decided in', () => {
    const t = yaws(0, 25, 50);
    const weakDuplicate = { ...exactPair(t, 1, 0, 90, 120), homography: rotationHomography(K, t[1]!, yaws(0, 99)[1]!) };
    const strong = exactPair(t, 0, 1, 300, 320);
    const tooFew = exactPair(t, 1, 2, 3, 4);
    const layout = solvePanoramaLayout(3, [weakDuplicate, strong, tooFew, exactPair(t, 0, 2, 100, 120)], K);
    expect(layout.rejectedPairs.map((r) => [r.pair, r.reason])).toEqual([
      [0, 'duplicate-pair'],
      [2, 'too-few-inliers'],
    ]);
    // Pair 0 is the weakest accepted pair and pair 1 the strongest; the list still follows the input.
    const weakFirst = solvePanoramaLayout(3, [exactPair(t, 0, 1, 20, 30), exactPair(t, 1, 2, 300, 320)], K);
    expect(weakFirst.residual.perPairDegrees.map((p) => p.pair)).toEqual([0, 1]);
    expect(weakFirst.acceptedPairs).toEqual([0, 1]);
  });

  it('a pair whose image sits outside 0..count-1 on either side is refused', () => {
    const good = exactPair(yaws(0, 10), 0, 1);
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, to: -1 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, from: 2, to: 0 }], K))).toBe('pair-index');
    expect(codeOf(() => solvePanoramaLayout(2, [{ ...good, to: 1.5 }], K))).toBe('pair-index');
  });

  it('the outline of an image is its border, clockwise from the top-left, in output coordinates', () => {
    const outline = imageOutline('perspective', K, IDENTITY_MAT3, 1000, 4);
    const border = [
      [0, 0],
      [250, 0],
      [500, 0],
      [750, 0],
      [1000, 0],
      [1000, 250],
      [1000, 500],
      [1000, 750],
      [1000, 1000],
      [750, 1000],
      [500, 1000],
      [250, 1000],
      [0, 1000],
      [0, 750],
      [0, 500],
      [0, 250],
    ];
    expect(outline).toHaveLength(16);
    outline.forEach((p, i) => {
      expect(p.x).toBeCloseTo(border[i]![0]! - 500, 9);
      expect(p.y).toBeCloseTo(border[i]![1]! - 500, 9);
    });
    expect(imageOutline('perspective', K, IDENTITY_MAT3, 1000)).toHaveLength(64);
  });
});
