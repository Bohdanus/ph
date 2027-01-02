/**
 * Poisson seamless blending (Perez, Gangnet, Blake 2003) for the healing tools.
 *
 * Seamless cloning solves  laplace(f) = laplace(g)  inside a region with f equal
 * to the destination on the region's border, where g is the guidance (the source
 * being cloned). Writing f = g + h turns that into a plain Laplace problem for the
 * correction h:
 *
 *   laplace(h) = 0 inside the region,   h = destination - guidance on the border.
 *
 * So the result keeps the guidance texture and only adds a smooth (harmonic)
 * colour field that makes the region's edge meet the destination exactly. Solving
 * for h rather than f keeps the guidance term out of the system, so there is no
 * guidance sign to get wrong.
 *
 * The system is symmetric positive definite and is solved with Jacobi-
 * preconditioned conjugate gradients in float64. It stops on the residual, with a
 * tolerance scaled by the region size so the worst-case error stays under a
 * fraction of one 8-bit level; a fixed sweep count would leave large regions
 * un-converged (an interior that is effectively just the unblended guidance).
 *
 * The solve starts from the mean border difference (exact for a flat border) and is bounded
 * by a work budget, so an enormous region degrades to a partly converged answer rather than
 * running unbounded.
 *
 * Neighbours outside the raster are not part of the system (Neumann border), and a
 * region with no neighbour outside it at all has no border to match: its
 * correction is zero.
 */

export type PoissonSpan = { left: number; top: number; right: number; bottom: number };

export type PoissonCorrection = {
  /** Local box the correction covers (the span plus a one-pixel margin, clamped to the raster). */
  box: PoissonSpan;
  /** RGB correction per pixel of `box`, row-major, three floats per pixel; zero outside the region. */
  data: Float32Array;
  boxWidth: number;
  /** Whether every channel reached the residual tolerance within the iteration cap. */
  converged: boolean;
};

export type PoissonCorrectionInput = {
  width: number;
  height: number;
  /** Pixels that may be solved for; clipped to the raster. */
  span: PoissonSpan;
  /** Whether a pixel of the span belongs to the region. */
  isInside: (x: number, y: number) => boolean;
  /** Destination RGBA bytes of the whole raster (read on the region's border only). */
  destination: Uint8ClampedArray;
  /**
   * Guidance colour at any raster pixel, written into `out` as r, g, b and, optionally, alpha in
   * `out[3]` (omitted means opaque). A border pixel whose guidance or destination alpha is zero
   * carries no colour information, so it is left out of the border (like the raster edge) rather
   * than pulling the interior toward its meaningless RGB 0.
   */
  guidance: (x: number, y: number, out: number[]) => void;
  /**
   * Upper bound on solver work (unknowns x iterations, per channel). A very large region stops
   * early with `converged: false` instead of stalling the UI; the warm start keeps that partial
   * result close to the answer. Defaults to {@link DEFAULT_WORK_BUDGET}.
   */
  workBudget?: number;
};

export const DEFAULT_WORK_BUDGET = 3e8;

/** Residual tolerance that bounds the error to ~0.025 level: ||A^-1|| <= L^2 / 8 for a box of side L. */
const toleranceFor = (longSide: number): number => 0.2 / Math.max(1, longSide * longSide);

const solveChannel = (
  inside: Uint8Array,
  index: Int32Array,
  members: Int32Array,
  boxWidth: number,
  degree: Uint8Array,
  // The right-hand side on entry, consumed: it is worked in place into the residual.
  r: Float64Array,
  tolerance: number,
  maxIterations: number,
  start: number
): { solution: Float64Array; converged: boolean } => {
  const count = members.length;
  const x = new Float64Array(count).fill(start);
  const p = new Float64Array(count);
  // One plane for both halves of a step: the product A p, then, once each value of it has been read, the
  // preconditioned residual r / degree. The next product overwrites every slot.
  const scratch = new Float64Array(count);

  // r = b - A x0 for the constant start value: A x0 at a node is start * (its border-neighbour count).
  if (start !== 0) {
    for (let i = 0; i < count; i += 1) {
      const local = members[i];
      const insideNeighbours =
        Number(inside[local - 1] !== 0) +
        Number(inside[local + 1] !== 0) +
        Number(inside[local - boxWidth] !== 0) +
        Number(inside[local + boxWidth] !== 0);
      r[i] -= start * (degree[local] - insideNeighbours);
    }
  }

  let rz = 0;
  let residual = 0;
  for (let i = 0; i < count; i += 1) {
    p[i] = r[i] / degree[members[i]];
    rz += r[i] * p[i];
    residual = Math.max(residual, Math.abs(r[i]));
  }
  if (residual <= tolerance) return { solution: x, converged: true };

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let pap = 0;
    for (let i = 0; i < count; i += 1) {
      const local = members[i];
      let value = degree[local] * p[i];
      if (inside[local - 1]) value -= p[index[local - 1]];
      if (inside[local + 1]) value -= p[index[local + 1]];
      if (inside[local - boxWidth]) value -= p[index[local - boxWidth]];
      if (inside[local + boxWidth]) value -= p[index[local + boxWidth]];
      scratch[i] = value;
      pap += p[i] * value;
    }
    if (!(pap > 0)) return { solution: x, converged: false };
    const alpha = rz / pap;
    residual = 0;
    let rzNext = 0;
    for (let i = 0; i < count; i += 1) {
      x[i] += alpha * p[i];
      r[i] -= alpha * scratch[i];
      scratch[i] = r[i] / degree[members[i]];
      rzNext += r[i] * scratch[i];
      residual = Math.max(residual, Math.abs(r[i]));
    }
    if (residual <= tolerance) return { solution: x, converged: true };
    const beta = rzNext / rz;
    rz = rzNext;
    for (let i = 0; i < count; i += 1) p[i] = scratch[i] + beta * p[i];
  }
  return { solution: x, converged: false };
};

