/**
 * Panorama layout reference (PEWORK-217, PH-33-S13): from pairwise registrations to one camera rotation
 * per image, the output projections, and the memory model. Nothing in the app imports this module. It is
 * the executable half of `docs/briefs/panorama-layout.md`, which holds the decisions and the open
 * questions; read that first. Pure functions over numbers: no DOM, no canvas, no randomness, no clock.
 * Feature detection and matching are not here: the module consumes the registration contract that
 * PEWORK-193 owns (a homography between two images, with its inlier count), and the tests stand in for it.
 *
 * CAMERA MODEL. Every image comes from a camera that only rotates about its centre, with the shared
 * intrinsics `K = [[f, 0, cx], [0, f, cy], [0, 0, 1]]` (square pixels, no skew). A pixel `x` of image `i`
 * sees the ray `K^-1 (x, y, 1)`. With `R_i` the rotation from world rays to camera `i` rays, the pixel map
 * from image `i` to image `j` is the homography `H_ij = K R_j R_i^T K^-1`. So `K^-1 H_ij K` is the relative
 * rotation `R_j R_i^T`, up to scale.
 *
 * SCALE. A homography is only defined up to scale, so `K^-1 H K` is a rotation times an unknown factor `s`.
 * `det(s R) = s^3`, so dividing by the real cube root of the determinant removes it (the sign too). Skipping
 * this step is the classic bug: a matrix scaled to `H33 = 1` is off orthonormal by several percent, and a
 * yaw of 5 degrees comes out wrong or the matrix is refused. What is left after the division is projected
 * onto the nearest rotation, and its distance from orthonormal is the test for "this pair is not a pure
 * rotation" (parallax, a near plane, lens distortion), which is refused rather than laid out.
 *
 * LAYOUT. Accepted pairs form a graph. Each connected component is laid out on its own: a maximum-evidence
 * spanning tree (most inliers first) composes the relative rotations from the root (the lowest image
 * index), and a few Gauss-Seidel passes then spread any disagreement of the non-tree pairs over the loop
 * instead of leaving it all on the last edge. The aggregate reprojection residual over every accepted
 * pair is checked against a declared threshold; each pair being individually a good homography says
 * nothing about whether the loop closes. A graph with more than one component is refused, never placed
 * silently, unless the caller asks for the components separately. Results do not depend on the order of the
 * pairs, and all ties break by image index.
 */
import { applyHomography, isInvertibleHomography, type Homography } from './homography.ts';

/** A 3x3 matrix, row-major. */
export type Mat3 = readonly number[];

export type Intrinsics = Readonly<{
  /** Focal length in pixels, positive. */
  focal: number;
  /** Principal point in pixels; the frame is taken to be `2 cx` by `2 cy`. */
  cx: number;
  cy: number;
}>;

export type PanoramaInputErrorCode = 'image-count' | 'pair-index' | 'intrinsics' | 'option';

export class PanoramaInputError extends Error {
  readonly code: PanoramaInputErrorCode;
  constructor(code: PanoramaInputErrorCode, message: string) {
    super(`panorama-layout: ${message}`);
    this.name = 'PanoramaInputError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// 3x3 helpers

export const IDENTITY_MAT3: Mat3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export function multiplyMat3(a: Mat3, b: Mat3): number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!;
    }
  }
  return out;
}

export function transposeMat3(m: Mat3): number[] {
  return [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!];
}

export function determinantMat3(m: Mat3): number {
  return (
    m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) -
    m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) +
    m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!)
  );
}

/** The inverse of a nonsingular matrix. A singular one gives non-finite entries, which callers check for. */
function inverseMat3(m: Mat3): number[] {
  const s = 1 / determinantMat3(m);
  return [
    (m[4]! * m[8]! - m[5]! * m[7]!) * s,
    (m[2]! * m[7]! - m[1]! * m[8]!) * s,
    (m[1]! * m[5]! - m[2]! * m[4]!) * s,
    (m[5]! * m[6]! - m[3]! * m[8]!) * s,
    (m[0]! * m[8]! - m[2]! * m[6]!) * s,
    (m[2]! * m[3]! - m[0]! * m[5]!) * s,
    (m[3]! * m[7]! - m[4]! * m[6]!) * s,
    (m[1]! * m[6]! - m[0]! * m[7]!) * s,
    (m[0]! * m[4]! - m[1]! * m[3]!) * s,
  ];
}

