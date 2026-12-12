import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FOLDOVER_MIN_DETERMINANT,
  LIQUIFY_OUTSIDE_DISPLACEMENT,
  composeDisplacement,
  warpWithField,
  type RasterLike,
} from '../liquify-field.ts';
import {
  MAX_MESH_FRAME_SIDE,
  MAX_MESH_PATCHES_PER_AXIS,
  MESH_WARP_VERSION,
  MeshInverter,
  MeshWarpError,
  analyzeMeshForward,
  analyzeMeshFoldover,
  assertMeshWarp,
  bilinearMeshWarp,
  controlPoint,
  createMeshWarp,
  decodeMeshWarp,
  encodeMeshWarp,
  evaluateMesh,
  isIdentityMesh,
  meshEquals,
  meshWarpField,
  moveControlPoint,
  moveNodeWithHandles,
  netColumns,
  netRows,
  validateMeshWarp,
  type MeshWarp,
} from '../mesh-warp.ts';

const codeOf = (run: () => unknown): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof MeshWarpError ? error.code : `other:${String(error)}`;
  }
};

/** A deterministic generator for the seeded tests. */
const generator = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 0) / 4294967296;
  };
};

const raster = (
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number]
): RasterLike => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { data, width, height };
};

const smooth = (width: number, height: number) =>
  raster(width, height, (x, y) => [
    Math.round(128 + 100 * Math.sin(x * 0.11) * Math.cos(y * 0.09)),
    Math.round(60 + 3 * x),
    Math.round(30 + 4 * y),
    255,
  ]);

const checker = (width: number, height: number) =>
  raster(width, height, (x, y) => {
    const on = (x + y) % 2 === 0 ? 255 : 0;
    return [on, on, on, 255];
  });

const maxChannelDifference = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
  return worst;
};

const meanChannelDifference = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
};

/** The stated tolerance between one composed resample and resampling twice, on a smooth image. */
const SMOOTH_MAX_DIFFERENCE = 8;
const SMOOTH_MEAN_DIFFERENCE = 0.05;

/** Every control point of `mesh` moved by `fn`. */
const mapNet = (mesh: MeshWarp, fn: (x: number, y: number, row: number, col: number) => [number, number]): MeshWarp => {
  const nx = netColumns(mesh.cols);
  const net = mesh.net.slice();
  for (let i = 0; i < netRows(mesh.rows); i++) {
    for (let j = 0; j < nx; j++) {
      const [x, y] = fn(net[(i * nx + j) * 2]!, net[(i * nx + j) * 2 + 1]!, i, j);
      net[(i * nx + j) * 2] = x;
      net[(i * nx + j) * 2 + 1] = y;
    }
  }
  return { ...mesh, net };
};

const at = new Float64Array(6);
const forward = (mesh: MeshWarp, u: number, v: number): { x: number; y: number } => {
  evaluateMesh(mesh, u, v, at);
  return { x: at[0]!, y: at[1]! };
};

describe('the identity net and the evaluator', () => {
  it('evenly spaced controls 0, 1/3, 2/3, 1 are the identity: 0.5 at 0.5 and 0.25 at 0.25', () => {
    const unit = createMeshWarp(1, 1, 1, 1);
    expect(forward(unit, 0.5, 0.5).x).toBeCloseTo(0.5, 15);
    expect(forward(unit, 0.25, 0.75).x).toBeCloseTo(0.25, 15);
    expect(forward(unit, 0.25, 0.75).y).toBeCloseTo(0.75, 15);
    expect(Array.from(createMeshWarp(3, 3, 1, 1).net.slice(0, 8))).toEqual([0, 0, 1, 0, 2, 0, 3, 0]);
  });

  it('evaluates to (u * width, v * height) with derivatives (width, 0, 0, height), for any patch count', () => {
    for (const [rows, cols] of [
      [1, 1],
      [2, 3],
      [5, 4],
    ] as const) {
      const mesh = createMeshWarp(300, 200, rows, cols);
      for (let i = 0; i <= 20; i++) {
        for (let j = 0; j <= 20; j++) {
          evaluateMesh(mesh, i / 20, j / 20, at);
          expect(at[0]).toBeCloseTo((300 * i) / 20, 9);
          expect(at[1]).toBeCloseTo((200 * j) / 20, 9);
          expect(at[2]).toBeCloseTo(300, 9);
          expect(at[3]).toBeCloseTo(0, 9);
          expect(at[4]).toBeCloseTo(0, 9);
          expect(at[5]).toBeCloseTo(200, 9);
        }
      }
    }
  });

  it('clamps the source point to the frame', () => {
    const mesh = createMeshWarp(100, 50, 2, 2);
    expect(forward(mesh, -3, 7)).toEqual(forward(mesh, 0, 1));
  });

  it('the analytic derivatives match central differences on a bent mesh', () => {
    const bent = moveNodeWithHandles(createMeshWarp(120, 90, 2, 3), 1, 2, { x: 100, y: 25 });
    for (const [u, v] of [
      [0.13, 0.41],
      [0.5, 0.5],
      [0.77, 0.2],
      [0.34, 0.9],
    ] as const) {
      evaluateMesh(bent, u, v, at);
      const h = 1e-6;
      const a = forward(bent, u + h, v);
      const b = forward(bent, u - h, v);
      const c = forward(bent, u, v + h);
      const d = forward(bent, u, v - h);
      evaluateMesh(bent, u, v, at);
      expect(at[2]).toBeCloseTo((a.x - b.x) / (2 * h), 3);
      expect(at[4]).toBeCloseTo((a.y - b.y) / (2 * h), 3);
      expect(at[3]).toBeCloseTo((c.x - d.x) / (2 * h), 3);
      expect(at[5]).toBeCloseTo((c.y - d.y) / (2 * h), 3);
    }
  });

  it('is continuous across a patch boundary', () => {
    const bent = moveNodeWithHandles(createMeshWarp(120, 90, 2, 2), 1, 1, { x: 70, y: 40 });
    const left = forward(bent, 0.5 - 1e-12, 0.3);
    const right = forward(bent, 0.5, 0.3);
    expect(Math.abs(left.x - right.x)).toBeLessThan(1e-9);
    expect(Math.abs(left.y - right.y)).toBeLessThan(1e-9);
  });
});

