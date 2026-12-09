/**
 * The weighted gradient-domain operator shared by the retouch tools (PH-16 / PEWORK-99).
 *
 * It is the screened, weighted graph Laplacian of a raster. For every UNKNOWN pixel `p` and each of
 * its four neighbours `q` inside the raster, with edge conductance `c(p,q) > minConductance`:
 *
 *   - `q` unknown: the row gains `c * (h_p - h_q)`.
 *   - `q` known (a Dirichlet pixel): the row gains `c * h_p` and the right-hand side gains `c * d_q`.
 *   - `q` outside the raster: no term. That is a Neumann edge, and it is what the document edge is: the
 *     operator never invents a zero-valued pixel there.
 *
 * and each unknown pixel gains a screening term `lambda_p * (h_p - a_p)`. So
 *
 *   (A h)_p = sum_q c (h_p - h_q)  [unknown q]  +  (sum c [known q] + lambda_p) h_p
 *   b_p     = sum c d_q [known q]  +  lambda_p a_p
 *
 * `A` is symmetric by construction (one conductance per undirected edge) and positive definite on every
 * connected component of unknowns that touches at least one known neighbour or has a positive
 * screening term. A component with neither has a constant nullspace: the problem does not say which
 * constant, and clamping a denominator would hide that rather than answer it. `analyzeAnchoring`
 * finds those components so the solver reports them instead of dividing by a near-zero pivot.
 *
 * Conductance is a property of the EDGE, not only of the boundary right-hand side: weighting just the
 * Dirichlet term leaves the interior fully coupled and is not an insulating barrier.
 *
 * Everything here is float64 and dependency free; it is the reference the iterative solver and any
 * later GPU or multigrid path are compared against.
 */

export type WeightedDomain = {
  width: number;
  height: number;
  /** 1 for an unknown pixel, 0 for a known (Dirichlet) pixel. `width * height` entries. */
  unknown: Uint8Array;
  /** Conductance between (x, y) and (x + 1, y), at index `y * width + x`. The last column is unused. */
  conductanceX: ArrayLike<number>;
  /** Conductance between (x, y) and (x, y + 1), at index `y * width + x`. The last row is unused. */
  conductanceY: ArrayLike<number>;
  /** Screening weight per pixel, or one number for all. Defaults to 0. Read on unknown pixels only. */
  lambda?: ArrayLike<number> | number;
  /** Edges at or below this are treated as absent, so they neither couple nor connect. Default 1e-12. */
  minConductance?: number;
};

export const DEFAULT_MIN_CONDUCTANCE = 1e-12;

export type Rect = { left: number; top: number; right: number; bottom: number };

const minConductanceOf = (domain: WeightedDomain): number => {
  const value = domain.minConductance;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_MIN_CONDUCTANCE;
};

/** A conductance that is usable: finite and above the floor. A negative or NaN edge does not exist. */
const edgeValue = (raw: number | undefined, floor: number): number =>
  typeof raw === 'number' && Number.isFinite(raw) && raw > floor ? raw : 0;

const lambdaAt = (domain: WeightedDomain, index: number): number => {
  const lambda = domain.lambda;
  if (lambda === undefined) return 0;
  const value = typeof lambda === 'number' ? lambda : lambda[index];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
};

/** A domain with the same conductance on every edge. */
export function uniformDomain(
  width: number,
  height: number,
  unknown: Uint8Array,
  conductance = 1,
  lambda?: ArrayLike<number> | number
): WeightedDomain {
  const count = width * height;
  return {
    width,
    height,
    unknown,
    conductanceX: new Float64Array(count).fill(conductance),
    conductanceY: new Float64Array(count).fill(conductance),
    lambda,
  };
}

/** Conductance of the edge from pixel (x, y) in direction (dx, dy); 0 for an absent or off-raster edge. */
function edge(domain: WeightedDomain, x: number, y: number, dx: number, dy: number, floor: number): number {
  const nx = x + dx;
  const ny = y + dy;
  if (nx < 0 || ny < 0 || nx >= domain.width || ny >= domain.height) return 0;
  const source = dx === 1 || dy === 1 ? y * domain.width + x : ny * domain.width + nx;
  return edgeValue(dx !== 0 ? domain.conductanceX[source] : domain.conductanceY[source], floor);
}

const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