/** The largest entry of `m^T m - I`: zero for a rotation, 0.075 for a rotation scaled by 1/1.0398. */
export function orthonormalityError(m: Mat3): number {
  const p = multiplyMat3(transposeMat3(m), m);
  let worst = 0;
  for (let i = 0; i < 9; i++) worst = Math.max(worst, Math.abs(p[i]! - (i % 4 === 0 ? 1 : 0)));
  return worst;
}

/** The polar factor of a matrix with a positive determinant, by the Newton iteration `Q <- (Q + Q^-T) / 2`. */
function polarFactor(m: Mat3): number[] {
  let q = Array.from(m);
  for (let i = 0; i < 60; i++) {
    const inv = inverseMat3(q);
    const next = q.map((value, k) => (value + inv[(k % 3) * 3 + Math.floor(k / 3)]!) / 2);
    let change = 0;
    for (let k = 0; k < 9; k++) change = Math.max(change, Math.abs(next[k]! - q[k]!));
    q = next;
    if (change < 1e-15) break;
  }
  return q;
}

/**
 * The rotation nearest to `m` in the Frobenius norm (the polar factor). Null when `m` has a determinant that
 * is not positive (singular, or a reflection), or does not iterate to finite numbers.
 */
export function nearestRotation(m: Mat3): number[] | null {
  if (!(determinantMat3(m) > 0)) return null;
  const q = polarFactor(m);
  return q.every(Number.isFinite) ? q : null;
}

/** The angle of the rotation `r` in degrees, in `[0, 180]`, accurate near 0 (atan2 of the sine and cosine). */
export function rotationAngleDegrees(r: Mat3): number {
  const sine = Math.hypot(r[7]! - r[5]!, r[2]! - r[6]!, r[3]! - r[1]!) / 2;
  const cosine = (r[0]! + r[4]! + r[8]! - 1) / 2;
  return (Math.atan2(sine, cosine) * 180) / Math.PI;
}

/** The angle of the rotation that takes `a` to `b`, in degrees. */
export function relativeAngleDegrees(a: Mat3, b: Mat3): number {
  return rotationAngleDegrees(multiplyMat3(a, transposeMat3(b)));
}

/** `R = Rz(roll) Rx(pitch) Ry(yaw)` in degrees: the yaw is applied first. */
export function rotationFromYawPitchRoll(yaw: number, pitch: number, roll: number): number[] {
  const d = Math.PI / 180;
  const [cy, sy, cp, sp, cr, sr] = [
    Math.cos(yaw * d),
    Math.sin(yaw * d),
    Math.cos(pitch * d),
    Math.sin(pitch * d),
    Math.cos(roll * d),
    Math.sin(roll * d),
  ] as const;
  return [
    cr * cy - sr * sp * sy,
    -sr * cp,
    cr * sy + sr * sp * cy,
    sr * cy + cr * sp * sy,
    cr * cp,
    sr * sy - cr * sp * cy,
    -cp * sy,
    sp,
    cp * cy,
  ];
}

/** The inverse of `rotationFromYawPitchRoll`, in degrees. */
export function yawPitchRollDegrees(r: Mat3): { yaw: number; pitch: number; roll: number } {
  const d = 180 / Math.PI;
  return {
    yaw: Math.atan2(-r[6]!, r[8]!) * d,
    pitch: Math.asin(Math.min(1, Math.max(-1, r[7]!))) * d,
    roll: Math.atan2(-r[1]!, r[4]!) * d,
  };
}

// ---------------------------------------------------------------------------------------------
// Intrinsics and homographies

function assertIntrinsics(k: Intrinsics): void {
  if (!(k.focal > 0) || !Number.isFinite(k.focal) || !(k.cx > 0) || !(k.cy > 0) || !Number.isFinite(k.cx + k.cy)) {
    throw new PanoramaInputError('intrinsics', 'focal, cx and cy must be positive finite numbers');
  }
}

function kMatrix(k: Intrinsics): number[] {
  return [k.focal, 0, k.cx, 0, k.focal, k.cy, 0, 0, 1];
}

