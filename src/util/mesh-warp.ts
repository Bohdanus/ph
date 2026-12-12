/**
 * Mesh Warp reference (PEWORK-216, PH-33-S12): a Bezier control net over a layer, the mapping
 * evaluator, a backward solver that turns the net into a Liquify displacement field, and the
 * fold-over measures. Nothing in the app imports this module. It is the executable half of
 * `docs/briefs/mesh-warp.md`, which holds the decisions and the open questions; read that first.
 * Pure functions over typed arrays: no DOM, no canvas, no randomness, no clock.
 *
 * THE NET. A mesh is `rows x cols` bicubic Bezier patches over a `width x height` pixel frame. The
 * control net has `(3 * cols + 1) x (3 * rows + 1)` points; the points at multiples of three in both
 * directions are the NODES (patch corners, shared between neighbours) and the rest are HANDLES. The net
 * stores DESTINATION positions in pixels. The identity net spaces its points evenly, so each patch has
 * control values 0, 1/3, 2/3, 1 along each axis, which evaluates to the identity (a cubic Bezier with
 * evenly spaced controls is linear). A bilinear mesh is the special case whose control points are the
 * bilinear interpolation of the patch's corners (`bilinearMeshWarp`).
 *
 * FORWARD AND BACKWARD. `evaluateMesh(u, v)` is the forward map `F`: a SOURCE point `(u * width,
 * v * height)` goes to its destination. A Liquify field is BACKWARD (`M(p) = p + D(p)` is where the
 * content shown at `p` comes from), so building the field means inverting `F` at every pixel centre.
 * The Bezier case has no closed form, so `MeshInverter` runs a damped, projected Newton iteration on
 * `F(u, v) = p`, warm-started from the previous pixel, with fallback seeds, an iteration cap and a
 * recorded count of every pixel that neither converged nor was classified outside the warped image.
 * Pixels the warped image does not cover, and pixels that fail, get `LIQUIFY_OUTSIDE_DISPLACEMENT`
 * (transparent), so a failure is visible in the stats and never reads garbage.
 *
 * SINGLE GENERATION. Two mesh edits compose as fields (`composeDisplacement` in `liquify-field.ts`) and
 * the pixels are resampled once (`warpWithField`). The identity mesh yields the exact zero field, which
 * `warpWithField` copies byte for byte.
 *
 * FOLD-OVER. The determinant of the BACKWARD map is the reciprocal of the forward map's, so the Liquify
 * floor of 0.08 (`DEFAULT_FOLDOVER_MIN_DETERMINANT`) means a forward magnification above 12.5. A true fold
 * (forward determinant at or below zero) has no backward field at all, so it is detected on the forward
 * map (`analyzeMeshForward`); `analyzeMeshFoldover` reports both measures.
 */
import {
  DEFAULT_FOLDOVER_MIN_DETERMINANT,
  LIQUIFY_OUTSIDE_DISPLACEMENT,
  analyzeFoldover,
  createLiquifyField,
  liquifyFieldFromFunction,
  type FoldoverReport,
  type LiquifyField,
} from './liquify-field.ts';

export const MESH_WARP_VERSION = 1;

/**
 * Patches per axis the reference accepts. A 32 x 32 mesh has 97 x 97 control points (150 KiB of
 * float64). Photoshop's own limit is not verified (see the brief), so this is a bound for the model.
 */
export const MAX_MESH_PATCHES_PER_AXIS = 32;

/** The largest frame side in pixels the model accepts. */
export const MAX_MESH_FRAME_SIDE = 65536;

export type MeshWarpErrorCode = 'version' | 'frame' | 'grid' | 'net-length' | 'non-finite' | 'index' | 'format';

export class MeshWarpError extends Error {
  readonly code: MeshWarpErrorCode;
  constructor(code: MeshWarpErrorCode, message: string) {
    super(message);
    this.name = 'MeshWarpError';
    this.code = code;
  }
}

export type MeshWarp = Readonly<{
  version: typeof MESH_WARP_VERSION;
  /** The layer frame in whole pixels: the identity mesh spans `[0, width] x [0, height]`. */
  width: number;
  height: number;
  /** Patches per axis. */
  rows: number;
  cols: number;
  /** Destination positions of the control net, row-major, interleaved `x, y`. Treat as immutable. */
  net: Float64Array;
}>;

export type MeshWarpIssue = Readonly<{ code: MeshWarpErrorCode; message: string }>;

