/**
 * PEWORK-1168: the Poisson correction against an independent reference.
 *
 * The reference below is written from the definition of the problem, not from the solver: every pixel of the region
 * gets the equation  degree * h(p) - sum of h over its inside 4-neighbours = sum over its usable border 4-neighbours
 * of (destination - guidance),  where a neighbour outside the raster, or whose destination or guidance alpha is zero,
 * is not part of the system (Neumann). A four-connected component with no usable border neighbour at all has no
 * constraint: its correction is exactly zero. Each component is solved by dense Gaussian elimination with partial
 * pivoting.
 *
 * Seeded, small, no timing: the same 300 random rasters and masks run every time. The checks that matter:
 *  - every correction is finite, zero outside the region, and within a loose bound of the reference;
 *  - a component without a usable border is exactly zero, whatever else is in the mask;
 *  - every anchored component equals what the solver returns for that component ALONE (same bits), so an island
 *    elsewhere in the mask cannot change it;
 *  - `converged` is never true unless the residual of the returned correction is small;
 *  - the solve is deterministic;
 *  - a work budget of k iterations per unknown runs exactly k preconditioned conjugate-gradient steps.
 */
import { describe, expect, it } from 'vitest';

import { solvePoissonCorrection, type PoissonCorrection, type PoissonSpan } from '../poisson-blend.ts';

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Scenario = {
  width: number;
  height: number;
  span: PoissonSpan;
  mask: boolean[][];
  destination: Uint8ClampedArray;
  guidanceRgb: number[][];
  /** Guidance alpha per pixel; `undefined` means the guidance does not write alpha (opaque). */
  guidanceAlpha: Array<number | undefined>;
};

const inRaster = (s: Scenario, x: number, y: number) => x >= 0 && y >= 0 && x < s.width && y < s.height;
const isInsideOf = (s: Scenario) => (x: number, y: number) =>
  inRaster(s, x, y) && s.mask[y][x] && x >= s.span.left && x <= s.span.right && y >= s.span.top && y <= s.span.bottom;
const guidanceOf = (s: Scenario) => (x: number, y: number, out: number[]) => {
  const rgb = s.guidanceRgb[y * s.width + x];
  out[0] = rgb[0];
  out[1] = rgb[1];
  out[2] = rgb[2];
  const alpha = s.guidanceAlpha[y * s.width + x];
  if (alpha !== undefined) out[3] = alpha;
};
const solve = (s: Scenario, extra: { workBudget?: number } = {}): PoissonCorrection | null =>
  solvePoissonCorrection({
    width: s.width,
    height: s.height,
    span: s.span,
    isInside: isInsideOf(s),
    destination: s.destination,
    guidance: guidanceOf(s),
    ...extra,
  });

type Component = { pixels: number[]; anchored: boolean };
type Reference = {
  pixels: Array<[number, number]>;
  deg: number[];
  neighbours: number[][];
  rhs: number[][];
  componentOf: number[];
  components: Component[];
  h: number[][];
};

