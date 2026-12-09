/**
 * Independent reference for the Healing Brush's seamless-cloning model.
 *
 * It solves each dab's Poisson problem with a dense Gaussian elimination (partial pivoting), so
 * it shares nothing with the production conjugate-gradient solver except the brush geometry
 * (tip falloff, dab centres) and the final pixel blend, which these tests are not about.
 */
import { blendPixel } from '../../util/pixels.ts';
import { brushDabCenters, tipAlphaAt } from '../../util/brush-engine.ts';

export type OracleDab = { x: number; y: number };

const solveDense = (matrix: number[][], rhs: number[]): number[] => {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let row = col + 1; row < n; row += 1) {
      const factor = a[row][col] / a[col][col];
      for (let k = col; k <= n; k += 1) a[row][k] -= factor * a[col][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let sum = a[row][n];
    for (let k = row + 1; k < n; k += 1) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x;
};

export const referenceHeal = (input: {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  offset: { x: number; y: number };
  points: OracleDab[];
  size: number;
  hardness: number;
  opacity: number;
  spacing: number;
}): Uint8ClampedArray => {
  const { width, height, offset } = input;
  const source = new Uint8ClampedArray(input.pixels);
  const out = new Uint8ClampedArray(input.pixels);
  const radius = input.size / 2;
  const guidance = (x: number, y: number, c: number) => {
    const sx = Math.min(width - 1, Math.max(0, Math.round(x + offset.x)));
    const sy = Math.min(height - 1, Math.max(0, Math.round(y + offset.y)));
    return source[(sy * width + sx) * 4 + c];
  };

  for (const center of brushDabCenters(input.points, input.size, input.spacing)) {
    const weightAt = (x: number, y: number) =>
      tipAlphaAt(Math.hypot(x - center.x, y - center.y), radius, input.hardness) * input.opacity;
    const left = Math.max(0, Math.ceil(center.x - radius));
    const right = Math.min(width - 1, Math.floor(center.x + radius));
    const top = Math.max(0, Math.ceil(center.y - radius));
    const bottom = Math.min(height - 1, Math.floor(center.y + radius));
    const unknowns = new Map<string, number>();
    for (let y = top; y <= bottom; y += 1)
      for (let x = left; x <= right; x += 1) if (weightAt(x, y) > 0) unknowns.set(`${x},${y}`, unknowns.size);
    const n = unknowns.size;
    const correction = [0, 1, 2].map(() => new Array<number>(n).fill(0));
    if (n > 0) {
      const matrix = Array.from({ length: n }, () => new Array<number>(n).fill(0));
      const rhs = [0, 1, 2].map(() => new Array<number>(n).fill(0));
      let hasBorder = false;
      for (const [key, i] of unknowns) {
        const [x, y] = key.split(',').map(Number);
        for (const [nx, ny] of [
          [x - 1, y],
          [x + 1, y],
          [x, y - 1],
          [x, y + 1],
        ]) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          matrix[i][i] += 1;
          const j = unknowns.get(`${nx},${ny}`);
          if (j !== undefined) matrix[i][j] -= 1;
          else {
            hasBorder = true;
            for (let c = 0; c < 3; c += 1) rhs[c][i] += out[(ny * width + nx) * 4 + c] - guidance(nx, ny, c);
          }
        }
      }
      if (hasBorder) for (let c = 0; c < 3; c += 1) correction[c] = solveDense(matrix, rhs[c]);
    }
    for (const [key, i] of unknowns) {
      const [x, y] = key.split(',').map(Number);
      const at = (y * width + x) * 4;
      const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
      blendPixel(
        out,
        at,
        {
          r: clamp(guidance(x, y, 0) + correction[0][i]),
          g: clamp(guidance(x, y, 1) + correction[1][i]),
          b: clamp(guidance(x, y, 2) + correction[2][i]),
          a: source[
            (Math.min(height - 1, Math.max(0, Math.round(y + offset.y))) * width +
              Math.min(width - 1, Math.max(0, Math.round(x + offset.x)))) *
              4 +
              3
          ],
        },
        weightAt(x, y)
      );
    }
  }
  return out;
};
