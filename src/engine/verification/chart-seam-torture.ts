/**
 * Chart: seam torture (PEWORK-213).
 *
 * Does tiling an operation leave a visible seam? The test builds the same result two ways, a
 * MONOLITHIC pass over the whole canvas and a TILED pass that works one 256 x 256 tile at a time
 * from the tile's pixels plus a halo, and measures the seam the tiling added.
 *
 * Geometry (all numbers are constants below, none a tuning knob):
 *  - Canvas 1024 x 768: four tile columns by three tile rows. The card names the tile corners
 *    x, y in {256, 512}, the interior corners of a 3 x 3 block of tiles; a 773-wide selection does
 *    not fit in 768 pixels, so the canvas here is one tile wider, which adds the boundary x = 768.
 *    The four named corners are checked on their own (`NAMED_CORNERS`).
 *  - Selection 773 x 519 with its top-left corner at (61, 53). 61 and 53 are prime and so are not
 *    multiples of anything the tiling uses, and 773 is prime; the selection edges therefore never
 *    fall on a tile boundary. The selection spans x 61..833 and y 53..571, so it contains the
 *    vertical boundaries x = 256, 512, 768 and the horizontal ones y = 256, 512.
 *  - The operation is a separable blur with the binomial kernel of order 16 (17 taps, radius 8,
 *    sigma 2; see `kernels.ts`) applied through a hard-edged selection: inside the rectangle the
 *    result is the blur, outside it the source. The blur is computed on the whole canvas and
 *    selected by the mask, so the only discontinuities in the REFERENCE are the selection's own
 *    edges and the source's own content.
 *  - The source is built to make a seam show: 0.25 of deterministic integer-hash noise plus 0.75 on
 *    every tile whose (column + row) is odd, so every tile boundary is a 0.75 step and the four tiles
 *    around a corner alternate. A halo that is missing, short, or missing at the corner then changes
 *    the result by an amount far above the gate.
 *
 * A correct tiling reads, for each tile, the source for the tile plus `HALO` = 8 pixels on every
 * side, corners included, then evaluates the same arithmetic per output pixel as the monolithic
 * pass. It is therefore bit-identical to it (discontinuity 0), and the gate (`SEAM_GATE` = 5e-4, the
 * card's number) is a bound far above what a correct tiling produces.
 *
 * Negative controls (`SeamVariant`) are the bugs the gate has to catch: tiles blurred independently
 * (no halo), a halo shorter than the kernel, and a halo that misses the diagonal neighbour's corner.
 *
 * Sensitivity, stated honestly, measured on this source (`chart-seam-torture.test.ts` pins each
 * number): a halo that is shorter than the kernel radius but replicates its last pixel only errs by
 * the tail mass times the difference between the true pixel and the replicated one, and the
 * replicated pixel comes from the same side of the checker step, so only the noise (up to 0.25)
 * differs. Halos of 7, 6 and 5 pixels give discontinuities of 3.0e-6, 4.3e-5 and 3.7e-4, UNDER the
 * gate; 4 pixels gives 2.1e-3 and 0 gives 0.78, over it. The gate catches a halo that is missing,
 * half the radius or less, or missing at the corner; it does not catch a halo one to three pixels
 * short, and a gate of 5e-4 should not be read as promising it does.
 */
import { binomialKernel, blurSeparableClamped, kernelRadius } from './kernels.ts';
import { maxAbsDelta, maxBoundaryDiscontinuity, type BoundaryLines, type PixelRect } from './metrics.ts';

export const TILE_SIZE = 256;
export const SEAM_CANVAS_WIDTH = 1024;
export const SEAM_CANVAS_HEIGHT = 768;
export const SEAM_SELECTION: PixelRect = { x: 61, y: 53, width: 773, height: 519 };
export const SEAM_KERNEL_ORDER = 16;
/** The halo a correct tiling needs: the kernel radius. */
export const HALO = SEAM_KERNEL_ORDER / 2;
/** The card's gate on the max boundary discontinuity. */
export const SEAM_GATE = 5e-4;
/** Tile boundaries inside the canvas: the boundary at x lies between column x - 1 and column x. */
export const SEAM_BOUNDARIES: BoundaryLines = { x: [256, 512, 768], y: [256, 512] };
/** The four tile corners the card names. */
export const NAMED_CORNERS: ReadonlyArray<readonly [number, number]> = [
  [256, 256],
  [512, 256],
  [256, 512],
  [512, 512],
];
/** Half-width of the window examined around each named corner: twice the kernel radius. */
export const CORNER_WINDOW = 2 * HALO;

export type SeamVariant =
  | { kind: 'correct' }
  /** Every tile blurred as if it were the whole image: out-of-tile taps replicate the tile's edge. */
  | { kind: 'independent' }
  /** A halo of `halo` pixels (less than the radius); taps beyond it replicate the halo's edge. */
  | { kind: 'short-halo'; halo: number }
  /** Correct halo on the four sides, but the diagonal corner blocks replicate the tile's own corner pixel. */
  | { kind: 'no-corner-halo' };