const FOUR: Array<[number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

function reference(s: Scenario): Reference {
  const inside = isInsideOf(s);
  const usable = (x: number, y: number) => {
    if (!(s.destination[(y * s.width + x) * 4 + 3] > 0)) return false;
    const alpha = s.guidanceAlpha[y * s.width + x];
    return alpha === undefined || alpha > 0;
  };
  const indexOf = new Map<number, number>();
  const pixels: Array<[number, number]> = [];
  for (let y = 0; y < s.height; y += 1)
    for (let x = 0; x < s.width; x += 1)
      if (inside(x, y)) {
        indexOf.set(y * s.width + x, pixels.length);
        pixels.push([x, y]);
      }
  const n = pixels.length;
  const deg = new Array<number>(n).fill(0);
  const neighbours: number[][] = pixels.map(() => []);
  const rhs: number[][] = pixels.map(() => [0, 0, 0]);
  const anchors = new Array<number>(n).fill(0);
  pixels.forEach(([x, y], i) => {
    for (const [dx, dy] of FOUR) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inRaster(s, nx, ny)) continue;
      if (inside(nx, ny)) {
        deg[i] += 1;
        neighbours[i].push(indexOf.get(ny * s.width + nx)!);
      } else if (usable(nx, ny)) {
        deg[i] += 1;
        anchors[i] += 1;
        for (let c = 0; c < 3; c += 1)
          rhs[i][c] += s.destination[(ny * s.width + nx) * 4 + c] - s.guidanceRgb[ny * s.width + nx][c];
      }
    }
  });
  const componentOf = new Array<number>(n).fill(-1);
  const components: Component[] = [];
  for (let seed = 0; seed < n; seed += 1) {
    if (componentOf[seed] >= 0) continue;
    const members: number[] = [];
    const stack = [seed];
    componentOf[seed] = components.length;
    while (stack.length) {
      const u = stack.pop()!;
      members.push(u);
      for (const v of neighbours[u])
        if (componentOf[v] < 0) {
          componentOf[v] = components.length;
          stack.push(v);
        }
    }
    components.push({ pixels: members, anchored: members.some((u) => anchors[u] > 0) });
  }
  const h: number[][] = pixels.map(() => [0, 0, 0]);
  for (const component of components) {
    if (!component.anchored) continue;
    const m = component.pixels.length;
    const local = new Map(component.pixels.map((u, k) => [u, k]));
    for (let c = 0; c < 3; c += 1) {
      const a = Array.from({ length: m }, () => new Float64Array(m + 1));
      component.pixels.forEach((u, k) => {
        a[k][k] = deg[u];
        for (const v of neighbours[u]) a[k][local.get(v)!] -= 1;
        a[k][m] = rhs[u][c];
      });
      for (let col = 0; col < m; col += 1) {
        let pivot = col;
        for (let r = col + 1; r < m; r += 1) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
        [a[col], a[pivot]] = [a[pivot], a[col]];
        for (let r = col + 1; r < m; r += 1) {
          const f = a[r][col] / a[col][col];
          for (let k = col; k <= m; k += 1) a[r][k] -= f * a[col][k];
        }
      }
      const x = new Float64Array(m);
      for (let r = m - 1; r >= 0; r -= 1) {
        let acc = a[r][m];
        for (let k = r + 1; k < m; k += 1) acc -= a[r][k] * x[k];
        x[r] = acc / a[r][r];
      }
      component.pixels.forEach((u, k) => {
        h[u][c] = x[k];
      });
    }
  }
  return { pixels, deg, neighbours, rhs, componentOf, components, h };
}

const valueAt = (result: PoissonCorrection, x: number, y: number, c: number) =>
  result.data[((y - result.box.top) * result.boxWidth + (x - result.box.left)) * 3 + c];

/** max |b - A h| over the anchored components, for the correction the solver returned. */
function residualOf(result: PoissonCorrection, ref: Reference): number {
  let worst = 0;
  ref.pixels.forEach(([x, y], i) => {
    if (!ref.components[ref.componentOf[i]].anchored) return;
    for (let c = 0; c < 3; c += 1) {
      let ax = ref.deg[i] * valueAt(result, x, y, c);
      for (const j of ref.neighbours[i]) ax -= valueAt(result, ref.pixels[j][0], ref.pixels[j][1], c);
      worst = Math.max(worst, Math.abs(ref.rhs[i][c] - ax));
    }
  });
  return worst;
}

const MODES = ['blob', 'solid', 'islands', 'islands', 'checker', 'diagonal', 'single', 'ring', 'all'] as const;