function kInverse(k: Intrinsics): number[] {
  return [1 / k.focal, 0, -k.cx / k.focal, 0, 1 / k.focal, -k.cy / k.focal, 0, 0, 1];
}

const toMat3 = (h: Homography): number[] => [h.a, h.b, h.c, h.d, h.e, h.f, h.g, h.h, h.i];

const toHomography = (m: Mat3): Homography =>
  Object.freeze({ a: m[0]!, b: m[1]!, c: m[2]!, d: m[3]!, e: m[4]!, f: m[5]!, g: m[6]!, h: m[7]!, i: m[8]! });

/**
 * The pixel map from the image seen with rotation `from` to the image seen with rotation `to`, for a
 * camera that only rotates: `K R_to R_from^T K^-1`. This is also the synthetic-scene generator, since a
 * rotating camera sees the same homographies whatever it photographs.
 */
export function rotationHomography(k: Intrinsics, from: Mat3, to: Mat3): Homography {
  assertIntrinsics(k);
  return toHomography(multiplyMat3(kMatrix(k), multiplyMat3(multiplyMat3(to, transposeMat3(from)), kInverse(k))));
}

export type RotationFromHomography = {
  /** The rotation `R_j R_i^T`, projected to the nearest rotation. */
  rotation: number[];
  /** `orthonormalityError` of `K^-1 H K` after the determinant division, before the projection. */
  orthonormalityError: number;
  /** The factor the determinant division removed: `cbrt(det H)`. */
  scale: number;
};

/** The relative rotation of a homography, or null when it is not invertible or not close to a rotation. */
export function rotationFromHomography(h: Homography, k: Intrinsics): RotationFromHomography | null {
  assertIntrinsics(k);
  if (!isInvertibleHomography(h)) return null;
  const m = toMat3(h);
  const scale = Math.cbrt(determinantMat3(m));
  const normalised = multiplyMat3(
    kInverse(k),
    multiplyMat3(
      m.map((v) => v / scale),
      kMatrix(k)
    )
  );
  // After the division the determinant is +1 and the entries are finite, so the polar factor exists.
  return { rotation: polarFactor(normalised), orthonormalityError: orthonormalityError(normalised), scale };
}

// ---------------------------------------------------------------------------------------------
// The registration contract and the layout

/** What PEWORK-193's registration gives for one pair of images (stubbed in the tests). */
export type PairRegistration = Readonly<{
  /** The image whose pixels `homography` maps, and the image they map to. */
  from: number;
  to: number;
  homography: Homography;
  /** Feature matches that agree with `homography`, and how many were tried. `matches` may be omitted. */
  inliers: number;
  matches?: number;
}>;

export type PairRejection =
  'non-finite' | 'degenerate-homography' | 'too-few-inliers' | 'low-inlier-ratio' | 'not-a-rotation' | 'duplicate-pair';

export type LayoutRefusalCode = 'no-usable-pairs' | 'disconnected' | 'loop-inconsistent';

export type LayoutRefusal = Readonly<{ code: LayoutRefusalCode; detail: string }>;

export type LayoutOptions = Readonly<{
  /** Pairs with fewer inliers are rejected. Default 12. */
  minInliers?: number;
  /** Pairs with `inliers / matches` below this are rejected, when `matches` is given. Default 0.3. */
  minInlierRatio?: number;
  /** Pairs whose `orthonormalityError` exceeds this are not pure rotations. Default 0.05. */
  maxOrthonormalityError?: number;
  /** The layout is refused when the RMS reprojection residual over all accepted pairs exceeds this. Default 2 px. */
  maxRmsReprojectionPx?: number;
  /** Gauss-Seidel passes after the tree. Default 100; a tree needs none. */
  refineIterations?: number;
  /** Return the components separately instead of refusing a disconnected graph. Default false. */
  allowDisconnected?: boolean;
}>;

export type PanoramaLayout = {
  status: 'ok' | 'refused';
  refusals: LayoutRefusal[];
  /** Image indices per connected component, each ascending, ordered by size (largest first) then first index. */
  components: number[][];
  /** Per image: its rotation relative to the root of its own component (the lowest index, the identity). */
  rotations: number[][];
  /** Per component, the root image. */
  roots: number[];
  acceptedPairs: number[];
  rejectedPairs: { pair: number; from: number; to: number; reason: PairRejection }[];
  residual: {
    /** RMS over every sample point of every accepted pair, in pixels. */
    rmsPx: number;
    maxPx: number;
    /** Per accepted pair: the angle between its measured rotation and the laid-out one, in degrees. */
    perPairDegrees: { pair: number; degrees: number }[];
  };
};