const hash32 = (x: number, y: number): number => {
  let h = Math.imul(x + 1, 0x9e3779b1) ^ Math.imul(y + 1, 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
};

/** The source canvas, one float32 per pixel, row-major. Same bytes on every run. */
export function seamSource(): Float32Array {
  const out = new Float32Array(SEAM_CANVAS_WIDTH * SEAM_CANVAS_HEIGHT);
  for (let y = 0; y < SEAM_CANVAS_HEIGHT; y++) {
    for (let x = 0; x < SEAM_CANVAS_WIDTH; x++) {
      const noise = (hash32(x, y) >>> 8) / 16_777_216; // 24 bits, exact in float64
      const odd = (Math.floor(x / TILE_SIZE) + Math.floor(y / TILE_SIZE)) % 2 === 1;
      out[y * SEAM_CANVAS_WIDTH + x] = noise * 0.25 + (odd ? 0.75 : 0);
    }
  }
  return out;
}

const insideSelection = (x: number, y: number): boolean =>
  x >= SEAM_SELECTION.x &&
  x < SEAM_SELECTION.x + SEAM_SELECTION.width &&
  y >= SEAM_SELECTION.y &&
  y < SEAM_SELECTION.y + SEAM_SELECTION.height;

/** The monolithic reference: blur the whole canvas, keep it inside the selection. */
export function monolithicOperation(source: Float32Array): Float32Array {
  const blurred = blurSeparableClamped(
    source,
    SEAM_CANVAS_WIDTH,
    SEAM_CANVAS_HEIGHT,
    binomialKernel(SEAM_KERNEL_ORDER)
  );
  const out = new Float32Array(source.length);
  for (let y = 0; y < SEAM_CANVAS_HEIGHT; y++) {
    for (let x = 0; x < SEAM_CANVAS_WIDTH; x++) {
      const i = y * SEAM_CANVAS_WIDTH + x;
      out[i] = insideSelection(x, y) ? blurred[i]! : source[i]!;
    }
  }
  return out;
}

const clamp = (value: number, low: number, high: number): number => (value < low ? low : value > high ? high : value);

/** The source sample a tile's working buffer holds at canvas position (cx, cy), per variant. */
function tileSample(
  source: Float32Array,
  variant: SeamVariant,
  tile: { x0: number; y0: number; x1: number; y1: number },
  cx: number,
  cy: number
): number {
  const canvasX = (x: number) => clamp(x, 0, SEAM_CANVAS_WIDTH - 1);
  const canvasY = (y: number) => clamp(y, 0, SEAM_CANVAS_HEIGHT - 1);
  switch (variant.kind) {
    case 'correct':
      return source[canvasY(cy) * SEAM_CANVAS_WIDTH + canvasX(cx)]!;
    case 'independent':
      return source[clamp(cy, tile.y0, tile.y1 - 1) * SEAM_CANVAS_WIDTH + clamp(cx, tile.x0, tile.x1 - 1)]!;
    case 'short-halo': {
      const x = clamp(cx, tile.x0 - variant.halo, tile.x1 - 1 + variant.halo);
      const y = clamp(cy, tile.y0 - variant.halo, tile.y1 - 1 + variant.halo);
      return source[canvasY(y) * SEAM_CANVAS_WIDTH + canvasX(x)]!;
    }
    case 'no-corner-halo': {
      const outsideX = cx < tile.x0 || cx >= tile.x1;
      const outsideY = cy < tile.y0 || cy >= tile.y1;
      if (outsideX && outsideY) {
        return source[clamp(cy, tile.y0, tile.y1 - 1) * SEAM_CANVAS_WIDTH + clamp(cx, tile.x0, tile.x1 - 1)]!;
      }
      return source[canvasY(cy) * SEAM_CANVAS_WIDTH + canvasX(cx)]!;
    }
  }
}

/**
 * The tiled operation: for each tile that meets the selection, build a working buffer of the tile
 * plus `HALO` pixels on every side (what the variant says those pixels are), blur it with the same
 * two passes and the same per-pixel arithmetic as the monolithic reference, and keep the tile's own
 * pixels inside the selection. Tiles that miss the selection copy the source.
 */
export function tiledOperation(source: Float32Array, variant: SeamVariant): Float32Array {
  const kernel = binomialKernel(SEAM_KERNEL_ORDER);
  const r = kernelRadius(kernel);
  const out = new Float32Array(source);
  const pad = HALO;
  for (let ty = 0; ty < SEAM_CANVAS_HEIGHT; ty += TILE_SIZE) {
    for (let tx = 0; tx < SEAM_CANVAS_WIDTH; tx += TILE_SIZE) {
      const tile = {
        x0: tx,
        y0: ty,
        x1: Math.min(tx + TILE_SIZE, SEAM_CANVAS_WIDTH),
        y1: Math.min(ty + TILE_SIZE, SEAM_CANVAS_HEIGHT),
      };
      const meets =
        tile.x1 > SEAM_SELECTION.x &&
        tile.x0 < SEAM_SELECTION.x + SEAM_SELECTION.width &&
        tile.y1 > SEAM_SELECTION.y &&
        tile.y0 < SEAM_SELECTION.y + SEAM_SELECTION.height;
      if (!meets) continue;

      const pw = tile.x1 - tile.x0 + 2 * pad;
      const ph = tile.y1 - tile.y0 + 2 * pad;
      const work = new Float32Array(pw * ph);
      for (let j = 0; j < ph; j++) {
        for (let i = 0; i < pw; i++) {
          work[j * pw + i] = tileSample(source, variant, tile, tile.x0 - pad + i, tile.y0 - pad + j);
        }
      }
      // Pass 1: rows over the whole working buffer (the halo rows are needed by pass 2).
      const rows = new Float32Array(pw * ph);
      for (let j = 0; j < ph; j++) {
        for (let i = 0; i < pw; i++) {
          let sum = 0;
          for (let k = 0; k < kernel.length; k++) {
            sum += kernel[k]! * work[j * pw + clamp(i + k - r, 0, pw - 1)]!;
          }
          rows[j * pw + i] = sum;
        }
      }
      // Pass 2: columns, for the tile's own pixels only.
      for (
        let y = Math.max(tile.y0, SEAM_SELECTION.y);
        y < Math.min(tile.y1, SEAM_SELECTION.y + SEAM_SELECTION.height);
        y++
      ) {
        for (
          let x = Math.max(tile.x0, SEAM_SELECTION.x);
          x < Math.min(tile.x1, SEAM_SELECTION.x + SEAM_SELECTION.width);
          x++
        ) {
          const i = x - tile.x0 + pad;
          const j = y - tile.y0 + pad;
          let sum = 0;
          for (let k = 0; k < kernel.length; k++) {
            sum += kernel[k]! * rows[clamp(j + k - r, 0, ph - 1) * pw + i]!;
          }
          out[y * SEAM_CANVAS_WIDTH + x] = sum;
        }
      }
    }
  }
  return out;
}

export type SeamReport = {
  /** The variant's kind for a CPU tiling, or the label a caller gives an output from elsewhere (the GPU). */
  variant: string;
  /** Max over the tile boundaries inside the selection of |jump(tiled) - jump(reference)|. */
  discontinuity: number;
  /** Largest |tiled - reference| anywhere. */
  maxDelta: number;
  /** Largest |tiled - reference| in the windows around the four named corners. */
  cornerDelta: number;
};

/** Largest |a - b| over the square windows of half-width `CORNER_WINDOW` around the named corners. */
export function cornerWindowDelta(a: Float32Array, b: Float32Array): number {
  let worst = 0;
  for (const [cx, cy] of NAMED_CORNERS) {
    const wa: number[] = [];
    const wb: number[] = [];
    for (let y = cy - CORNER_WINDOW; y < cy + CORNER_WINDOW; y++) {
      for (let x = cx - CORNER_WINDOW; x < cx + CORNER_WINDOW; x++) {
        wa.push(a[y * SEAM_CANVAS_WIDTH + x]!);
        wb.push(b[y * SEAM_CANVAS_WIDTH + x]!);
      }
    }
    const d = maxAbsDelta(wa, wb);
    if (Number.isNaN(d)) return Number.NaN;
    if (d > worst) worst = d;
  }
  return worst;
}

/**
 * Measures a tiled result, from any implementation, against the monolithic reference: the seam metric,
 * the largest difference anywhere, and the largest difference in the named corner windows. `label`
 * only names the result in the report. NaN fields when the images do not match the canvas.
 */
export function measureSeamOutput(label: string, tiled: Float32Array, reference: Float32Array): SeamReport {
  return {
    variant: label,
    discontinuity: maxBoundaryDiscontinuity(
      tiled,
      reference,
      SEAM_CANVAS_WIDTH,
      SEAM_CANVAS_HEIGHT,
      SEAM_BOUNDARIES,
      SEAM_SELECTION
    ),
    maxDelta: maxAbsDelta(tiled, reference),
    cornerDelta: cornerWindowDelta(tiled, reference),
  };
}

/** Runs one variant against the monolithic reference and measures it. */
export function measureSeam(
  variant: SeamVariant,
  source = seamSource(),
  reference = monolithicOperation(source)
): SeamReport {
  return measureSeamOutput(variant.kind, tiledOperation(source, variant), reference);
}