/**
 * RGB correction that makes `guidance` meet `destination` seamlessly across the
 * region's border. Returns null when the span is empty or no pixel is inside.
 */
export const solvePoissonCorrection = (input: PoissonCorrectionInput): PoissonCorrection | null => {
  const { width, height, destination, guidance, isInside } = input;
  const box: PoissonSpan = {
    left: Math.max(0, input.span.left - 1),
    top: Math.max(0, input.span.top - 1),
    right: Math.min(width - 1, input.span.right + 1),
    bottom: Math.min(height - 1, input.span.bottom + 1),
  };
  const boxWidth = box.right - box.left + 1;
  const boxHeight = box.bottom - box.top + 1;
  if (!(boxWidth > 0 && boxHeight > 0)) return null;

  // One extra column/row of padding so neighbour lookups never leave the array.
  const stride = boxWidth + 2;
  const paddedLength = stride * (boxHeight + 2);
  const inside = new Uint8Array(paddedLength);
  const index = new Int32Array(paddedLength).fill(-1);
  let count = 0;
  const spanLeft = Math.max(input.span.left, box.left);
  const spanRight = Math.min(input.span.right, box.right);
  const spanTop = Math.max(input.span.top, box.top);
  const spanBottom = Math.min(input.span.bottom, box.bottom);
  for (let y = spanTop; y <= spanBottom; y += 1) {
    for (let x = spanLeft; x <= spanRight; x += 1) {
      if (!isInside(x, y)) continue;
      const local = (y - box.top + 1) * stride + (x - box.left + 1);
      inside[local] = 1;
      index[local] = count;
      count += 1;
    }
  }
  if (count === 0) return null;

  const degree = new Uint8Array(paddedLength);
  const rhs = [new Float64Array(count), new Float64Array(count), new Float64Array(count)];
  const rgb = [0, 0, 0, 255];
  let borderNodes = 0;
  /** Adds the neighbour as a border node; false when it has no usable colour (transparent). */
  const addBorder = (nx: number, ny: number, i: number): boolean => {
    const at = (ny * width + nx) * 4;
    if (!(destination[at + 3] > 0)) return false;
    rgb[3] = 255;
    guidance(nx, ny, rgb);
    if (!(rgb[3] > 0)) return false;
    for (let c = 0; c < 3; c += 1) rhs[c][i] += destination[at + c] - rgb[c];
    borderNodes += 1;
    return true;
  };
  for (let y = spanTop; y <= spanBottom; y += 1) {
    for (let x = spanLeft; x <= spanRight; x += 1) {
      const local = (y - box.top + 1) * stride + (x - box.left + 1);
      if (!inside[local]) continue;
      const i = index[local];
      const neighbours: Array<[number, number, number]> = [
        [x - 1, y, local - 1],
        [x + 1, y, local + 1],
        [x, y - 1, local - stride],
        [x, y + 1, local + stride],
      ];
      for (const [nx, ny, nLocal] of neighbours) {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if (!inside[nLocal] && !addBorder(nx, ny, i)) continue;
        degree[local] += 1;
      }
    }
  }

  const data = new Float32Array(boxWidth * boxHeight * 3);
  if (borderNodes === 0) return { box, data, boxWidth, converged: true };

  // Iterations times unknowns stays inside the work budget, with at least one iteration for any solve.
  const iterationCap = (longSide: number, unknowns: number): number =>
    Math.max(1, Math.min(10 * longSide + 200, Math.floor((input.workBudget ?? DEFAULT_WORK_BUDGET) / unknowns)));
  // A mask can contain disconnected islands. An island without a usable border has no
  // Dirichlet constraint: its neutral correction is zero, and including it in CG makes
  // the system singular. Discover four-connected components using the existing mask;
  // 2 means visited, while any nonzero value still denotes an inside pixel.
  const members = new Int32Array(count);
  // Brush masks usually have one overlapping run per row. Prove connectivity with a
  // linear scan in that case, avoiding a flood fill on every interactive stroke.
  const connectedRows = (): boolean => {
    let previousStart = -1;
    let previousEnd = -1;
    let sawRow = false;
    for (let y = 1; y <= boxHeight; y += 1) {
      let start = -1;
      let end = -1;
      for (let x = 1; x <= boxWidth; x += 1) {
        if (!inside[y * stride + x]) continue;
        if (start < 0) start = x;
        else if (x !== end + 1) return false;
        end = x;
      }
      if (start >= 0) {
        if (sawRow && (previousStart < 0 || start > previousEnd || end < previousStart)) return false;
        sawRow = true;
      }
      previousStart = start;
      previousEnd = end;
    }
    return true;
  };
  /** Floods one component into `members` from index `from`; returns the index after its last pixel. */
  const visit = (seed: number, from: number): number => {
    let tail = from;
    const enqueue = (local: number) => {
      if (inside[local] !== 1) return;
      inside[local] = 2;
      members[tail++] = local;
    };
    enqueue(seed);
    for (let head = from; head < tail; head += 1) {
      const local = members[head];
      enqueue(local - 1);
      enqueue(local + 1);
      enqueue(local - stride);
      enqueue(local + stride);
    }
    return tail;
  };
  let first = 0;
  while (inside[first] !== 1) first += 1;
  const firstCount = connectedRows() ? count : visit(first, 0);
  let converged = true;
  if (firstCount === count) {
    // Keep the original row-major ordering and arithmetic for the common connected case.
    for (let local = 0; local < inside.length; local += 1) if (inside[local]) members[index[local]] = local;
    const longSide = Math.max(boxWidth, boxHeight);
    const tolerance = toleranceFor(longSide);
    const maxIterations = iterationCap(longSide, count);
    for (let c = 0; c < 3; c += 1) {
      let borderSum = 0;
      for (let i = 0; i < count; i += 1) borderSum += rhs[c][i];
      const result = solveChannel(
        inside,
        index,
        members,
        stride,
        degree,
        rhs[c],
        tolerance,
        maxIterations,
        borderSum / borderNodes
      );
      converged &&= result.converged;
      for (let i = 0; i < count; i += 1) {
        const local = members[i];
        const pixel = (Math.floor(local / stride) - 1) * boxWidth + (local % stride) - 1;
        data[pixel * 3 + c] = result.solution[i];
      }
    }
  } else {
    // Every component is found before any is solved: only anchored ones are solved, so only they share
    // the work budget, and an island without a border cannot take iterations away from them.
    type Anchored = { from: number; to: number; edges: number; longSide: number };
    const anchored: Anchored[] = [];
    let anchoredPixels = 0;
    const consider = (from: number, to: number) => {
      const component = members.subarray(from, to).sort();
      let edges = 0;
      let minX = stride;
      let maxX = 0;
      for (const local of component) {
        const neighbours =
          Number(inside[local - 1] !== 0) +
          Number(inside[local + 1] !== 0) +
          Number(inside[local - stride] !== 0) +
          Number(inside[local + stride] !== 0);
        edges += degree[local] - neighbours;
        minX = Math.min(minX, local % stride);
        maxX = Math.max(maxX, local % stride);
      }
      if (edges === 0) return;
      // The sides of the box this component would get as the whole mask, so that its tolerance and cap
      // do not depend on how far away other components are. Sorted members give the first and last row.
      const boxWide = Math.min(width - 1, box.left + maxX) - Math.max(0, box.left + minX - 2) + 1;
      const minY = Math.floor(component[0] / stride);
      const maxY = Math.floor(component[component.length - 1] / stride);
      const boxTall = Math.min(height - 1, box.top + maxY) - Math.max(0, box.top + minY - 2) + 1;
      anchored.push({ from, to, edges, longSide: Math.max(boxWide, boxTall) });
      anchoredPixels += to - from;
    };
    let filled = firstCount;
    consider(0, filled);
    for (let local = first + 1; local < inside.length; local += 1) {
      if (inside[local] !== 1) continue;
      const from = filled;
      filled = visit(local, from);
      consider(from, filled);
    }
    for (const { from, to, edges, longSide } of anchored) {
      const component = members.subarray(from, to);
      const size = component.length;
      // Gather the original right-hand sides before remapping indices for this component.
      const componentRhs = rhs.map((channel) => Float64Array.from(component, (local) => channel[index[local]]));
      for (let i = 0; i < size; i += 1) index[component[i]] = i;
      for (let c = 0; c < 3; c += 1) {
        let sum = 0;
        for (const value of componentRhs[c]) sum += value;
        const result = solveChannel(
          inside,
          index,
          component,
          stride,
          degree,
          componentRhs[c],
          toleranceFor(longSide),
          iterationCap(longSide, anchoredPixels),
          sum / edges
        );
        converged &&= result.converged;
        for (let i = 0; i < size; i += 1) {
          const local = component[i];
          const pixel = (Math.floor(local / stride) - 1) * boxWidth + (local % stride) - 1;
          data[pixel * 3 + c] = result.solution[i];
        }
      }
    }
  }
  return { box, data, boxWidth, converged };
};

/** Correction for one pixel of a solved region; zero when the pixel is outside the solved box. */
export const correctionAt = (correction: PoissonCorrection, x: number, y: number, channel: number): number => {
  const { box } = correction;
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return 0;
  return correction.data[((y - box.top) * correction.boxWidth + (x - box.left)) * 3 + channel];
};