export function netColumns(cols: number): number {
  return 3 * cols + 1;
}

export function netRows(rows: number): number {
  return 3 * rows + 1;
}

function isPositiveInteger(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

/**
 * The problems with `mesh`, or an empty list. The version and frame are always checked. A bad grid stops
 * the checks that need it (the net length), a wrong net length stops the finite check that walks the net,
 * and a non-finite net is reported once, not once per entry.
 */
export function validateMeshWarp(mesh: MeshWarp): MeshWarpIssue[] {
  const issues: MeshWarpIssue[] = [];
  if (mesh.version !== MESH_WARP_VERSION) {
    issues.push({ code: 'version', message: `mesh version ${String(mesh.version)} is not ${MESH_WARP_VERSION}` });
  }
  if (!isPositiveInteger(mesh.width, MAX_MESH_FRAME_SIDE) || !isPositiveInteger(mesh.height, MAX_MESH_FRAME_SIDE)) {
    issues.push({ code: 'frame', message: `the frame must be whole pixels between 1 and ${MAX_MESH_FRAME_SIDE}` });
  }
  const gridOk =
    isPositiveInteger(mesh.rows, MAX_MESH_PATCHES_PER_AXIS) && isPositiveInteger(mesh.cols, MAX_MESH_PATCHES_PER_AXIS);
  if (!gridOk) {
    issues.push({
      code: 'grid',
      message: `rows and cols must be whole numbers between 1 and ${MAX_MESH_PATCHES_PER_AXIS}`,
    });
    return issues;
  }
  const expected = 2 * netColumns(mesh.cols) * netRows(mesh.rows);
  if (!(mesh.net instanceof Float64Array) || mesh.net.length !== expected) {
    issues.push({ code: 'net-length', message: `the net needs ${expected} numbers` });
    return issues;
  }
  for (let i = 0; i < mesh.net.length; i++) {
    if (!Number.isFinite(mesh.net[i])) {
      issues.push({ code: 'non-finite', message: `net entry ${i} is not finite` });
      break;
    }
  }
  return issues;
}

export function assertMeshWarp(mesh: MeshWarp): void {
  const [first] = validateMeshWarp(mesh);
  if (first) throw new MeshWarpError(first.code, first.message);
}

/** The identity mesh: evenly spaced control points, which evaluates to the identity map. */
export function createMeshWarp(width: number, height: number, rows: number, cols: number): MeshWarp {
  const probe: MeshWarp = {
    version: MESH_WARP_VERSION,
    width,
    height,
    rows,
    cols,
    net: new Float64Array(0),
  };
  for (const issue of validateMeshWarp(probe)) {
    if (issue.code !== 'net-length') throw new MeshWarpError(issue.code, issue.message);
  }
  const nx = netColumns(cols);
  const ny = netRows(rows);
  const net = new Float64Array(2 * nx * ny);
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      net[(i * nx + j) * 2] = (width * j) / (3 * cols);
      net[(i * nx + j) * 2 + 1] = (height * i) / (3 * rows);
    }
  }
  return { ...probe, net };
}

/**
 * A mesh whose patches are bilinear: `nodes` holds the `(rows + 1) x (cols + 1)` destination positions of
 * the patch corners (row-major, interleaved `x, y`), and every handle is placed so the patch is exactly the
 * bilinear interpolation of its corners. Shared patch edges are straight lines between shared corners, so
 * neighbouring patches agree on them.
 */
export function bilinearMeshWarp(
  width: number,
  height: number,
  rows: number,
  cols: number,
  nodes: ArrayLike<number>
): MeshWarp {
  const base = createMeshWarp(width, height, rows, cols);
  if (nodes.length !== 2 * (rows + 1) * (cols + 1)) {
    throw new MeshWarpError('net-length', `bilinear nodes need ${2 * (rows + 1) * (cols + 1)} numbers`);
  }
  const nx = netColumns(cols);
  const ny = netRows(rows);
  const net = new Float64Array(base.net.length);
  const node = (r: number, c: number, axis: number) => nodes[(r * (cols + 1) + c) * 2 + axis]!;
  for (let i = 0; i < ny; i++) {
    const pr = Math.min(Math.floor(i / 3), rows - 1);
    const a = (i - 3 * pr) / 3;
    for (let j = 0; j < nx; j++) {
      const pc = Math.min(Math.floor(j / 3), cols - 1);
      const b = (j - 3 * pc) / 3;
      for (let axis = 0; axis < 2; axis++) {
        const top = node(pr, pc, axis) * (1 - b) + node(pr, pc + 1, axis) * b;
        const bottom = node(pr + 1, pc, axis) * (1 - b) + node(pr + 1, pc + 1, axis) * b;
        net[(i * nx + j) * 2 + axis] = top * (1 - a) + bottom * a;
      }
    }
  }
  const mesh: MeshWarp = { ...base, net };
  assertMeshWarp(mesh);
  return mesh;
}