describe('bilinear meshes', () => {
  it('a patch is exactly the bilinear interpolation of its corners', () => {
    const nodes = [3, 2, 52, -4, -6, 40, 57, 44]; // 1 x 1 patches: P00, P10 (right), P01 (down), P11
    const mesh = bilinearMeshWarp(50, 40, 1, 1, nodes);
    for (let i = 0; i <= 10; i++) {
      for (let j = 0; j <= 10; j++) {
        const u = i / 10;
        const v = j / 10;
        const x = nodes[0]! * (1 - u) * (1 - v) + nodes[2]! * u * (1 - v) + nodes[4]! * (1 - u) * v + nodes[6]! * u * v;
        const y = nodes[1]! * (1 - u) * (1 - v) + nodes[3]! * u * (1 - v) + nodes[5]! * (1 - u) * v + nodes[7]! * u * v;
        const f = forward(mesh, u, v);
        expect(f.x).toBeCloseTo(x, 9);
        expect(f.y).toBeCloseTo(y, 9);
      }
    }
  });

  it('neighbouring bilinear patches agree on their shared edge', () => {
    const rows = 2;
    const cols = 3;
    const rand = generator(5);
    const nodes: number[] = [];
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) nodes.push((90 * c) / cols + rand() * 8, (60 * r) / rows + rand() * 8);
    }
    const mesh = bilinearMeshWarp(90, 60, rows, cols, nodes);
    for (let k = 0; k <= 8; k++) {
      const v = k / 8;
      const a = forward(mesh, 1 / 3 - 1e-13, v);
      const b = forward(mesh, 1 / 3, v);
      expect(Math.abs(a.x - b.x)).toBeLessThan(1e-9);
      expect(Math.abs(a.y - b.y)).toBeLessThan(1e-9);
    }
  });

  it('with identity nodes it is the identity mesh', () => {
    const nodes: number[] = [];
    for (let r = 0; r <= 2; r++) for (let c = 0; c <= 2; c++) nodes.push((60 * c) / 2, (40 * r) / 2);
    const mesh = bilinearMeshWarp(60, 40, 2, 2, nodes);
    expect(isIdentityMesh(mesh, 1e-12)).toBe(true);
  });

  it('refuses a node list of the wrong length', () => {
    expect(codeOf(() => bilinearMeshWarp(10, 10, 1, 1, [0, 0, 1, 1]))).toBe('net-length');
    expect(codeOf(() => bilinearMeshWarp(10, 10, 1, 1, [0, 0, 10, 0, 0, 10, 10, Number.NaN]))).toBe('non-finite');
  });
});

describe('validation, limits and errors', () => {
  it('refuses a frame or grid outside the limits, with a named code', () => {
    expect(codeOf(() => createMeshWarp(0, 10, 1, 1))).toBe('frame');
    expect(codeOf(() => createMeshWarp(10, 0, 1, 1))).toBe('frame');
    expect(codeOf(() => createMeshWarp(10.5, 10, 1, 1))).toBe('frame');
    expect(codeOf(() => createMeshWarp(MAX_MESH_FRAME_SIDE + 1, 10, 1, 1))).toBe('frame');
    expect(codeOf(() => createMeshWarp(Number.NaN, 10, 1, 1))).toBe('frame');
    expect(codeOf(() => createMeshWarp(10, 10, 0, 1))).toBe('grid');
    expect(codeOf(() => createMeshWarp(10, 10, 1, MAX_MESH_PATCHES_PER_AXIS + 1))).toBe('grid');
    expect(codeOf(() => createMeshWarp(10, 10, 1.5, 1))).toBe('grid');
    expect(codeOf(() => createMeshWarp(MAX_MESH_FRAME_SIDE, MAX_MESH_FRAME_SIDE, 1, 1))).toBeNull();
  });

  it('the largest grid is 97 x 97 control points', () => {
    const mesh = createMeshWarp(64, 64, MAX_MESH_PATCHES_PER_AXIS, MAX_MESH_PATCHES_PER_AXIS);
    expect(netColumns(MAX_MESH_PATCHES_PER_AXIS)).toBe(97);
    expect(mesh.net.byteLength).toBe(2 * 97 * 97 * 8);
    expect(validateMeshWarp(mesh)).toEqual([]);
  });

  it('reports a wrong version, a wrong net length and a non-finite entry', () => {
    const mesh = createMeshWarp(20, 10, 1, 1);
    expect(validateMeshWarp({ ...mesh, version: 2 as unknown as 1 }).map((i) => i.code)).toEqual(['version']);
    expect(validateMeshWarp({ ...mesh, net: new Float64Array(5) }).map((i) => i.code)).toEqual(['net-length']);
    expect(validateMeshWarp({ ...mesh, net: [] as unknown as Float64Array }).map((i) => i.code)).toEqual([
      'net-length',
    ]);
    // A plain array of the right length is still not a Float64Array.
    expect(
      validateMeshWarp({ ...mesh, net: Array.from(mesh.net) as unknown as Float64Array }).map((i) => i.code)
    ).toEqual(['net-length']);
    // A wrong length is reported alone, even when the entries are not finite either.
    expect(validateMeshWarp({ ...mesh, net: new Float64Array(5).fill(Number.NaN) }).map((i) => i.code)).toEqual([
      'net-length',
    ]);
    const bad = mesh.net.slice();
    bad[3] = Number.NaN;
    expect(validateMeshWarp({ ...mesh, net: bad }).map((i) => i.code)).toEqual(['non-finite']);
    bad[3] = Infinity;
    expect(codeOf(() => assertMeshWarp({ ...mesh, net: bad }))).toBe('non-finite');
    expect(MESH_WARP_VERSION).toBe(1);
  });

  it('collects the frame and grid problems together', () => {
    const issues = validateMeshWarp({ ...createMeshWarp(10, 10, 1, 1), width: 0, rows: 0 });
    expect(issues.map((i) => i.code)).toEqual(['frame', 'grid']);
  });
});

describe('the identity mesh is a no-op, bit for bit', () => {
  it('gives the exact zero field without solving a pixel', () => {
    const mesh = createMeshWarp(40, 30, 3, 2);
    expect(isIdentityMesh(mesh)).toBe(true);
    const { field, stats } = meshWarpField(mesh);
    expect(stats).toEqual({
      pixels: 1200,
      inside: 1200,
      outside: 0,
      failed: 0,
      iterations: 0,
      fallbacks: 0,
      maxResidual: 0,
      identity: true,
    });
    expect(field.dirty).toBeNull();
    expect(field.data.every((v) => v === 0)).toBe(true);
  });

  it('warping a smooth image and a checkerboard with it returns the same bytes', () => {
    const { field } = meshWarpField(createMeshWarp(40, 30, 3, 2));
    for (const image of [smooth(40, 30), checker(40, 30)]) {
      expect(Array.from(warpWithField(image, field))).toEqual(Array.from(image.data));
    }
  });

  it('a net that is the identity to 1e-12 solves, and warps to the same bytes', () => {
    const rand = generator(11);
    const mesh = mapNet(createMeshWarp(40, 30, 2, 2), (x, y) => [
      x + (rand() - 0.5) * 2e-12,
      y + (rand() - 0.5) * 2e-12,
    ]);
    expect(isIdentityMesh(mesh)).toBe(false);
    expect(isIdentityMesh(mesh, 1e-11)).toBe(true);
    const { field, stats } = meshWarpField(mesh);
    expect(stats.identity).toBe(false);
    expect(stats.failed).toBe(0);
    expect(Math.max(...Array.from(field.data).map(Math.abs))).toBeLessThan(1e-6);
    for (const image of [smooth(40, 30), checker(40, 30)]) {
      expect(Array.from(warpWithField(image, field))).toEqual(Array.from(image.data));
    }
  });

  it('one control point off by a pixel is not the identity', () => {
    const mesh = moveControlPoint(createMeshWarp(40, 30, 1, 1), 1, 1, { x: 14.33, y: 10 });
    expect(isIdentityMesh(mesh)).toBe(false);
    expect(isIdentityMesh(mesh, 0.5)).toBe(false);
    expect(isIdentityMesh(mesh, 2)).toBe(true);
  });
});