type Edge = { pair: number; a: number; b: number; m: number[]; inliers: number; h: Homography; from: number };

/** A pair judged on its own evidence: a reason to refuse it, or the rotation its homography measures. */
function judge(
  p: PairRegistration,
  intrinsics: Intrinsics,
  minInliers: number,
  minRatio: number,
  maxOrtho: number
): { reason: PairRejection } | { rotation: number[] } {
  const finite = toMat3(p.homography).every(Number.isFinite) && Number.isFinite(p.inliers);
  if (!finite) return { reason: 'non-finite' };
  const measured = rotationFromHomography(p.homography, intrinsics);
  if (!measured) return { reason: 'degenerate-homography' };
  if (p.inliers < minInliers) return { reason: 'too-few-inliers' };
  if (p.matches !== undefined && !(p.matches > 0 && p.inliers / p.matches >= minRatio)) {
    return { reason: 'low-inlier-ratio' };
  }
  if (measured.orthonormalityError > maxOrtho) return { reason: 'not-a-rotation' };
  return { rotation: measured.rotation };
}

function requireInteger(value: number, code: PanoramaInputErrorCode, what: string, min: number): void {
  if (!Number.isInteger(value) || value < min)
    throw new PanoramaInputError(code, `${what} must be a whole number of at least ${min}`);
}

/** The reprojection samples of an image: its four corners and its centre. */
function samplePoints(k: Intrinsics): { x: number; y: number }[] {
  const w = 2 * k.cx;
  const h = 2 * k.cy;
  return [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: 0, y: h },
    { x: w, y: h },
    { x: k.cx, y: k.cy },
  ];
}