function scenario(random: () => number): Scenario {
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const width = int(1, 9);
  const height = int(1, 9);
  const mask = Array.from({ length: height }, () => new Array<boolean>(width).fill(false));
  const rect = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = Math.max(0, y0); y <= Math.min(height - 1, y1); y += 1)
      for (let x = Math.max(0, x0); x <= Math.min(width - 1, x1); x += 1) mask[y][x] = true;
  };
  const mode = pick(MODES);
  if (mode === 'blob') {
    const density = 0.2 + random() * 0.6;
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) mask[y][x] = random() < density;
  } else if (mode === 'solid') rect(int(0, width - 1), int(0, height - 1), int(0, width - 1), int(0, height - 1));
  else if (mode === 'islands')
    for (let i = int(2, 5); i > 0; i -= 1) {
      const x = int(0, width - 1);
      const y = int(0, height - 1);
      rect(x, y, x + int(0, 3), y + int(0, 3));
    }
  else if (mode === 'checker')
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) mask[y][x] = (x + y) % 2 === 0;
  else if (mode === 'diagonal') {
    const x = int(0, Math.max(0, width - 2));
    const y = int(0, Math.max(0, height - 2));
    rect(x, y, x, y);
    rect(x + 1, y + 1, x + 1, y + 1);
  } else if (mode === 'single') mask[int(0, height - 1)][int(0, width - 1)] = true;
  else if (mode === 'ring') {
    rect(0, 0, width - 1, height - 1);
    for (let y = 1; y <= height - 2; y += 1) for (let x = 1; x <= width - 2; x += 1) mask[y][x] = false;
  } else rect(0, 0, width - 1, height - 1);
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1)
      if (mask[y][x]) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
  if (right < 0) [left, top, right, bottom] = [0, 0, width - 1, height - 1];
  const margin = pick([0, 0, 1, 2]);
  const span = { left: left - margin, top: top - margin, right: right + margin, bottom: bottom + margin };
  const destinationAlpha = pick(['opaque', 'opaque', 'sparse', 'sparse', 'partial', 'clear'] as const);
  const guidanceAlphaMode = pick(['opaque', 'opaque', 'sparse', 'partial'] as const);
  const destination = new Uint8ClampedArray(width * height * 4);
  const guidanceRgb: number[][] = [];
  const guidanceAlpha: Array<number | undefined> = [];
  for (let i = 0; i < width * height; i += 1) {
    destination[i * 4] = int(0, 255);
    destination[i * 4 + 1] = int(0, 255);
    destination[i * 4 + 2] = int(0, 255);
    destination[i * 4 + 3] =
      destinationAlpha === 'opaque'
        ? 255
        : destinationAlpha === 'clear'
          ? 0
          : destinationAlpha === 'sparse'
            ? random() < 0.6
              ? 255
              : 0
            : pick([0, 1, 128, 255]);
    guidanceRgb.push([int(0, 255), int(0, 255), int(0, 255)]);
    guidanceAlpha.push(
      guidanceAlphaMode === 'opaque'
        ? undefined
        : guidanceAlphaMode === 'sparse'
          ? random() < 0.7
            ? 255
            : 0
          : pick([0, 3, 255])
    );
  }
  return { width, height, span, mask, destination, guidanceRgb, guidanceAlpha };
}

/** The component alone: the same raster, the span is its own bounding box, only its pixels are inside. */
function componentAlone(s: Scenario, ref: Reference, component: Component): Scenario {
  const own = new Set(component.pixels.map((u) => ref.pixels[u][1] * s.width + ref.pixels[u][0]));
  const xs = component.pixels.map((u) => ref.pixels[u][0]);
  const ys = component.pixels.map((u) => ref.pixels[u][1]);
  const mask = Array.from({ length: s.height }, (_row, y) =>
    Array.from({ length: s.width }, (_cell, x) => own.has(y * s.width + x))
  );
  return {
    ...s,
    mask,
    span: { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) },
  };
}