/** True when every control point equals the identity net's, within `epsilon` pixels (default exact). */
export function isIdentityMesh(mesh: MeshWarp, epsilon = 0): boolean {
  const identity = createMeshWarp(mesh.width, mesh.height, mesh.rows, mesh.cols).net;
  for (let i = 0; i < identity.length; i++) {
    if (!(Math.abs(mesh.net[i]! - identity[i]!) <= epsilon)) return false;
  }
  return true;
}

export function meshEquals(a: MeshWarp, b: MeshWarp): boolean {
  if (a.width !== b.width || a.height !== b.height || a.rows !== b.rows || a.cols !== b.cols) return false;
  if (a.net.length !== b.net.length) return false;
  for (let i = 0; i < a.net.length; i++) if (a.net[i] !== b.net[i]) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Editing: pure functions of the mesh, so a drag is a function of the mesh at pointer-down

function netIndex(mesh: MeshWarp, row: number, col: number): number {
  const ny = netRows(mesh.rows);
  const nx = netColumns(mesh.cols);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= ny || col >= nx) {
    throw new MeshWarpError('index', `control point (${row}, ${col}) is outside the ${ny} x ${nx} net`);
  }
  return (row * nx + col) * 2;
}

export function controlPoint(mesh: MeshWarp, row: number, col: number): { x: number; y: number } {
  const i = netIndex(mesh, row, col);
  return { x: mesh.net[i]!, y: mesh.net[i + 1]! };
}

/** A copy of `mesh` with one control point (a node or a handle) moved to `to`. */
export function moveControlPoint(mesh: MeshWarp, row: number, col: number, to: { x: number; y: number }): MeshWarp {
  if (!Number.isFinite(to.x) || !Number.isFinite(to.y)) throw new MeshWarpError('non-finite', 'a target is not finite');
  const i = netIndex(mesh, row, col);
  const net = mesh.net.slice();
  net[i] = to.x;
  net[i + 1] = to.y;
  return { ...mesh, net };
}

/**
 * A copy of `mesh` with the node at net position `(3 * nodeRow, 3 * nodeCol)` moved to `to`, and the
 * handles next to it (up to eight) carried along by the same displacement, so the neighbouring curves keep
 * their shape relative to the node. Nodes are addressed in node coordinates, `0..rows` and `0..cols`.
 */
export function moveNodeWithHandles(
  mesh: MeshWarp,
  nodeRow: number,
  nodeCol: number,
  to: { x: number; y: number }
): MeshWarp {
  if (!Number.isFinite(to.x) || !Number.isFinite(to.y)) throw new MeshWarpError('non-finite', 'a target is not finite');
  // A fractional or NaN node fails the whole-number test in `netIndex` below, with the same code.
  if (nodeRow < 0 || nodeCol < 0 || nodeRow > mesh.rows || nodeCol > mesh.cols) {
    throw new MeshWarpError(
      'index',
      `node (${nodeRow}, ${nodeCol}) is outside the ${mesh.rows + 1} x ${mesh.cols + 1} nodes`
    );
  }
  const centre = netIndex(mesh, 3 * nodeRow, 3 * nodeCol);
  const dx = to.x - mesh.net[centre]!;
  const dy = to.y - mesh.net[centre + 1]!;
  const net = mesh.net.slice();
  const ny = netRows(mesh.rows);
  const nx = netColumns(mesh.cols);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      const row = 3 * nodeRow + di;
      const col = 3 * nodeCol + dj;
      if (row < 0 || col < 0 || row >= ny || col >= nx) continue;
      net[(row * nx + col) * 2] = mesh.net[(row * nx + col) * 2]! + dx;
      net[(row * nx + col) * 2 + 1] = mesh.net[(row * nx + col) * 2 + 1]! + dy;
    }
  }
  // The dragged node lands exactly on its target, with no rounding from the addition above.
  net[centre] = to.x;
  net[centre + 1] = to.y;
  return { ...mesh, net };
}

