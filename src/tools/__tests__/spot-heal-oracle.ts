/**
 * Dense linear-system reference for the legacy Spot Healing stroke. The source
 * snapshot stays fixed while each dab sees the preceding dab's destination.
 * Geometry and straight-alpha blending are shared primitives; the solver is
 * independent of the production iterative Poisson solver.
 */
import { brushDabCenters, tipAlphaAt } from '../../util/brush-engine.ts';
import { blendPixel } from '../../util/pixels.ts';

function solve(matrix: number[][], rhs: number[]): number[] {
  const rows = matrix.map((row, i) => [...row, rhs[i]]);
  const n = rows.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(rows[row][col]) > Math.abs(rows[pivot][col])) pivot = row;
    [rows[col], rows[pivot]] = [rows[pivot], rows[col]];
    for (let row = col + 1; row < n; row++) {
      const factor = rows[row][col] / rows[col][col];
      for (let k = col; k <= n; k++) rows[row][k] -= factor * rows[col][k];
    }
  }
  const result = Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let value = rows[row][n];
    for (let k = row + 1; k < n; k++) value -= rows[row][k] * result[k];
    result[row] = value / rows[row][row];
  }
  return result;
}

export function referenceSpot(input: {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  points: { x: number; y: number }[];
  size: number;
  hardness: number;
  opacity: number;
  spacing: number;
}): Uint8ClampedArray {
  const { width, height } = input;
  const source = new Uint8ClampedArray(input.pixels);
  const out = new Uint8ClampedArray(source);
  const radius = input.size / 2;
  const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n));
  for (const center of brushDabCenters(input.points, input.size, input.spacing)) {
    const weight = (x: number, y: number) =>
      tipAlphaAt(Math.hypot(x - center.x, y - center.y), radius, input.hardness) * input.opacity;
    // Sample along the ray through the dab, beyond its edge, in the original image.
    const sample = (x: number, y: number) => {
      const dx = x - center.x,
        dy = y - center.y;
      const distance = Math.hypot(dx, dy);
      const reach = Math.max(radius + 1, distance + radius * 0.75);
      const sx = clamp(Math.round(center.x + (distance ? dx / distance : 0) * reach), width - 1);
      const sy = clamp(Math.round(center.y + (distance ? dy / distance : -1) * reach), height - 1);
      return (sy * width + sx) * 4;
    };
    const pixels: { x: number; y: number }[] = [];
    const indices = new Map<string, number>();
    for (
      let y = Math.max(0, Math.ceil(center.y - radius));
      y <= Math.min(height - 1, Math.floor(center.y + radius));
      y++
    )
      for (
        let x = Math.max(0, Math.ceil(center.x - radius));
        x <= Math.min(width - 1, Math.floor(center.x + radius));
        x++
      )
        if (weight(x, y) > 0) {
          indices.set(`${x},${y}`, pixels.length);
          pixels.push({ x, y });
        }
    const n = pixels.length;
    const matrix = Array.from({ length: n }, () => Array<number>(n).fill(0));
    const rhs = [0, 1, 2].map(() => Array<number>(n).fill(0));
    let hasBorder = false;
    pixels.forEach(({ x, y }, i) => {
      for (const [nx, ny] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ]) {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        matrix[i][i]++;
        const j = indices.get(`${nx},${ny}`);
        if (j !== undefined) matrix[i][j]--;
        else {
          hasBorder = true;
          for (let c = 0; c < 3; c++) rhs[c][i] += out[(ny * width + nx) * 4 + c] - source[sample(nx, ny) + c];
        }
      }
    });
    const correction = hasBorder ? rhs.map((channel) => solve(matrix, channel)) : rhs;
    pixels.forEach(({ x, y }, i) => {
      const at = (y * width + x) * 4,
        from = sample(x, y);
      const color = [0, 1, 2].map((c) => clamp(Math.round(source[from + c] + correction[c][i]), 255));
      blendPixel(out, at, { r: color[0], g: color[1], b: color[2], a: source[from + 3] }, weight(x, y));
    });
  }
  return out;
}