export function solvePanoramaLayout(
  imageCount: number,
  pairs: readonly PairRegistration[],
  intrinsics: Intrinsics,
  options: LayoutOptions = {}
): PanoramaLayout {
  requireInteger(imageCount, 'image-count', 'the image count', 1);
  assertIntrinsics(intrinsics);
  const minInliers = options.minInliers ?? 12;
  const minRatio = options.minInlierRatio ?? 0.3;
  const maxOrtho = options.maxOrthonormalityError ?? 0.05;
  const maxRms = options.maxRmsReprojectionPx ?? 2;
  const iterations = options.refineIterations ?? 100;
  if (!(minInliers >= 0) || !(minRatio >= 0 && minRatio <= 1) || !(maxOrtho > 0) || !(maxRms > 0)) {
    throw new PanoramaInputError(
      'option',
      'minInliers, minInlierRatio, maxOrthonormalityError and maxRmsReprojectionPx are out of range'
    );
  }
  requireInteger(iterations, 'option', 'refineIterations', 0);
  pairs.forEach((p, index) => {
    if (
      !Number.isInteger(p.from) ||
      !Number.isInteger(p.to) ||
      p.from < 0 ||
      p.to < 0 ||
      p.from >= imageCount ||
      p.to >= imageCount
    ) {
      throw new PanoramaInputError('pair-index', `pair ${index} names an image outside 0..${imageCount - 1}`);
    }
    if (p.from === p.to) throw new PanoramaInputError('pair-index', `pair ${index} joins image ${p.from} to itself`);
  });

  const rejected: PanoramaLayout['rejectedPairs'] = [];
  const reject = (pair: number, reason: PairRejection): void => {
    rejected.push({ pair, from: pairs[pair]!.from, to: pairs[pair]!.to, reason });
  };

  // 1. Judge each pair on its own evidence.
  const candidates: Edge[] = [];
  pairs.forEach((p, index) => {
    const verdict = judge(p, intrinsics, minInliers, minRatio, maxOrtho);
    if ('reason' in verdict) {
      reject(index, verdict.reason);
      return;
    }
    const rotation = verdict.rotation;
    // Normalise so that a < b: the rotation of `from` to `to` is m, so `to = m from`, and swapping inverts it.
    const forward = p.from < p.to;
    candidates.push({
      pair: index,
      a: forward ? p.from : p.to,
      b: forward ? p.to : p.from,
      m: forward ? rotation : transposeMat3(rotation),
      inliers: p.inliers,
      h: p.homography,
      from: p.from,
    });
  });

  // 2. One pair per unordered image pair: the one with the most inliers (then the earlier in the input).
  candidates.sort((x, y) => y.inliers - x.inliers); // stable: equal evidence keeps the input order
  const seen = new Set<number>();
  const edges: Edge[] = [];
  for (const edge of candidates) {
    const key = edge.a * imageCount + edge.b;
    if (seen.has(key)) reject(edge.pair, 'duplicate-pair');
    else {
      seen.add(key);
      edges.push(edge);
    }
  }
  // The order that makes the result a function of the evidence alone.
  edges.sort((x, y) => y.inliers - x.inliers || x.a - y.a || x.b - y.b);

  // 3. A maximum-evidence spanning forest.
  const parent = Array.from({ length: imageCount }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const treeEdges: Edge[] = [];
  for (const edge of edges) {
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra === rb) continue;
    parent[Math.max(ra, rb)] = Math.min(ra, rb);
    treeEdges.push(edge);
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < imageCount; i++) {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), i]);
  }
  // `groups` keeps first-seen order, which is ascending first index, and a sort is stable: ties stay in that order.
  const components = [...groups.values()].sort((x, y) => y.length - x.length);
  const roots = components.map((c) => c[0]!);

  // 4. Compose along the tree from each root.
  const rotations: number[][] = Array.from({ length: imageCount }, () => Array.from(IDENTITY_MAT3));
  const placed = new Array<boolean>(imageCount).fill(false);
  for (const root of roots) placed[root] = true;
  const adjacency = (list: Edge[]): Map<number, Edge[]> => {
    const map = new Map<number, Edge[]>();
    for (const edge of list) {
      map.set(edge.a, [...(map.get(edge.a) ?? []), edge]);
      map.set(edge.b, [...(map.get(edge.b) ?? []), edge]);
    }
    return map;
  };
  const treeAdjacent = adjacency(treeEdges);
  for (const root of roots) {
    const queue = [root];
    for (let head = 0; head < queue.length; head++) {
      const at = queue[head]!;
      for (const edge of treeAdjacent.get(at) ?? []) {
        const other = edge.a === at ? edge.b : edge.a;
        if (placed[other]) continue;
        rotations[other] =
          edge.a === at ? multiplyMat3(edge.m, rotations[at]!) : multiplyMat3(transposeMat3(edge.m), rotations[at]!);
        placed[other] = true;
        queue.push(other);
      }
    }
  }

  // 5. Spread the disagreement of the pairs the tree did not use.
  const allAdjacent = adjacency(edges);
  const rootSet = new Set(roots);
  for (let pass = 0; pass < iterations; pass++) {
    for (let i = 0; i < imageCount; i++) {
      if (rootSet.has(i)) continue;
      const sum = new Array<number>(9).fill(0);
      for (const edge of allAdjacent.get(i) ?? []) {
        const estimate =
          edge.b === i
            ? multiplyMat3(edge.m, rotations[edge.a]!)
            : multiplyMat3(transposeMat3(edge.m), rotations[edge.b]!);
        for (let k = 0; k < 9; k++) sum[k] = sum[k]! + edge.inliers * estimate[k]!;
      }
      const next = nearestRotation(sum);
      if (next) rotations[i] = next;
    }
  }

  // 6. The aggregate reprojection residual over every accepted pair, tree or not.
  const points = samplePoints(intrinsics);
  let squares = 0;
  let samples = 0;
  let maxPx = 0;
  const perPair: { pair: number; degrees: number }[] = [];
  for (const edge of edges) {
    // The measured homography maps its own `from` image; take the laid-out one in the same direction.
    const [source, target] = edge.from === edge.a ? [edge.a, edge.b] : [edge.b, edge.a];
    const laid = rotationHomography(intrinsics, rotations[source]!, rotations[target]!);
    for (const p of points) {
      const want = applyHomography(edge.h, p);
      const got = applyHomography(laid, p);
      // Both at infinity agree; one at infinity and the other not is a disagreement without bound.
      if (!want && !got) continue;
      const distance = want && got ? Math.hypot(want.x - got.x, want.y - got.y) : Infinity;
      squares += distance * distance;
      samples++;
      maxPx = Math.max(maxPx, distance);
    }
    perPair.push({
      pair: edge.pair,
      degrees: relativeAngleDegrees(rotations[edge.b]!, multiplyMat3(edge.m, rotations[edge.a]!)),
    });
  }
  perPair.sort((x, y) => x.pair - y.pair);
  const rmsPx = samples === 0 ? 0 : Math.sqrt(squares / samples);

  // 7. Decide.
  const refusals: LayoutRefusal[] = [];
  if (edges.length === 0 && imageCount > 1) {
    refusals.push({ code: 'no-usable-pairs', detail: `none of the ${pairs.length} pairs was usable` });
  } else if (components.length > 1 && !options.allowDisconnected) {
    refusals.push({
      code: 'disconnected',
      detail: `${components.length} groups of images do not overlap each other: ${components.map((c) => `[${c.join(',')}]`).join(' ')}`,
    });
  }
  if (!(rmsPx <= maxRms)) {
    refusals.push({
      code: 'loop-inconsistent',
      detail: `the RMS reprojection residual is ${rmsPx.toFixed(3)} px, above ${maxRms} px`,
    });
  }
  return {
    status: refusals.length === 0 ? 'ok' : 'refused',
    refusals,
    components,
    rotations,
    roots,
    acceptedPairs: edges.map((e) => e.pair).sort((x, y) => x - y),
    rejectedPairs: rejected.sort((x, y) => x.pair - y.pair),
    residual: { rmsPx, maxPx, perPairDegrees: perPair },
  };
}