describe('a translation', () => {
  const frame = { width: 40, height: 30 };
  const mesh = mapNet(createMeshWarp(frame.width, frame.height, 2, 2), (x, y) => [x + 3, y - 2]);

  it('moves every covered pixel by exactly (-3, +2) in the backward field and classifies the rest as outside', () => {
    const { field, stats } = meshWarpField(mesh);
    expect(stats).toMatchObject({ pixels: 1200, inside: 1036, outside: 164, failed: 0, identity: false });
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const dx = field.data[(y * frame.width + x) * 2]!;
        const dy = field.data[(y * frame.width + x) * 2 + 1]!;
        const covered = x >= 3 && y <= 27;
        if (covered) {
          expect(Math.abs(dx + 3)).toBeLessThan(1e-5);
          expect(Math.abs(dy - 2)).toBeLessThan(1e-5);
        } else {
          expect(dx).toBe(LIQUIFY_OUTSIDE_DISPLACEMENT);
          expect(dy).toBe(LIQUIFY_OUTSIDE_DISPLACEMENT);
        }
      }
    }
  });

  it('resampling shifts the image by whole pixels and leaves the uncovered strip transparent', () => {
    const source = smooth(frame.width, frame.height);
    const { field } = meshWarpField(mesh);
    const out = warpWithField(source, field);
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const o = (y * frame.width + x) * 4;
        if (x >= 3 && y <= 27) {
          const s = ((y + 2) * frame.width + (x - 3)) * 4;
          expect(Array.from(out.slice(o, o + 4))).toEqual(Array.from(source.data.slice(s, s + 4)));
        } else {
          expect(Array.from(out.slice(o, o + 4))).toEqual([0, 0, 0, 0]);
        }
      }
    }
  });
});

/** The inverse of a bilinear patch by the quadratic formula, an oracle that shares no code with the solver. */
const inverseBilinear = (
  corners: { p00: [number, number]; p10: [number, number]; p01: [number, number]; p11: [number, number] },
  px: number,
  py: number
): { u: number; v: number } | null => {
  const { p00, p10, p01, p11 } = corners;
  const e = [p10[0] - p00[0], p10[1] - p00[1]];
  const f = [p01[0] - p00[0], p01[1] - p00[1]];
  const g = [p00[0] - p10[0] - p01[0] + p11[0], p00[1] - p10[1] - p01[1] + p11[1]];
  const h = [px - p00[0], py - p00[1]];
  const cross = (a: number[], b: number[]) => a[0]! * b[1]! - a[1]! * b[0]!;
  const k2 = cross(g, f);
  const k1 = cross(e, f) + cross(h, g);
  const k0 = cross(h, e);
  const candidates: number[] = [];
  if (Math.abs(k2) < 1e-12) candidates.push(-k0 / k1);
  else {
    const disc = k1 * k1 - 4 * k2 * k0;
    if (disc < 0) return null;
    const root = Math.sqrt(disc);
    candidates.push((-k1 - root) / (2 * k2), (-k1 + root) / (2 * k2));
  }
  for (const v of candidates) {
    const denominator = e[0]! + g[0]! * v;
    const u =
      Math.abs(denominator) > 1e-12 ? (h[0]! - f[0]! * v) / denominator : (h[1]! - f[1]! * v) / (e[1]! + g[1]! * v);
    if (v >= -1e-9 && v <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) return { u, v };
  }
  return null;
};