// ---------------------------------------------------------------------------------------------
// The forward map

const weights = new Float64Array(4);
const dWeights = new Float64Array(4);
const weightsV = new Float64Array(4);
const dWeightsV = new Float64Array(4);

function bernstein(t: number, w: Float64Array, dw: Float64Array): void {
  const s = 1 - t;
  w[0] = s * s * s;
  w[1] = 3 * t * s * s;
  w[2] = 3 * t * t * s;
  w[3] = t * t * t;
  dw[0] = -3 * s * s;
  dw[1] = 3 * s * s - 6 * t * s;
  dw[2] = 6 * t * s - 3 * t * t;
  dw[3] = 3 * t * t;
}

/**
 * The forward map at the normalised source point `(u, v)` in `[0, 1]^2` (the whole frame). Writes
 * `[x, y, dx/du, dx/dv, dy/du, dy/dv]` to `out`: the destination in pixels and its derivatives with
 * respect to `u` and `v` (so the identity has `dx/du = width`, `dy/dv = height`).
 */
export function evaluateMesh(mesh: MeshWarp, u: number, v: number, out: Float64Array): void {
  const { rows, cols } = mesh;
  const su = Math.min(Math.max(u, 0), 1) * cols;
  const sv = Math.min(Math.max(v, 0), 1) * rows;
  const pc = Math.min(Math.floor(su), cols - 1);
  const pr = Math.min(Math.floor(sv), rows - 1);
  evaluatePatch(mesh, pr, pc, su - pc, sv - pr, out);
}

/**
 * One patch at its own parameters `(tu, tv)` in `[0, 1]`. The derivative of a mesh can jump across a patch
 * boundary, so a caller that needs a patch's own edge value (the fold-over sampler) cannot go through the
 * global `(u, v)` of `evaluateMesh`, which hands a shared boundary to the next patch. Same output layout.
 */
function evaluatePatch(mesh: MeshWarp, pr: number, pc: number, tu: number, tv: number, out: Float64Array): void {
  const { rows, cols, net } = mesh;
  const nx = netColumns(cols);
  bernstein(tu, weights, dWeights);
  bernstein(tv, weightsV, dWeightsV);
  let x = 0;
  let y = 0;
  let xt = 0;
  let yt = 0;
  let xs = 0;
  let ys = 0;
  for (let a = 0; a < 4; a++) {
    for (let b = 0; b < 4; b++) {
      const i = ((3 * pr + a) * nx + 3 * pc + b) * 2;
      const px = net[i]!;
      const py = net[i + 1]!;
      const w = weights[b]! * weightsV[a]!;
      x += px * w;
      y += py * w;
      const wt = dWeights[b]! * weightsV[a]!;
      xt += px * wt;
      yt += py * wt;
      const ws = weights[b]! * dWeightsV[a]!;
      xs += px * ws;
      ys += py * ws;
    }
  }
  out[0] = x;
  out[1] = y;
  out[2] = xt * cols;
  out[3] = xs * rows;
  out[4] = yt * cols;
  out[5] = ys * rows;
}

// ---------------------------------------------------------------------------------------------
// The backward solver

export type InverterOptions = Readonly<{
  /** Residual in pixels at which the iteration stops (default 1e-6). */
  tolerance?: number;
  /** Newton iterations per seed (default 24). */
  maxIterations?: number;
}>;

export type InverseStatus = 'inside' | 'outside' | 'failed';

export type InverseResult = {
  status: InverseStatus;
  /** The normalised source point, valid when `status` is `inside`. */
  u: number;
  v: number;
  /** Distance in pixels between `F(u, v)` and the target at the end. */
  residual: number;
  iterations: number;
  /** True when a seed other than the first one gave the answer. */
  usedFallback: boolean;
  /** How many seeds were run: the hint, the identity guess, then up to three patch centres. */
  seedsTried: number;
};

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Solves `F(u, v) = p` for many `p`, with seeds and counters. One instance per mesh. */
export class MeshInverter {
  private readonly mesh: MeshWarp;
  private readonly tolerance: number;
  private readonly maxIterations: number;
  private readonly scratch = new Float64Array(6);
  private readonly trial = new Float64Array(6);
  private readonly centres: Array<{ u: number; v: number; x: number; y: number }> = [];