// ---------------------------------------------------------------------------------------------
// Output projections

export type PanoramaProjection = 'perspective' | 'cylindrical' | 'spherical';

/** The unit ray of pixel `(x, y)` of an image whose camera has rotation `r`, in world coordinates. */
export function pixelToWorldRay(k: Intrinsics, r: Mat3, x: number, y: number): [number, number, number] {
  const cam = [(x - k.cx) / k.focal, (y - k.cy) / k.focal, 1];
  const world = [0, 1, 2].map((i) => r[i]! * cam[0]! + r[3 + i]! * cam[1]! + r[6 + i]! * cam[2]!);
  const length = Math.hypot(world[0]!, world[1]!, world[2]!);
  return [world[0]! / length, world[1]! / length, world[2]! / length];
}

/** The pixel of an image (rotation `r`) that sees the world ray, or null when the ray is behind the camera. */
export function worldRayToPixel(
  k: Intrinsics,
  r: Mat3,
  ray: readonly [number, number, number]
): { x: number; y: number } | null {
  const cam = [0, 1, 2].map((i) => r[i * 3]! * ray[0] + r[i * 3 + 1]! * ray[1] + r[i * 3 + 2]! * ray[2]);
  if (!(cam[2]! > 0)) return null;
  return { x: (k.focal * cam[0]!) / cam[2]! + k.cx, y: (k.focal * cam[1]!) / cam[2]! + k.cy };
}

/** A world ray in the output plane of `kind` (pixels from its centre, `focal` pixels per radian), or null. */
export function rayToProjection(
  kind: PanoramaProjection,
  ray: readonly [number, number, number],
  focal: number
): { x: number; y: number } | null {
  const [X, Y, Z] = ray;
  const ground = Math.hypot(X, Z);
  switch (kind) {
    case 'perspective':
      return Z > 0 ? { x: (focal * X) / Z, y: (focal * Y) / Z } : null;
    case 'cylindrical':
      return ground > 0 ? { x: focal * Math.atan2(X, Z), y: (focal * Y) / ground } : null;
    case 'spherical':
      return { x: focal * Math.atan2(X, Z), y: focal * Math.atan2(Y, ground) };
  }
}

/** The inverse of `rayToProjection`: the unit world ray of an output position. */
export function projectionToRay(
  kind: PanoramaProjection,
  x: number,
  y: number,
  focal: number
): [number, number, number] {
  switch (kind) {
    case 'perspective': {
      const length = Math.hypot(x / focal, y / focal, 1);
      return [x / focal / length, y / focal / length, 1 / length];
    }
    case 'cylindrical': {
      const length = Math.hypot(1, y / focal);
      const lambda = x / focal;
      return [Math.sin(lambda) / length, y / focal / length, Math.cos(lambda) / length];
    }
    case 'spherical': {
      const lambda = x / focal;
      const phi = y / focal;
      return [Math.cos(phi) * Math.sin(lambda), Math.sin(phi), Math.cos(phi) * Math.cos(lambda)];
    }
  }
}