describe('the backward solver against independent oracles', () => {
  it('moving one corner of a bilinear patch: every pixel agrees with the quadratic-formula inverse', () => {
    const width = 48;
    const height = 36;
    const corners = {
      p00: [0, 0] as [number, number],
      p10: [width, 0] as [number, number],
      p01: [0, height] as [number, number],
      p11: [width + 10, height + 5] as [number, number],
    };
    const mesh = bilinearMeshWarp(width, height, 1, 1, [0, 0, width, 0, 0, height, width + 10, height + 5]);
    const inverter = new MeshInverter(mesh);
    let inside = 0;
    let outside = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const want = inverseBilinear(corners, x + 0.5, y + 0.5);
        const got = inverter.solve(x + 0.5, y + 0.5);
        if (want) {
          inside++;
          expect(got.status).toBe('inside');
          expect(Math.abs(got.u - want.u)).toBeLessThan(1e-6);
          expect(Math.abs(got.v - want.v)).toBeLessThan(1e-6);
        } else {
          outside++;
          expect(got.status).not.toBe('inside');
        }
      }
    }
    expect(inside).toBe(width * height); // the moved corner only grows the quad, so every pixel is covered
    expect(outside).toBe(0);
  });

  it('shrinking a bilinear patch leaves a covered region the oracle and the solver agree on', () => {
    const width = 48;
    const height = 36;
    const corners = {
      p00: [6, 4] as [number, number],
      p10: [40, 8] as [number, number],
      p01: [2, 30] as [number, number],
      p11: [37, 33] as [number, number],
    };
    const mesh = bilinearMeshWarp(width, height, 1, 1, [6, 4, 40, 8, 2, 30, 37, 33]);
    const inverter = new MeshInverter(mesh);
    let inside = 0;
    let outside = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const want = inverseBilinear(corners, x + 0.5, y + 0.5);
        const got = inverter.solve(x + 0.5, y + 0.5);
        if (want) {
          inside++;
          expect(got.status, `pixel ${x},${y}`).toBe('inside');
          expect(Math.abs(got.u - want.u)).toBeLessThan(1e-6);
          expect(Math.abs(got.v - want.v)).toBeLessThan(1e-6);
        } else {
          outside++;
          expect(got.status, `pixel ${x},${y}`).toBe('outside');
        }
      }
    }
    // The oracle and the solver agreed on every pixel above, so these are the oracle's own counts.
    expect(inside).toBe(893);
    expect(outside).toBe(835);
  });

  it('a bicubic bend finds the same preimage as a dense search, and F(M(p)) = p', () => {
    const width = 48;
    const height = 36;
    let mesh = createMeshWarp(width, height, 1, 1);
    mesh = moveControlPoint(mesh, 1, 1, { x: 10, y: 22 });
    mesh = moveControlPoint(mesh, 1, 2, { x: 30, y: 4 });
    mesh = moveControlPoint(mesh, 2, 1, { x: 22, y: 20 });
    mesh = moveControlPoint(mesh, 2, 2, { x: 40, y: 14 });
    expect(analyzeMeshForward(mesh, { samplesPerPatchAxis: 24 }).foldedSamples).toBe(0);

    const grid = 240;
    const image: Array<{ x: number; y: number }> = [];
    for (let j = 0; j <= grid; j++) for (let i = 0; i <= grid; i++) image.push(forward(mesh, i / grid, j / grid));
    const inverter = new MeshInverter(mesh);
    const rand = generator(3);
    let checked = 0;
    for (let n = 0; n < 400; n++) {
      const px = rand() * width;
      const py = rand() * height;
      const got = inverter.solve(px, py);
      let nearest = Infinity;
      let nearestIndex = 0;
      for (let k = 0; k < image.length; k++) {
        const d = Math.hypot(image[k]!.x - px, image[k]!.y - py);
        if (d < nearest) {
          nearest = d;
          nearestIndex = k;
        }
      }
      if (nearest > 0.5) {
        expect(got.status).not.toBe('inside'); // far from the image of the mesh
        continue;
      }
      expect(got.status).toBe('inside');
      checked++;
      const f = forward(mesh, got.u, got.v);
      expect(Math.hypot(f.x - px, f.y - py)).toBeLessThan(1e-6);
      expect(Math.abs(got.u - (nearestIndex % (grid + 1)) / grid)).toBeLessThan(3 / grid);
      expect(Math.abs(got.v - Math.floor(nearestIndex / (grid + 1)) / grid)).toBeLessThan(3 / grid);
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('a random 3 x 3 mesh round-trips every pixel it covers, and counts every pixel exactly once', () => {
    const rand = generator(21);
    const base = createMeshWarp(60, 45, 3, 3);
    const mesh = mapNet(base, (x, y) => [x + (rand() - 0.5) * 2.5, y + (rand() - 0.5) * 2.5]);
    expect(analyzeMeshForward(mesh).foldedSamples).toBe(0);
    const { field, stats } = meshWarpField(mesh);
    expect(stats.inside + stats.outside + stats.failed).toBe(stats.pixels);
    expect(stats.failed).toBe(0);
    expect(stats.maxResidual).toBeLessThan(1e-6);
    expect(stats.inside).toBeGreaterThan(0.9 * stats.pixels);
    for (let y = 0; y < 45; y++) {
      for (let x = 0; x < 60; x++) {
        const dx = field.data[(y * 60 + x) * 2]!;
        const dy = field.data[(y * 60 + x) * 2 + 1]!;
        if (dx === LIQUIFY_OUTSIDE_DISPLACEMENT) continue;
        const f = forward(mesh, (x + 0.5 + dx) / 60, (y + 0.5 + dy) / 45);
        expect(Math.hypot(f.x - (x + 0.5), f.y - (y + 0.5))).toBeLessThan(1e-4); // Float32 storage
      }
    }
  });

  it('is deterministic: the same mesh gives the same field bytes and the same counters', () => {
    const rand = generator(9);
    const mesh = mapNet(createMeshWarp(32, 24, 2, 2), (x, y) => [x + (rand() - 0.5) * 4, y + (rand() - 0.5) * 4]);
    const a = meshWarpField(mesh);
    const b = meshWarpField(mesh);
    expect(Array.from(a.field.data)).toEqual(Array.from(b.field.data));
    expect(a.stats).toEqual(b.stats);
  });
});

describe('iteration cap, failures and degenerate meshes', () => {
  const bent = (): MeshWarp => {
    let mesh = createMeshWarp(40, 30, 1, 1);
    mesh = moveControlPoint(mesh, 1, 1, { x: 8, y: 20 });
    mesh = moveControlPoint(mesh, 2, 2, { x: 33, y: 12 });
    return mesh;
  };

  it('a cap that is too small records every unsolved pixel as failed, and writes transparent for it', () => {
    const { field, stats } = meshWarpField(bent(), { maxIterations: 1, tolerance: 1e-12 });
    expect(stats.failed).toBeGreaterThan(0);
    expect(stats.inside + stats.outside + stats.failed).toBe(stats.pixels);
    let transparent = 0;
    for (let i = 0; i < field.data.length; i += 2) if (field.data[i] === LIQUIFY_OUTSIDE_DISPLACEMENT) transparent++;
    expect(transparent).toBe(stats.outside + stats.failed);
  });

  it('with the default cap the same mesh has no failed pixel', () => {
    expect(meshWarpField(bent()).stats.failed).toBe(0);
  });

  it('the stats of a bent mesh: iterations are summed, the worst residual is under the tolerance, no pixel needs a fallback', () => {
    const { stats } = meshWarpField(bent());
    expect(stats).toMatchObject({ pixels: 1200, inside: 1200, outside: 0, failed: 0, fallbacks: 0, identity: false });
    expect(stats.iterations).toBeGreaterThanOrEqual(stats.inside); // no pixel starts on its answer
    expect(stats.iterations).toBeLessThan(5 * stats.pixels);
    expect(stats.maxResidual).toBeGreaterThan(1e-9);
    expect(stats.maxResidual).toBeLessThan(1e-6);
  });

  it('a row starts from the pixel above it, not from the far end of the row before: three iterations suffice and no pixel falls back', () => {
    const { stats } = meshWarpField(bent(), { maxIterations: 3 });
    expect(stats).toMatchObject({ inside: 1200, failed: 0, fallbacks: 0 });
  });

  it('with two iterations some pixels need another seed and some still fail; the counts stay consistent', () => {
    const { stats } = meshWarpField(bent(), { maxIterations: 2 });
    expect(stats.fallbacks).toBeGreaterThan(0);
    expect(stats.failed).toBeGreaterThan(0);
    expect(stats.inside + stats.outside + stats.failed).toBe(stats.pixels);
    expect(stats.fallbacks).toBeLessThanOrEqual(stats.inside);
  });

  it('a mesh collapsed to a point has a singular Jacobian everywhere: every pixel fails, nothing is NaN', () => {
    const point = mapNet(createMeshWarp(16, 12, 1, 1), () => [5, 5]);
    const { field, stats } = meshWarpField(point);
    expect(stats.inside).toBe(0);
    expect(stats.outside + stats.failed).toBe(192);
    expect(Array.from(field.data).every((v) => Number.isFinite(v))).toBe(true);
    expect(Array.from(field.data).every((v) => v === LIQUIFY_OUTSIDE_DISPLACEMENT)).toBe(true);
    // A singular Jacobian is given up on at once, not iterated on.
    expect(stats.iterations).toBe(0);
    expect(new MeshInverter(point).solve(7.25, 3.5)).toMatchObject({ status: 'failed', iterations: 0 });
  });

  it('a folded mesh still produces a finite field and every pixel is counted once', () => {
    const folded = moveNodeWithHandles(createMeshWarp(40, 30, 2, 2), 1, 1, { x: -30, y: -20 });
    const { field, stats } = meshWarpField(folded);
    expect(stats.inside + stats.outside + stats.failed).toBe(1200);
    expect(Array.from(field.data).every((v) => Number.isFinite(v))).toBe(true);
  });

  describe('seeds', () => {
    it('without a hint the identity guess is the first seed, so a solve that converges is not a fallback', () => {
      const result = new MeshInverter(bent(), { maxIterations: 3 }).solve(5, 4);
      expect(result).toMatchObject({ status: 'inside', seedsTried: 1, usedFallback: false, iterations: 3 });
    });

    it('a hint that cannot converge in the cap is rescued by the identity guess, and the iterations add up', () => {
      const result = new MeshInverter(bent(), { maxIterations: 3 }).solve(5, 4, { u: 1, v: 1 });
      expect(result).toMatchObject({ status: 'inside', seedsTried: 2, usedFallback: true, iterations: 6 });
      const f = new Float64Array(6);
      evaluateMesh(bent(), result.u, result.v, f);
      expect(Math.hypot(f[0]! - 5, f[1]! - 4)).toBeLessThan(1e-6);
    });

    it('a hint outside the unit square is clamped into it', () => {
      const mesh = bent();
      const edge = forward(mesh, 1, 0.5);
      const result = new MeshInverter(mesh).solve(edge.x, edge.y, { u: 7, v: 0.5 });
      expect(result).toMatchObject({ status: 'inside', u: 1, seedsTried: 1 });
      const below = new MeshInverter(mesh).solve(forward(mesh, 0.5, 0).x, forward(mesh, 0.5, 0).y, { u: 0.5, v: -9 });
      expect(below).toMatchObject({ status: 'inside', v: 0, seedsTried: 1 });
    });

    it('a good hint is used first', () => {
      const exact = new MeshInverter(bent()).solve(20, 15);
      const again = new MeshInverter(bent(), { maxIterations: 1 }).solve(20, 15, { u: exact.u, v: exact.v });
      expect(again).toMatchObject({ status: 'inside', seedsTried: 1, usedFallback: false, iterations: 0 });
    });

    it('a cap of one iteration fails every seed, and the total counts each of them', () => {
      const result = new MeshInverter(bent(), { maxIterations: 1 }).solve(5, 4);
      expect(result).toMatchObject({ status: 'failed', seedsTried: 2, usedFallback: true, iterations: 2 });
      expect(new MeshInverter(bent(), { maxIterations: 1 }).solve(5, 4, { u: 0, v: 0 }).seedsTried).toBe(3);
    });

    it('a target outside the warped image tries the hint, the identity guess and three patch centres before it is called outside', () => {
      const shrunk = mapNet(createMeshWarp(60, 40, 3, 3), (x, y) => [x * 0.5 + 5, y * 0.5 + 5]);
      const inverter = new MeshInverter(shrunk);
      expect(inverter.solve(55, 38)).toMatchObject({ status: 'outside', seedsTried: 4, usedFallback: true });
      expect(inverter.solve(55, 38, { u: 0.5, v: 0.5 }).seedsTried).toBe(5);
      expect(inverter.solve(20, 15)).toMatchObject({ status: 'inside', seedsTried: 1, usedFallback: false });
    });

    /** Seeded 3 x 3 meshes with every control point jittered, the recipe the pinned numbers below come from. */
    const roughMeshes = function* (count: number) {
      const rand = generator(99);
      for (let m = 0; m < count; m++) {
        let mesh = createMeshWarp(60, 40, 3, 3);
        const amplitude = 4 + rand() * 12;
        for (let i = 0; i < 10; i++) {
          for (let j = 0; j < 10; j++) {
            mesh = moveControlPoint(mesh, i, j, {
              x: (60 * j) / 9 + (rand() - 0.5) * amplitude,
              y: (40 * i) / 9 + (rand() - 0.5) * amplitude * 0.7,
            });
          }
        }
        yield { mesh, rand };
      }
    };

    it('the seeds are tried in order and the nearest patch centre comes first: pinned outcome counts on 240 solver runs of 40 targets', () => {
      const counts: Record<string, number> = {};
      for (const { mesh, rand } of roughMeshes(120)) {
        for (const cap of [2, 3]) {
          const inverter = new MeshInverter(mesh, { maxIterations: cap });
          for (let k = 0; k < 40; k++) {
            const result = inverter.solve(rand() * 70 - 5, rand() * 50 - 5);
            const key = `${result.status}-after-${result.seedsTried}-seeds`;
            counts[key] = (counts[key] ?? 0) + 1;
          }
        }
      }
      // Pinned from the recipe above. The identity guess (seed 1) answers 3639 runs; the nearest centre rescues 43,
      // the next 10, the third 6, and 5902 are given up on (outside, or out of iterations at a cap of 2 or 3).
      // Reversing the centre order, moving the centres, or shortening the step halving all move these numbers.
      expect(counts).toEqual({
        'failed-after-4-seeds': 3630,
        'inside-after-1-seeds': 3639,
        'inside-after-2-seeds': 43,
        'inside-after-3-seeds': 10,
        'inside-after-4-seeds': 6,
        'outside-after-4-seeds': 2272,
      });
    });

    it('a target no seed reaches is outside when any seed ended on the boundary, even if the last one only ran out of iterations', () => {
      const [{ mesh }] = [...roughMeshes(1)];
      const inverter = new MeshInverter(mesh!, { maxIterations: 2 });
      expect(inverter.solve(1.798, -2.566)).toMatchObject({ status: 'outside', seedsTried: 4, usedFallback: true });
      expect(inverter.solve(0.009, 23.574)).toMatchObject({ status: 'outside', seedsTried: 4 });
    });

    it('patch-centre seeds rescue solves the first two seeds cannot, and every such answer still satisfies F(u, v) = p', () => {
      const f = new Float64Array(6);
      let rescued = 0;
      for (const { mesh, rand } of roughMeshes(40)) {
        const inverter = new MeshInverter(mesh, { maxIterations: 3 });
        for (let k = 0; k < 60; k++) {
          const px = rand() * 60;
          const py = rand() * 40;
          const result = inverter.solve(px, py);
          if (result.status !== 'inside' || result.seedsTried < 3) continue;
          rescued++;
          evaluateMesh(mesh, result.u, result.v, f);
          expect(Math.hypot(f[0]! - px, f[1]! - py)).toBeLessThan(1e-6);
        }
      }
      expect(rescued).toBeGreaterThan(0);
    });
  });

  it('the inverter refuses a non-positive tolerance or a bad cap, and a bad mesh', () => {
    const mesh = createMeshWarp(10, 10, 1, 1);
    expect(() => new MeshInverter(mesh, { tolerance: 0 })).toThrow(RangeError);
    expect(() => new MeshInverter(mesh, { tolerance: -1 })).toThrow(RangeError);
    expect(() => new MeshInverter(mesh, { maxIterations: 0 })).toThrow(RangeError);
    expect(() => new MeshInverter(mesh, { maxIterations: 2.5 })).toThrow(RangeError);
    expect(codeOf(() => new MeshInverter({ ...mesh, net: new Float64Array(3) }))).toBe('net-length');
  });
});

describe('fold-over on the three vectors', () => {
  /** The identity frame stretched by `factor` along x, so the backward field is (x / factor - x, 0). */
  const stretched = (factor: number) => mapNet(createMeshWarp(64, 48, 1, 1), (x, y) => [x * factor, y]);

  it('vector 1, a = 0.5 (stretch x2): determinant 1 - a = 0.5, above the floor', () => {
    const report = analyzeMeshFoldover(stretched(2));
    expect(report.forward.minDeterminant).toBeCloseTo(2, 12);
    expect(report.forward.maxDeterminant).toBeCloseTo(2, 12);
    expect(report.forward.foldedSamples).toBe(0);
    expect(report.forward.overStretchedSamples).toBe(0);
    expect(report.field.minDeterminant).toBeCloseTo(0.5, 5);
    expect(report.field.foldedCount).toBe(0);
    expect(report.folded).toBe(false);
    expect(report.overStretched).toBe(false);
  });

  it('vector 2, a = 0.95 (stretch x20): determinant 0.05, under the 0.08 floor on both measures', () => {
    const report = analyzeMeshFoldover(stretched(20));
    expect(report.forward.minDeterminant).toBeCloseTo(20, 9);
    expect(report.forward.foldedSamples).toBe(0);
    expect(report.forward.overStretchedSamples).toBe(report.forward.samples);
    expect(report.field.minDeterminant).toBeCloseTo(0.05, 5);
    expect(report.field.foldedCount).toBe(report.field.cellCount);
    expect(report.folded).toBe(false);
    expect(report.overStretched).toBe(true);
    expect(1 / 20).toBeLessThan(DEFAULT_FOLDOVER_MIN_DETERMINANT);
  });

  it('the floor is the reciprocal: stretch x12.5 sits exactly on it and is not flagged, x13 is', () => {
    expect(analyzeMeshForward(stretched(12.4)).overStretchedSamples).toBe(0);
    expect(analyzeMeshForward(stretched(13)).overStretchedSamples).toBeGreaterThan(0);
    expect(analyzeMeshForward(stretched(3), { minBackwardDeterminant: 0.5 }).overStretchedSamples).toBeGreaterThan(0);
    expect(analyzeMeshForward(stretched(3), { minBackwardDeterminant: 0.2 }).overStretchedSamples).toBe(0);
  });

  it('vector 3, a node dragged across its neighbours: the forward map reverses orientation', () => {
    const folded = moveNodeWithHandles(createMeshWarp(64, 48, 2, 2), 1, 1, { x: -20, y: -15 });
    const report = analyzeMeshFoldover(folded);
    expect(report.forward.foldedSamples).toBeGreaterThan(0);
    expect(report.forward.minDeterminant).toBeLessThan(0);
    expect(report.forward.worst).not.toBeNull();
    expect(report.folded).toBe(true);
  });

  it('a compression is not a fold: squeezing x to a tenth leaves a positive determinant', () => {
    const report = analyzeMeshForward(stretched(0.1));
    expect(report.minDeterminant).toBeCloseTo(0.1, 12);
    expect(report.foldedSamples).toBe(0);
    expect(report.overStretchedSamples).toBe(0);
  });

  it('a rotation keeps the area ratio at 1: the determinant is a cross product, not a sum', () => {
    const angle = Math.PI / 6;
    const turned = mapNet(createMeshWarp(48, 48, 2, 2), (x, y) => [
      24 + (x - 24) * Math.cos(angle) - (y - 24) * Math.sin(angle),
      24 + (x - 24) * Math.sin(angle) + (y - 24) * Math.cos(angle),
    ]);
    const report = analyzeMeshForward(turned);
    expect(report.minDeterminant).toBeCloseTo(1, 12);
    expect(report.maxDeterminant).toBeCloseTo(1, 12);
    expect(report.foldedSamples + report.overStretchedSamples).toBe(0);
  });

  it('a mesh collapsed to a point has area ratio exactly 0, which counts as folded', () => {
    const point = mapNet(createMeshWarp(16, 12, 1, 1), () => [5, 5]);
    const report = analyzeMeshForward(point);
    expect(report.minDeterminant).toBe(0);
    expect(report.foldedSamples).toBe(report.samples);
    expect(analyzeMeshFoldover(point).folded).toBe(true);
  });

  it('samples sit in the right patches: stretching only the last column of patches flags exactly those samples', () => {
    const samplesPerAxis = 4;
    const perPatch = (samplesPerAxis + 1) ** 2;
    // 2 rows x 3 columns: the last column's x control points are stretched about the node at net column 6.
    const wide = createMeshWarp(90, 60, 2, 3);
    const lastColumn = mapNet(wide, (x, y, _row, col) => [col >= 6 ? 60 + (x - 60) * 2 : x, y]);
    const a = analyzeMeshForward(lastColumn, { samplesPerPatchAxis: samplesPerAxis });
    expect(a.samples).toBe(6 * perPatch);
    expect(a.maxDeterminant).toBeCloseTo(2, 12);
    expect(a.minDeterminant).toBeCloseTo(1, 12);
    expect(a.overStretchedSamples + a.foldedSamples).toBe(0);
    const stretchedSamples = analyzeMeshForward(lastColumn, {
      samplesPerPatchAxis: samplesPerAxis,
      minBackwardDeterminant: 0.8,
    });
    expect(stretchedSamples.overStretchedSamples).toBe(2 * perPatch); // forward ratio 2 > 1 / 0.8 = 1.25
    // 3 rows x 2 columns: the last row of patches is stretched in y.
    const tall = createMeshWarp(60, 90, 3, 2);
    const lastRow = mapNet(tall, (x, y, row) => [x, row >= 6 ? 60 + (y - 60) * 2 : y]);
    const b = analyzeMeshForward(lastRow, { samplesPerPatchAxis: samplesPerAxis, minBackwardDeterminant: 0.8 });
    expect(b.overStretchedSamples).toBe(2 * perPatch);
  });

  it('the worst sample is reported where it is: the first minimum, in the patch that holds it', () => {
    const wide = createMeshWarp(90, 60, 2, 3);
    const squeezed = mapNet(wide, (x, y, _row, col) => [col >= 6 ? 60 + (x - 60) * 0.5 : x, y]);
    const a = analyzeMeshForward(squeezed, { samplesPerPatchAxis: 4 });
    expect(a.minDeterminant).toBeCloseTo(0.5, 12);
    expect(a.worst).toEqual({ u: 2 / 3, v: 0 });
    const tall = mapNet(createMeshWarp(60, 90, 3, 2), (x, y, row) => [x, row >= 6 ? 60 + (y - 60) * 0.5 : y]);
    const b = analyzeMeshForward(tall, { samplesPerPatchAxis: 4 });
    expect(b.minDeterminant).toBeCloseTo(0.5, 12);
    expect(b.worst).toEqual({ u: 0, v: 2 / 3 });
    expect(analyzeMeshForward(createMeshWarp(60, 90, 3, 2)).worst).toEqual({ u: 0, v: 0 });
  });

  it('the reported worst point is the point that has the smallest determinant', () => {
    const mesh = moveControlPoint(moveControlPoint(createMeshWarp(80, 60, 1, 1), 1, 2, { x: 40, y: 30 }), 2, 1, {
      x: 22,
      y: 41,
    });
    const report = analyzeMeshForward(mesh, { samplesPerPatchAxis: 6 });
    expect(report.worst).not.toBeNull();
    expect(report.worst!.u).not.toBe(report.worst!.v); // an asymmetric point, so swapping the axes shows
    evaluateMesh(mesh, report.worst!.u, report.worst!.v, at);
    expect((at[2]! * at[5]! - at[3]! * at[4]!) / (80 * 60)).toBeCloseTo(report.minDeterminant, 12);
  });

  it('the far edge of a patch is sampled with that patch, not the next: a kink at a node is seen from both sides', () => {
    // Patch column 0 is stretched x3, patch column 1 is left alone; the sample at the shared edge belongs to both.
    const wide = createMeshWarp(60, 40, 1, 2);
    const kinked = mapNet(wide, (x, y, _row, col) => [col <= 3 ? x * 3 : 3 * 30 + (x - 30), y]);
    const report = analyzeMeshForward(kinked, { samplesPerPatchAxis: 2, minBackwardDeterminant: 0.5 });
    expect(report.maxDeterminant).toBeCloseTo(3, 12);
    expect(report.overStretchedSamples).toBe(9); // every sample of the left patch, its far edge included
    expect(report.samples).toBe(18);
  });

  it('a stretch of exactly the floor is not flagged, one just past it is', () => {
    expect(stretched(2).net.length).toBe(32);
    expect(analyzeMeshForward(stretched(2), { minBackwardDeterminant: 0.5 }).overStretchedSamples).toBe(0);
    expect(analyzeMeshForward(stretched(2), { minBackwardDeterminant: 0.51 }).overStretchedSamples).toBeGreaterThan(0);
  });

  it('a translation that uncovers a strip is neither folded nor over-stretched, whatever the field detector counts at the strip edge', () => {
    const shifted = mapNet(createMeshWarp(40, 30, 2, 2), (x, y) => [x + 3, y - 2]);
    const report = analyzeMeshFoldover(shifted);
    expect(report.folded).toBe(false);
    expect(report.overStretched).toBe(false);
    expect(report.forward.minDeterminant).toBeCloseTo(1, 12);
    expect(report.stats.outside).toBeGreaterThan(0);
  });

  it('the Liquify floor passed in is the one the field is checked against', () => {
    expect(analyzeMeshFoldover(stretched(3), { minBackwardDeterminant: 0.5 }).field.foldedCount).toBeGreaterThan(0);
    expect(analyzeMeshFoldover(stretched(3), { minBackwardDeterminant: 0.2 }).field.foldedCount).toBe(0);
    expect(analyzeMeshFoldover(stretched(3), { minBackwardDeterminant: 0.5 }).overStretched).toBe(true);
    expect(analyzeMeshFoldover(stretched(3), { minBackwardDeterminant: 0.2 }).overStretched).toBe(false);
  });

  it('the identity has determinant 1 everywhere and no flag', () => {
    const report = analyzeMeshForward(createMeshWarp(64, 48, 3, 2), { samplesPerPatchAxis: 4 });
    expect(report.samples).toBe(3 * 2 * 25);
    expect(report.minDeterminant).toBeCloseTo(1, 12);
    expect(report.maxDeterminant).toBeCloseTo(1, 12);
    expect(report.foldedSamples + report.overStretchedSamples).toBe(0);
  });

  it('validates its sampling options', () => {
    const mesh = createMeshWarp(10, 10, 1, 1);
    expect(() => analyzeMeshForward(mesh, { samplesPerPatchAxis: 0 })).toThrow(RangeError);
    expect(() => analyzeMeshForward(mesh, { samplesPerPatchAxis: 1.5 })).toThrow(RangeError);
    expect(() => analyzeMeshForward(mesh, { minBackwardDeterminant: 0 })).toThrow(RangeError);
  });
});

describe('one generation: two mesh edits compose as one field', () => {
  const edit1 = (frame: { w: number; h: number }) =>
    moveNodeWithHandles(createMeshWarp(frame.w, frame.h, 3, 3), 1, 1, { x: 24, y: 20 });
  const edit2 = (frame: { w: number; h: number }) =>
    moveNodeWithHandles(createMeshWarp(frame.w, frame.h, 3, 3), 2, 2, { x: 36, y: 26 });

  it('two whole-pixel translations compose to exactly what resampling twice gives', () => {
    const frame = { w: 40, h: 30 };
    const a = meshWarpField(mapNet(createMeshWarp(frame.w, frame.h, 2, 2), (x, y) => [x + 2, y + 1])).field;
    const b = meshWarpField(mapNet(createMeshWarp(frame.w, frame.h, 2, 2), (x, y) => [x - 1, y + 3])).field;
    const source = smooth(frame.w, frame.h);
    const composed = warpWithField(source, composeDisplacement(a, b));
    const sequential = warpWithField({ data: warpWithField(source, a), width: frame.w, height: frame.h }, b);
    expect(Array.from(composed)).toEqual(Array.from(sequential));
  });

  it('on a smooth image two curved edits differ from resampling twice by at most 8 of 255 (mean 0.05)', () => {
    const frame = { w: 48, h: 36 };
    const a = meshWarpField(edit1(frame)).field;
    const b = meshWarpField(edit2(frame)).field;
    const source = smooth(frame.w, frame.h);
    const composed = warpWithField(source, composeDisplacement(a, b));
    const sequential = warpWithField({ data: warpWithField(source, a), width: frame.w, height: frame.h }, b);
    expect(maxChannelDifference(composed, sequential)).toBeLessThanOrEqual(SMOOTH_MAX_DIFFERENCE);
    expect(meanChannelDifference(composed, sequential)).toBeLessThanOrEqual(SMOOTH_MEAN_DIFFERENCE);
  });

  it('negative control: on a checkerboard resampling twice loses contrast that the composed field keeps', () => {
    const frame = { w: 48, h: 36 };
    const a = meshWarpField(edit1(frame)).field;
    const b = meshWarpField(edit2(frame)).field;
    const source = checker(frame.w, frame.h);
    const composed = warpWithField(source, composeDisplacement(a, b));
    const sequential = warpWithField({ data: warpWithField(source, a), width: frame.w, height: frame.h }, b);
    const contrast = (data: Uint8ClampedArray) => {
      let sum = 0;
      let n = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        sum += Math.abs(data[i]! - 127.5);
        n++;
      }
      return sum / n;
    };
    expect(contrast(composed)).toBeGreaterThan(contrast(sequential));
    // The tolerance above is not vacuous: a high-frequency image blows far past it.
    expect(maxChannelDifference(composed, sequential)).toBeGreaterThan(4 * SMOOTH_MAX_DIFFERENCE);
    expect(meanChannelDifference(composed, sequential)).toBeGreaterThan(10 * SMOOTH_MEAN_DIFFERENCE);
  });

  it('composing with the identity field changes nothing, in either order', () => {
    const frame = { w: 48, h: 36 };
    const a = meshWarpField(edit1(frame)).field;
    const identity = meshWarpField(createMeshWarp(frame.w, frame.h, 3, 3)).field;
    const source = smooth(frame.w, frame.h);
    const reference = warpWithField(source, a);
    expect(Array.from(warpWithField(source, composeDisplacement(a, identity)))).toEqual(Array.from(reference));
    expect(Array.from(warpWithField(source, composeDisplacement(identity, a)))).toEqual(Array.from(reference));
  });
});