  constructor(mesh: MeshWarp, options: InverterOptions = {}) {
    assertMeshWarp(mesh);
    this.mesh = mesh;
    this.tolerance = options.tolerance ?? 1e-6;
    this.maxIterations = options.maxIterations ?? 24;
    if (!(this.tolerance > 0) || !Number.isInteger(this.maxIterations) || this.maxIterations < 1) {
      throw new RangeError('mesh-warp: tolerance must be positive and maxIterations a positive integer');
    }
    const at = new Float64Array(6);
    for (let r = 0; r < mesh.rows; r++) {
      for (let c = 0; c < mesh.cols; c++) {
        const u = (c + 0.5) / mesh.cols;
        const v = (r + 0.5) / mesh.rows;
        evaluateMesh(mesh, u, v, at);
        this.centres.push({ u, v, x: at[0]!, y: at[1]! });
      }
    }
  }

  /** One damped, projected Newton run from `(u0, v0)`. */
  private run(px: number, py: number, u0: number, v0: number): InverseResult {
    const { scratch, trial, mesh } = this;
    let u = clamp01(u0);
    let v = clamp01(v0);
    evaluateMesh(mesh, u, v, scratch);
    let rx = scratch[0]! - px;
    let ry = scratch[1]! - py;
    let residual = Math.hypot(rx, ry);
    let iterations = 0;
    const result = (status: InverseStatus): InverseResult => ({
      status,
      u,
      v,
      residual,
      iterations,
      usedFallback: false,
      seedsTried: 1,
    });
    for (; iterations < this.maxIterations; iterations++) {
      if (residual <= this.tolerance) return result('inside');
      const a = scratch[2]!;
      const b = scratch[3]!;
      const c = scratch[4]!;
      const d = scratch[5]!;
      const det = a * d - b * c;
      const scale = Math.abs(a * d) + Math.abs(b * c);
      if (!(Math.abs(det) > 1e-12 * scale) || !Number.isFinite(det)) return result('failed');
      const du = -(d * rx - b * ry) / det;
      const dv = -(-c * rx + a * ry) / det;
      let step = 1;
      let moved = false;
      for (let halving = 0; halving < 10; halving++) {
        const nu = clamp01(u + step * du);
        const nv = clamp01(v + step * dv);
        evaluateMesh(mesh, nu, nv, trial);
        const nrx = trial[0]! - px;
        const nry = trial[1]! - py;
        const nres = Math.hypot(nrx, nry);
        if (nres < residual) {
          u = nu;
          v = nv;
          rx = nrx;
          ry = nry;
          residual = nres;
          scratch.set(trial);
          moved = true;
          break;
        }
        step /= 2;
      }
      if (!moved) {
        // No descent step exists. On the boundary of the unit square the target is beyond the warped
        // image; in the interior the Jacobian or the seed let the iteration stall.
        const onBoundary = u === 0 || u === 1 || v === 0 || v === 1;
        return result(onBoundary && residual > this.tolerance ? 'outside' : 'failed');
      }
    }
    return result(residual <= this.tolerance ? 'inside' : 'failed');
  }

  /**
   * The source point that the forward map sends to the pixel position `(px, py)`. Tries the hint
   * (the previous pixel's answer, or the identity guess), then the identity guess, then the patch
   * centres nearest to the target. `outside` is returned only when no seed reached the target and one
   * of them ended on the boundary.
   */
  solve(px: number, py: number, hint?: { u: number; v: number }): InverseResult {
    const { mesh } = this;
    const seeds: Array<{ u: number; v: number }> = [];
    if (hint) seeds.push(hint);
    seeds.push({ u: clamp01(px / mesh.width), v: clamp01(py / mesh.height) });

    let totalIterations = 0;
    const attempts: InverseResult[] = [];
    const attemptSeed = (seed: { u: number; v: number }): InverseResult | null => {
      const attempt = this.run(px, py, seed.u, seed.v);
      totalIterations += attempt.iterations;
      attempts.push(attempt);
      if (attempt.status !== 'inside') return null;
      return {
        ...attempt,
        iterations: totalIterations,
        usedFallback: attempts.length > 1,
        seedsTried: attempts.length,
      };
    };
    for (const seed of seeds) {
      const hit = attemptSeed(seed);
      if (hit) return hit;
    }
    // The cheap seeds failed: try the three patch centres whose images are nearest the target.
    const nearest = this.centres
      .map((c) => ({ c, d: Math.hypot(c.x - px, c.y - py) }))
      .sort((p, q) => p.d - q.d)
      .slice(0, 3);
    for (const { c } of nearest) {
      const hit = attemptSeed({ u: c.u, v: c.v });
      if (hit) return hit;
    }
    const final = attempts.find((a) => a.status === 'outside') ?? (attempts[attempts.length - 1] as InverseResult);
    return { ...final, iterations: totalIterations, usedFallback: true, seedsTried: attempts.length };
  }
}