describe('Poisson correction against an independent reference (PEWORK-1168)', () => {
  const random = mulberry32(20261225);
  const scenarios = Array.from({ length: 300 }, () => scenario(random));
  const solved = scenarios.map((s) => ({ s, ref: reference(s), result: solve(s) }));

  it('exercises every shape of mask it claims to: mixed anchored and unanchored, all unanchored, one component', () => {
    const shapes = solved.map(({ ref }) => {
      const anchored = ref.components.filter((c) => c.anchored).length;
      return { components: ref.components.length, anchored };
    });
    expect(shapes.filter((x) => x.anchored > 0 && x.components > x.anchored).length).toBeGreaterThan(15);
    expect(shapes.filter((x) => x.components > 0 && x.anchored === 0).length).toBeGreaterThan(30);
    expect(shapes.filter((x) => x.components === 1 && x.anchored === 1).length).toBeGreaterThan(60);
    expect(shapes.filter((x) => x.anchored >= 2).length).toBeGreaterThan(30);
  });

  it('matches the reference within a loose bound, is finite, and is zero outside the region', () => {
    for (const { s, ref, result } of solved) {
      if (ref.pixels.length === 0) {
        expect(result).toBeNull();
        continue;
      }
      expect(result).not.toBeNull();
      const inside = isInsideOf(s);
      for (let y = result!.box.top; y <= result!.box.bottom; y += 1)
        for (let x = result!.box.left; x <= result!.box.right; x += 1)
          for (let c = 0; c < 3; c += 1) {
            const value = valueAt(result!, x, y, c);
            expect(Number.isFinite(value)).toBe(true);
            if (!inside(x, y)) expect(value).toBe(0);
          }
      ref.pixels.forEach(([x, y], i) => {
        for (let c = 0; c < 3; c += 1) expect(Math.abs(valueAt(result!, x, y, c) - ref.h[i][c])).toBeLessThan(0.1);
      });
    }
  });

  it('keeps a component without a usable border exactly zero, whatever else the mask holds', () => {
    let checked = 0;
    for (const { ref, result } of solved) {
      if (!result) continue;
      ref.pixels.forEach(([x, y], i) => {
        if (ref.components[ref.componentOf[i]].anchored) return;
        checked += 1;
        for (let c = 0; c < 3; c += 1) expect(valueAt(result, x, y, c)).toBe(0);
      });
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('gives an anchored component exactly what it gets alone, so no other part of the mask can change it', () => {
    let checked = 0;
    for (const { s, ref, result } of solved) {
      if (!result || ref.components.length < 2) continue;
      for (const component of ref.components) {
        if (!component.anchored) continue;
        const alone = solve(componentAlone(s, ref, component))!;
        checked += 1;
        for (const u of component.pixels)
          for (let c = 0; c < 3; c += 1) {
            const [x, y] = ref.pixels[u];
            expect(valueAt(result, x, y, c)).toBe(valueAt(alone, x, y, c));
          }
      }
    }
    expect(checked).toBeGreaterThan(150);
  });

  it('reports converged only for a correction whose residual is small, and is deterministic', () => {
    let convergedCount = 0;
    for (const { s, ref, result } of solved) {
      if (!result) continue;
      const again = solve(s)!;
      expect(Array.from(again.data)).toEqual(Array.from(result.data));
      expect(again.converged).toBe(result.converged);
      if (result.converged) {
        convergedCount += 1;
        // The tolerance is 0.2 / L^2 with L >= 1; the correction is stored as float32.
        expect(residualOf(result, ref)).toBeLessThan(0.2 + 0.01);
      }
    }
    expect(convergedCount).toBeGreaterThan(200);
  });

  // Recorded from the solver that still held a separate preconditioned-residual plane (PEWORK-2316). A change that
  // is meant to move the correction records a new digest; a change to storage alone must not.
  it('returns the recorded correction bytes and convergence at every budget', () => {
    let digest = 0x811c9dc5;
    const mix = (byte: number) => {
      digest = Math.imul(digest ^ byte, 0x01000193) >>> 0;
    };
    for (const { s } of solved)
      for (const workBudget of [undefined, 1, 40, 200]) {
        const result = solve(s, { workBudget });
        if (!result) continue;
        mix(Number(result.converged));
        new Uint8Array(result.data.buffer).forEach(mix);
      }
    expect(digest.toString(16)).toBe('bcacbe34');
  });

  it('is never converged on a tiny work budget unless the residual is already small', () => {
    let unconverged = 0;
    for (const { s, ref } of solved) {
      if (ref.pixels.length === 0) continue;
      const starved = solve(s, { workBudget: 1 })!;
      expect(Array.from(starved.data).every(Number.isFinite)).toBe(true);
      if (starved.converged) expect(residualOf(starved, ref)).toBeLessThan(0.2 + 0.01);
      else unconverged += 1;
    }
    expect(unconverged).toBeGreaterThan(10);
  });
});

describe('Poisson correction shapes whose flood fill must turn back on itself (PEWORK-1168)', () => {
  /** A raster of `rows` strings: `#` is inside the mask, `.` is not; an extra unanchored island is added by the caller. */
  function fromRows(rows: string[], destinationAlpha: (x: number, y: number) => number): Scenario {
    const height = rows.length;
    const width = rows[0].length;
    const mask = rows.map((row) => Array.from(row, (ch) => ch === '#'));
    const destination = new Uint8ClampedArray(width * height * 4);
    const guidanceRgb: number[][] = [];
    for (let y = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        destination[at] = (x * 37 + y * 11) % 200;
        destination[at + 1] = (x * 5 + y * 53) % 200;
        destination[at + 2] = 90;
        destination[at + 3] = destinationAlpha(x, y);
        guidanceRgb.push([7, 3, 1]);
      }
    return {
      width,
      height,
      mask,
      destination,
      guidanceRgb,
      guidanceAlpha: new Array<number | undefined>(width * height).fill(undefined),
      span: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    };
  }

  // The destination is opaque only in the first five columns, so the island on the right has no usable border.
  const nearOnly = (x: number) => (x <= 4 ? 255 : 0);

  const cases: Array<[string, string[]]> = [
    [
      'a U whose second arm is reached only by going up',
      ['.#.#.....', '.#.#.....', '.###.....', '.........', '.......#.'],
    ],
    [
      'an S whose lower bar is reached by going left',
      ['.###.....', '.#.......', '.###.....', '...#.....', '.###...#.'],
    ],
    ['a reversed L whose foot is reached by going left', ['...#.....', '.###.....', '.........', '.......#.']],
    ['a comb with three upward teeth', ['#.#.#....', '#.#.#....', '#####....', '.........', '.......#.']],
  ];

  it.each(cases)('solves %s as one component with a neutral island beside it', (_name, rows) => {
    const s = fromRows(rows, nearOnly);
    const ref = reference(s);
    expect(ref.components.length).toBe(2);
    expect(ref.components.filter((c) => c.anchored).length).toBe(1);
    const result = solve(s)!;
    ref.pixels.forEach(([x, y], i) => {
      for (let c = 0; c < 3; c += 1) expect(Math.abs(valueAt(result, x, y, c) - ref.h[i][c])).toBeLessThan(0.05);
    });
    expect(result.converged).toBe(true);
  });
});

describe('Poisson correction work budget counts conjugate-gradient steps (PEWORK-1168)', () => {
  /** Jacobi-preconditioned CG from the constant start the solver uses, for exactly `count` steps (no early stop). */
  function steps(ref: Reference, count: number): Map<number, number[]> {
    const members = ref.components.find((component) => component.anchored)!.pixels;
    const local = new Map(members.map((u, k) => [u, k]));
    const n = members.length;
    const deg = members.map((u) => ref.deg[u]);
    const adjacent = members.map((u) => ref.neighbours[u].map((v) => local.get(v)!));
    const edges = deg.reduce((a, d, i) => a + d - adjacent[i].length, 0);
    const out = new Map<number, number[]>(members.map((u) => [u, [0, 0, 0]]));
    for (let c = 0; c < 3; c += 1) {
      const b = members.map((u) => ref.rhs[u][c]);
      const start = b.reduce((a, v) => a + v, 0) / edges;
      const apply = (v: number[]) => v.map((value, i) => deg[i] * value - adjacent[i].reduce((a, j) => a + v[j], 0));
      let x = new Array<number>(n).fill(start);
      const ax = apply(x);
      let r = b.map((v, i) => v - ax[i]);
      let z = r.map((v, i) => v / deg[i]);
      let p = [...z];
      let rz = r.reduce((a, v, i) => a + v * z[i], 0);
      for (let k = 0; k < count; k += 1) {
        const ap = apply(p);
        const pap = p.reduce((a, v, i) => a + v * ap[i], 0);
        const alpha = rz / pap;
        x = x.map((v, i) => v + alpha * p[i]);
        r = r.map((v, i) => v - alpha * ap[i]);
        z = r.map((v, i) => v / deg[i]);
        const rzNext = r.reduce((a, v, i) => a + v * z[i], 0);
        const beta = rzNext / rz;
        rz = rzNext;
        p = z.map((v, i) => v + beta * p[i]);
      }
      members.forEach((u, k) => {
        out.get(u)![c] = x[k];
      });
    }
    return out;
  }

  function expectSteps(result: PoissonCorrection, ref: Reference, count: number) {
    const expected = steps(ref, count);
    expect(expected.size).toBe(30);
    for (const [u, values] of expected)
      for (let c = 0; c < 3; c += 1)
        expect(Math.abs(valueAt(result, ref.pixels[u][0], ref.pixels[u][1], c) - values[c])).toBeLessThan(1e-3);
  }

  /** One 6 x 5 block with a border that varies, so it needs many steps; a distant unanchored island is optional. */
  function block(withIsland: boolean): Scenario {
    const width = 12;
    const height = 9;
    const mask = Array.from({ length: height }, (_row, y) =>
      Array.from(
        { length: width },
        (_cell, x) => (x >= 2 && x <= 7 && y >= 2 && y <= 6) || (withIsland && x === 11 && y === 8)
      )
    );
    const destination = new Uint8ClampedArray(width * height * 4);
    const guidanceRgb: number[][] = [];
    for (let y = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        destination[at] = (x * 41 + y * 13) % 211;
        destination[at + 1] = (x * 7 + y * 59) % 223;
        destination[at + 2] = (x * y * 17) % 199;
        destination[at + 3] = x <= 9 ? 255 : 0;
        guidanceRgb.push([20, 30, 40]);
      }
    return {
      width,
      height,
      mask,
      destination,
      guidanceRgb,
      guidanceAlpha: new Array<number | undefined>(width * height).fill(undefined),
      span: { left: 2, top: 2, right: withIsland ? 11 : 7, bottom: withIsland ? 8 : 6 },
    };
  }

  it.each([false, true])('a budget of k iterations per unknown runs k steps (island beside it: %s)', (withIsland) => {
    const s = block(withIsland);
    const ref = reference(s);
    const anchoredPixels = 30;
    for (const k of [1, 2, 3, 5]) {
      const result = solve(s, { workBudget: anchoredPixels * k + (k === 2 ? anchoredPixels - 1 : 0) })!;
      expect(result.converged).toBe(false);
      expectSteps(result, ref, k);
    }
  });

  it('a budget smaller than the unknowns still takes one step', () => {
    const s = block(true);
    const ref = reference(s);
    const result = solve(s, { workBudget: 1 })!;
    expect(result.converged).toBe(false);
    expectSteps(result, ref, 1);
  });
});