describe('editing: pure functions of the mesh', () => {
  const changed = (a: MeshWarp, b: MeshWarp): number[] => {
    const out: number[] = [];
    for (let i = 0; i < a.net.length; i += 2)
      if (a.net[i] !== b.net[i] || a.net[i + 1] !== b.net[i + 1]) out.push(i / 2);
    return out;
  };

  it('moveControlPoint changes one entry, leaves the original alone and lands exactly on the target', () => {
    const mesh = createMeshWarp(60, 40, 2, 2);
    const before = mesh.net.slice();
    const moved = moveControlPoint(mesh, 2, 3, { x: 17.123456789, y: -4.5 });
    expect(Array.from(mesh.net)).toEqual(Array.from(before));
    expect(changed(mesh, moved)).toEqual([2 * netColumns(2) + 3]);
    expect(controlPoint(moved, 2, 3)).toEqual({ x: 17.123456789, y: -4.5 });
  });

  it('an interior node carries its eight handles, a corner node three, an edge node five', () => {
    const mesh = createMeshWarp(60, 40, 2, 2);
    const nx = netColumns(2);
    const to = (r: number, c: number) => ({
      x: controlPoint(mesh, 3 * r, 3 * c).x + 4,
      y: controlPoint(mesh, 3 * r, 3 * c).y + 2,
    });
    expect(changed(mesh, moveNodeWithHandles(mesh, 1, 1, to(1, 1)))).toEqual(
      [2, 3, 4].flatMap((row) => [2, 3, 4].map((col) => row * nx + col))
    );
    expect(changed(mesh, moveNodeWithHandles(mesh, 0, 0, to(0, 0)))).toEqual([0, 1, nx, nx + 1]);
    expect(changed(mesh, moveNodeWithHandles(mesh, 0, 1, to(0, 1)))).toEqual([2, 3, 4, nx + 2, nx + 3, nx + 4]);
    expect(changed(mesh, moveNodeWithHandles(mesh, 2, 2, to(2, 2)))).toEqual(
      [5 * nx + 5, 5 * nx + 6, 6 * nx + 5, 6 * nx + 6].sort((p, q) => p - q)
    );
  });

  it('the handles keep their offset from the node, and the node lands exactly on the target', () => {
    const mesh = createMeshWarp(60, 40, 2, 2);
    const target = { x: 33.3, y: 18.7 };
    const moved = moveNodeWithHandles(mesh, 1, 1, target);
    expect(controlPoint(moved, 3, 3)).toEqual(target);
    for (const [di, dj] of [
      [-1, 0],
      [0, 1],
      [1, 1],
      [-1, -1],
    ] as const) {
      const a = controlPoint(mesh, 3 + di, 3 + dj);
      const b = controlPoint(moved, 3 + di, 3 + dj);
      const node0 = controlPoint(mesh, 3, 3);
      expect(b.x - target.x).toBeCloseTo(a.x - node0.x, 12);
      expect(b.y - target.y).toBeCloseTo(a.y - node0.y, 12);
    }
  });

  it('the dragged node lands bit-exactly on any target, with no rounding from adding an offset', () => {
    const mesh = createMeshWarp(60, 40, 2, 2);
    const rand = generator(31);
    for (let n = 0; n < 200; n++) {
      // Targets of very different magnitude from the node's own coordinates, where `a + (b - a)` rounds.
      const target = { x: rand() * 10 ** (rand() * 8 - 4), y: -rand() * 10 ** (rand() * 8 - 4) };
      const moved = moveNodeWithHandles(mesh, 1, 1, target);
      expect(controlPoint(moved, 3, 3)).toEqual(target);
    }
  });

  it('a drag is a function of the mesh at pointer-down: fifty moves then the last equals one move', () => {
    const mesh0 = moveNodeWithHandles(createMeshWarp(80, 60, 3, 3), 2, 1, { x: 30, y: 38 });
    const snapshot = encodeMeshWarp(mesh0);
    const rand = generator(8);
    for (let i = 0; i < 50; i++) moveNodeWithHandles(mesh0, 1, 2, { x: rand() * 80, y: rand() * 60 });
    const final = { x: 51.25, y: 22.5 };
    const last = moveNodeWithHandles(mesh0, 1, 2, final);
    expect(meshEquals(last, moveNodeWithHandles(mesh0, 1, 2, final))).toBe(true);
    expect(encodeMeshWarp(mesh0)).toBe(snapshot); // the history entry's "before" is untouched
    expect(meshEquals(mesh0, last)).toBe(false);
  });

  it('refuses an index outside the net or the nodes, and a target that is not finite', () => {
    const mesh = createMeshWarp(60, 40, 2, 2);
    expect(codeOf(() => controlPoint(mesh, 7, 0))).toBe('index');
    expect(codeOf(() => controlPoint(mesh, 0, -1))).toBe('index');
    expect(codeOf(() => controlPoint(mesh, 0.5, 0))).toBe('index');
    expect(codeOf(() => moveControlPoint(mesh, 0, 7, { x: 1, y: 1 }))).toBe('index');
    expect(codeOf(() => moveControlPoint(mesh, 0, 0, { x: Number.NaN, y: 1 }))).toBe('non-finite');
    expect(codeOf(() => moveNodeWithHandles(mesh, 3, 0, { x: 1, y: 1 }))).toBe('index');
    expect(codeOf(() => moveNodeWithHandles(mesh, 0, -1, { x: 1, y: 1 }))).toBe('index');
    expect(codeOf(() => moveNodeWithHandles(mesh, 1.5, 0, { x: 1, y: 1 }))).toBe('index');
    expect(codeOf(() => moveNodeWithHandles(mesh, 1, 1, { x: 1, y: Infinity }))).toBe('non-finite');
  });

  it('meshEquals compares frame, grid and every point', () => {
    const a = createMeshWarp(60, 40, 2, 2);
    expect(meshEquals(a, createMeshWarp(60, 40, 2, 2))).toBe(true);
    expect(meshEquals(a, createMeshWarp(61, 40, 2, 2))).toBe(false);
    expect(meshEquals(a, createMeshWarp(60, 41, 2, 2))).toBe(false);
    expect(meshEquals(a, createMeshWarp(60, 40, 2, 3))).toBe(false);
    expect(meshEquals(a, createMeshWarp(60, 40, 3, 2))).toBe(false);
    // With the net held equal, each frame and grid field is compared on its own.
    expect(meshEquals(a, { ...a, width: 61 })).toBe(false);
    expect(meshEquals(a, { ...a, height: 41 })).toBe(false);
    expect(meshEquals(a, { ...a, rows: 3 })).toBe(false);
    expect(meshEquals(a, { ...a, cols: 3 })).toBe(false);
    expect(meshEquals(a, { ...a, net: a.net.slice(0, a.net.length - 2) })).toBe(false);
    expect(meshEquals(a, moveControlPoint(a, 0, 0, { x: 1e-9, y: 0 }))).toBe(false);
  });
});