/** The diagonal of A, `0` on known pixels. */
export function diagonal(domain: WeightedDomain): Float64Array {
  const { width, height, unknown } = domain;
  const floor = minConductanceOf(domain);
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (!unknown[index]) continue;
      let sum = lambdaAt(domain, index);
      for (const [dx, dy] of NEIGHBOURS) sum += edge(domain, x, y, dx, dy, floor);
      out[index] = sum;
    }
  }
  return out;
}

/**
 * `out = A * vector` over `rect` (the whole raster when omitted). Rows outside `rect` and rows of known
 * pixels are left untouched, so tiles can be applied into one buffer and must equal the monolithic
 * result: a tile reads its neighbours' entries of `vector` across the seam, and nothing else.
 */
export function applyOperator(domain: WeightedDomain, vector: ArrayLike<number>, out: Float64Array, rect?: Rect): void {
  const { width, height, unknown } = domain;
  const floor = minConductanceOf(domain);
  const left = Math.max(0, rect?.left ?? 0);
  const top = Math.max(0, rect?.top ?? 0);
  const right = Math.min(width, rect?.right ?? width);
  const bottom = Math.min(height, rect?.bottom ?? height);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const index = y * width + x;
      if (!unknown[index]) {
        out[index] = 0;
        continue;
      }
      const here = vector[index]!;
      let sum = lambdaAt(domain, index) * here;
      for (const [dx, dy] of NEIGHBOURS) {
        const c = edge(domain, x, y, dx, dy, floor);
        if (c === 0) continue;
        const other = (y + dy) * width + (x + dx);
        sum += unknown[other] ? c * (here - vector[other]!) : c * here;
      }
      out[index] = sum;
    }
  }
}

/**
 * The right-hand side. `boundary[q]` is the prescribed value of a known pixel; `anchor[p]` the value
 * the screening term pulls an unknown pixel toward (0 when omitted).
 */
export function assembleRhs(
  domain: WeightedDomain,
  boundary: ArrayLike<number>,
  anchor?: ArrayLike<number> | number
): Float64Array {
  const { width, height, unknown } = domain;
  const floor = minConductanceOf(domain);
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (!unknown[index]) continue;
      const a = anchor === undefined ? 0 : typeof anchor === 'number' ? anchor : anchor[index]!;
      let sum = lambdaAt(domain, index) * a;
      for (const [dx, dy] of NEIGHBOURS) {
        const c = edge(domain, x, y, dx, dy, floor);
        if (c === 0) continue;
        const other = (y + dy) * width + (x + dx);
        if (!unknown[other]) sum += c * boundary[other]!;
      }
      out[index] = sum;
    }
  }
  return out;
}

export type Anchoring = {
  /** Number of connected components of unknown pixels (connected through edges above the floor). */
  componentCount: number;
  /** Component id per pixel, -1 for a known pixel. */
  componentOf: Int32Array;
  /** Ids of components with no known neighbour and no screening: A is singular on them. */
  unanchored: number[];
  /** Number of unknown pixels in the unanchored components. */
  unanchoredPixels: number;
};

/** Label the components of unknown pixels and find the ones nothing constrains. */
export function analyzeAnchoring(domain: WeightedDomain): Anchoring {
  const { width, height, unknown } = domain;
  const floor = minConductanceOf(domain);
  const componentOf = new Int32Array(width * height).fill(-1);
  const anchored: boolean[] = [];
  const sizes: number[] = [];
  const stack: number[] = [];
  let componentCount = 0;

  for (let start = 0; start < width * height; start++) {
    if (!unknown[start] || componentOf[start] !== -1) continue;
    const id = componentCount++;
    let size = 0;
    let isAnchored = false;
    componentOf[start] = id;
    stack.push(start);
    while (stack.length > 0) {
      const index = stack.pop()!;
      size++;
      const x = index % width;
      const y = (index - x) / width;
      if (lambdaAt(domain, index) > 0) isAnchored = true;
      for (const [dx, dy] of NEIGHBOURS) {
        const c = edge(domain, x, y, dx, dy, floor);
        if (c === 0) continue;
        const other = (y + dy) * width + (x + dx);
        if (!unknown[other]) {
          isAnchored = true;
        } else if (componentOf[other] === -1) {
          componentOf[other] = id;
          stack.push(other);
        }
      }
    }
    anchored.push(isAnchored);
    sizes.push(size);
  }

  const unanchored: number[] = [];
  let unanchoredPixels = 0;
  for (let id = 0; id < componentCount; id++) {
    if (anchored[id]) continue;
    unanchored.push(id);
    unanchoredPixels += sizes[id]!;
  }
  return { componentCount, componentOf, unanchored, unanchoredPixels };
}