export type MeshFieldStats = {
  pixels: number;
  inside: number;
  outside: number;
  failed: number;
  iterations: number;
  /** Pixels solved from a seed other than the first. */
  fallbacks: number;
  /** The largest `|F(M(p)) - p|` over the inside pixels, in pixels. */
  maxResidual: number;
  /** True when the mesh was the exact identity and no pixel was solved. */
  identity: boolean;
};

/**
 * The backward displacement field of `mesh`, one solve per pixel centre in scanline order, each warm
 * started from its left neighbour (the first pixel of a row from the pixel above it). The identity mesh
 * gives the exact zero field. Pixels outside the warped image, and pixels that failed, are transparent
 * (`LIQUIFY_OUTSIDE_DISPLACEMENT`); `stats.failed` counts the latter.
 */
export function meshWarpField(
  mesh: MeshWarp,
  options: InverterOptions = {}
): { field: LiquifyField; stats: MeshFieldStats } {
  assertMeshWarp(mesh);
  const { width, height } = mesh;
  const stats: MeshFieldStats = {
    pixels: width * height,
    inside: 0,
    outside: 0,
    failed: 0,
    iterations: 0,
    fallbacks: 0,
    maxResidual: 0,
    identity: false,
  };
  if (isIdentityMesh(mesh)) {
    stats.identity = true;
    stats.inside = stats.pixels;
    return { field: createLiquifyField(width, height), stats };
  }
  const inverter = new MeshInverter(mesh, options);
  let rowSeed: { u: number; v: number } | undefined;
  let seed: { u: number; v: number } | undefined;
  // `liquifyFieldFromFunction` calls back with pixel-centre coordinates (x + 0.5, y + 0.5), which is what
  // the forward map is inverted at, and what the displacement is measured from.
  const field = liquifyFieldFromFunction(width, height, (x, y, out) => {
    if (x < 1) seed = rowSeed;
    const result = inverter.solve(x, y, seed);
    stats.iterations += result.iterations;
    if (result.usedFallback && result.status === 'inside') stats.fallbacks++;
    if (result.status === 'inside') {
      stats.inside++;
      stats.maxResidual = Math.max(stats.maxResidual, result.residual);
      seed = { u: result.u, v: result.v };
      if (x < 1) rowSeed = seed;
      out[0] = result.u * width - x;
      out[1] = result.v * height - y;
      return;
    }
    if (result.status === 'outside') stats.outside++;
    else stats.failed++;
    out[0] = LIQUIFY_OUTSIDE_DISPLACEMENT;
    out[1] = LIQUIFY_OUTSIDE_DISPLACEMENT;
  });
  return { field, stats };
}

// ---------------------------------------------------------------------------------------------
// Fold-over

export type MeshForwardReport = {
  samples: number;
  /** The smallest forward area ratio `det(dF) / (width * height)` found; 1 for the identity. */
  minDeterminant: number;
  maxDeterminant: number;
  /** Samples whose forward determinant is at or below zero: the map reverses orientation there. */
  foldedSamples: number;
  /** Samples whose forward magnification exceeds `1 / minBackwardDeterminant`: the Liquify floor. */
  overStretchedSamples: number;
  worst: { u: number; v: number } | null;
};

export type ForwardOptions = Readonly<{
  /** Samples per patch edge, at least 1 (default 8): a grid of `n + 1` points per axis per patch. */
  samplesPerPatchAxis?: number;
  /** The Liquify floor on the backward determinant (default `DEFAULT_FOLDOVER_MIN_DETERMINANT`). */
  minBackwardDeterminant?: number;
}>;

/**
 * Samples the forward map's area ratio over a grid in every patch. The backward determinant is the
 * reciprocal of this ratio wherever it is positive, so a ratio above `1 / floor` is the Liquify floor
 * violated, and a ratio at or below zero is a fold (no backward field exists there).
 */