describe('persistence: the final mesh is stored as content', () => {
  it('round-trips every float64 exactly', () => {
    const rand = generator(77);
    const mesh = mapNet(createMeshWarp(100, 70, 3, 2), (x, y) => [x + rand() * Math.PI, y - rand() * Math.E]);
    const decoded = decodeMeshWarp(encodeMeshWarp(mesh));
    expect(meshEquals(decoded, mesh)).toBe(true);
    expect(decoded.net).toBeInstanceOf(Float64Array);
    expect(encodeMeshWarp(decoded)).toBe(encodeMeshWarp(mesh));
  });

  it('a decoded mesh builds the same field as the original', () => {
    const rand = generator(78);
    const mesh = mapNet(createMeshWarp(24, 18, 2, 2), (x, y) => [x + (rand() - 0.5) * 3, y + (rand() - 0.5) * 3]);
    const a = meshWarpField(mesh).field;
    const b = meshWarpField(decodeMeshWarp(encodeMeshWarp(mesh))).field;
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
  });

  it('refuses text that is not a mesh, naming the reason', () => {
    const good = JSON.parse(encodeMeshWarp(createMeshWarp(10, 8, 1, 1)));
    const encode = (value: unknown) => JSON.stringify(value);
    expect(codeOf(() => decodeMeshWarp('{not json'))).toBe('format');
    expect(codeOf(() => decodeMeshWarp('[1,2]'))).toBe('format');
    expect(codeOf(() => decodeMeshWarp('null'))).toBe('format');
    expect(() => decodeMeshWarp('42')).toThrow(/not an object/);
    expect(() => decodeMeshWarp('"mesh"')).toThrow(/not an object/);
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, extra: 1 })))).toBe('format');
    const { net: _net, ...withoutNet } = good;
    expect(codeOf(() => decodeMeshWarp(encode(withoutNet)))).toBe('format');
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, net: 'abc' })))).toBe('format');
    expect(
      codeOf(() => decodeMeshWarp(encode({ ...good, net: [...good.net.slice(0, 5), null, ...good.net.slice(6)] })))
    ).toBe('format');
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, version: 2 })))).toBe('version');
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, net: good.net.slice(1) })))).toBe('net-length');
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, width: 0 })))).toBe('frame');
    expect(codeOf(() => decodeMeshWarp(encode({ ...good, rows: 99 })))).toBe('grid');
  });

  it('refuses to encode a mesh that is not valid', () => {
    const mesh = createMeshWarp(10, 8, 1, 1);
    const bad = mesh.net.slice();
    bad[0] = Number.NaN;
    expect(codeOf(() => encodeMeshWarp({ ...mesh, net: bad }))).toBe('non-finite');
  });
});