/**
 * The border of an image in the output plane: `samplesPerSide` points per side, side by side and clockwise from
 * the top-left corner, in continuous pixel coordinates (the frame spans `0..2cx` by `0..2cy`, so the last point
 * of a side is the first of the next). Points that do not project (behind the camera) are dropped.
 */
export function imageOutline(
  kind: PanoramaProjection,
  k: Intrinsics,
  r: Mat3,
  outputFocal: number,
  samplesPerSide = 16
): { x: number; y: number }[] {
  requireInteger(samplesPerSide, 'option', 'samplesPerSide', 1);
  const w = 2 * k.cx;
  const h = 2 * k.cy;
  const border: { x: number; y: number }[] = [];
  // Side by side, clockwise from the top-left corner, so the points form a polygon in order.
  for (let i = 0; i < samplesPerSide; i++) border.push({ x: (i / samplesPerSide) * w, y: 0 });
  for (let i = 0; i < samplesPerSide; i++) border.push({ x: w, y: (i / samplesPerSide) * h });
  for (let i = 0; i < samplesPerSide; i++) border.push({ x: w - (i / samplesPerSide) * w, y: h });
  for (let i = 0; i < samplesPerSide; i++) border.push({ x: 0, y: h - (i / samplesPerSide) * h });
  const out: { x: number; y: number }[] = [];
  for (const p of border) {
    const projected = rayToProjection(kind, pixelToWorldRay(k, r, p.x, p.y), outputFocal);
    if (projected) out.push(projected);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Memory model

export type MemoryModelInput = Readonly<{
  imageCount: number;
  megapixelsPerImage: number;
  /** Bytes per pixel of a source image; RGBA16F is 8. */
  bytesPerPixel: number;
  /** Side of an output tile in pixels. */
  tileSide: number;
  /** Images that can cover one output tile at once. */
  maxOverlap: number;
  /** Levels of the blending pyramid; the tile is padded by `2^levels` pixels on every side. */
  pyramidLevels: number;
}>;

export type MemoryModel = {
  /** Every source image held whole at full resolution: what the tile-wise design avoids. */
  fullResidentBytes: number;
  /** The padded tile side, in pixels. */
  paddedTileSide: number;
  /** One output tile's working set: each overlapping image's padded tile plus a weight plane, the accumulator, the pyramid. */
  tileWorkingSetBytes: number;
};

/**
 * The bytes a tile-wise multi-band stitch holds at once. A pyramid adds `1/4 + 1/16 + ...` of its base, so
 * every plane is scaled by `4/3` (an upper bound for any number of levels). A weight plane is one float32
 * per pixel. This is a model of the working set only: it assumes a source tile can be read without decoding
 * the whole image, which is not yet verified, and it does not include the decode cache or the output file.
 */
export function panoramaMemoryModel(input: MemoryModelInput): MemoryModel {
  const { imageCount, megapixelsPerImage, bytesPerPixel, tileSide, maxOverlap, pyramidLevels } = input;
  requireInteger(imageCount, 'option', 'imageCount', 1);
  requireInteger(tileSide, 'option', 'tileSide', 1);
  requireInteger(maxOverlap, 'option', 'maxOverlap', 1);
  requireInteger(pyramidLevels, 'option', 'pyramidLevels', 0);
  if (!(megapixelsPerImage > 0) || !(bytesPerPixel > 0)) {
    throw new PanoramaInputError('option', 'megapixelsPerImage and bytesPerPixel must be positive');
  }
  const padded = tileSide + 2 * 2 ** pyramidLevels;
  const plane = padded * padded;
  const perImage = plane * (bytesPerPixel + 4);
  const accumulator = plane * (bytesPerPixel + 4);
  return {
    fullResidentBytes: imageCount * megapixelsPerImage * 1e6 * bytesPerPixel,
    paddedTileSide: padded,
    tileWorkingSetBytes: ((maxOverlap * perImage + accumulator) * 4) / 3,
  };
}