export function analyzeMeshForward(mesh: MeshWarp, options: ForwardOptions = {}): MeshForwardReport {
  assertMeshWarp(mesh);
  const n = options.samplesPerPatchAxis ?? 8;
  const floor = options.minBackwardDeterminant ?? DEFAULT_FOLDOVER_MIN_DETERMINANT;
  if (!Number.isInteger(n) || n < 1) throw new RangeError('mesh-warp: samplesPerPatchAxis must be a positive integer');
  if (!(floor > 0)) throw new RangeError('mesh-warp: minBackwardDeterminant must be positive');
  const report: MeshForwardReport = {
    samples: 0,
    minDeterminant: Infinity,
    maxDeterminant: -Infinity,
    foldedSamples: 0,
    overStretchedSamples: 0,
    worst: null,
  };
  const at = new Float64Array(6);
  const area = mesh.width * mesh.height;
  for (let r = 0; r < mesh.rows; r++) {
    for (let c = 0; c < mesh.cols; c++) {
      for (let a = 0; a <= n; a++) {
        for (let b = 0; b <= n; b++) {
          const u = (c + b / n) / mesh.cols;
          const v = (r + a / n) / mesh.rows;
          // The sample's own patch, even on its far edge, where `evaluateMesh(u, v)` would take the next one.
          evaluatePatch(mesh, r, c, b / n, a / n, at);
          const ratio = (at[2]! * at[5]! - at[3]! * at[4]!) / area;
          report.samples++;
          if (ratio < report.minDeterminant) {
            report.minDeterminant = ratio;
            report.worst = { u, v };
          }
          if (ratio > report.maxDeterminant) report.maxDeterminant = ratio;
          if (!(ratio > 0)) report.foldedSamples++;
          else if (ratio > 1 / floor) report.overStretchedSamples++;
        }
      }
    }
  }
  return report;
}

export type MeshFoldoverReport = {
  forward: MeshForwardReport;
  /**
   * The Liquify detector on the backward field, for reference. It is not meaningful where the mesh folds,
   * and it counts the cells on the edge of any uncovered area (the field jumps to the transparent value
   * there), so a mesh that merely shifts its image off the frame would be over-reported. The flags below
   * come from the forward map alone.
   */
  field: FoldoverReport;
  stats: MeshFieldStats;
  /** True when the forward map reverses orientation anywhere sampled. */
  folded: boolean;
  /** True when the forward magnification exceeds the Liquify floor (backward determinant under it). */
  overStretched: boolean;
};

/** Both fold-over measures for `mesh`: the analytic forward one and the Liquify one on its field. */
export function analyzeMeshFoldover(
  mesh: MeshWarp,
  options: ForwardOptions & InverterOptions = {}
): MeshFoldoverReport {
  const forward = analyzeMeshForward(mesh, options);
  const { field, stats } = meshWarpField(mesh, options);
  const report = analyzeFoldover(field, { minDeterminant: options.minBackwardDeterminant });
  return {
    forward,
    field: report,
    stats,
    folded: forward.foldedSamples > 0,
    overStretched: forward.overStretchedSamples > 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Persistence: the final mesh is stored as content

/** The mesh as JSON text: numbers only, float64 exact. */
export function encodeMeshWarp(mesh: MeshWarp): string {
  assertMeshWarp(mesh);
  return JSON.stringify({
    version: mesh.version,
    width: mesh.width,
    height: mesh.height,
    rows: mesh.rows,
    cols: mesh.cols,
    net: Array.from(mesh.net),
  });
}

/** Strict inverse of `encodeMeshWarp`: unknown keys, a wrong version or any invalid mesh is an error. */
export function decodeMeshWarp(text: string): MeshWarp {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MeshWarpError('format', 'the mesh is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new MeshWarpError('format', 'the mesh is not an object');
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(',');
  if (keys !== 'cols,height,net,rows,version,width') {
    throw new MeshWarpError('format', `unexpected keys: ${keys}`);
  }
  if (!Array.isArray(record.net) || record.net.some((n) => typeof n !== 'number')) {
    throw new MeshWarpError('format', 'net must be an array of numbers');
  }
  const mesh: MeshWarp = {
    version: record.version as typeof MESH_WARP_VERSION,
    width: record.width as number,
    height: record.height as number,
    rows: record.rows as number,
    cols: record.cols as number,
    net: Float64Array.from(record.net as number[]),
  };
  assertMeshWarp(mesh);
  return mesh;
}
