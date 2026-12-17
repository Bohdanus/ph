/**
 * PEWORK-158 (ADR 0010): FROZEN selection-evaluation metrics. Pure, deterministic, over same-size 8-bit masks.
 *
 * - Region IoU: binarise both masks at `threshold` (coverage >= threshold); IoU = |P and T| / |P or T|. Two empty
 *   masks have IoU 1 (they agree perfectly).
 * - Boundary F-score within a band: a boundary pixel is a selected pixel with at least one 4-neighbour INSIDE the
 *   image that is not selected (the image border is not a boundary: a selection cannot extend past the canvas).
 *   Precision = share of predicted boundary pixels within Chebyshev distance <= band of some true boundary pixel;
 *   recall = the converse; F = 2PR / (P + R), 0 when P + R = 0. Both boundaries empty: F = 1; exactly one empty: 0.
 * - Mean absolute alpha error: sum |p - t| / (255 * N), in [0, 1]. Uses the full fractional coverage.
 * - Foreground coverage fraction: sum / (255 * N), the quantity the failure rule (> 90 % or < 1 %) reads.
 */

export function binarise(mask: Uint8Array, threshold: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) out[i] = mask[i]! >= threshold ? 1 : 0;
  return out;
}

export function regionIoU(prediction: Uint8Array, truth: Uint8Array, threshold: number): number {
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < truth.length; i += 1) {
    const p = prediction[i]! >= threshold;
    const t = truth[i]! >= threshold;
    if (p && t) intersection += 1;
    if (p || t) union += 1;
  }
  return union === 0 ? 1 : intersection / union;
}

/** Indices of the boundary pixels of a binary (0/1) mask, see the module comment. */
export function boundaryPixels(binary: Uint8Array, width: number, height: number): number[] {
  const out: number[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (binary[i] !== 1) continue;
      if (
        (x > 0 && binary[i - 1] !== 1) ||
        (x < width - 1 && binary[i + 1] !== 1) ||
        (y > 0 && binary[i - width] !== 1) ||
        (y < height - 1 && binary[i + width] !== 1)
      ) {
        out.push(i);
      }
    }
  }
  return out;
}

function matchedShare(from: number[], to: Uint8Array, width: number, height: number, band: number): number {
  let matched = 0;
  for (const i of from) {
    const x = i % width;
    const y = (i - x) / width;
    let hit = false;
    for (let yy = Math.max(0, y - band); yy <= Math.min(height - 1, y + band) && !hit; yy += 1) {
      for (let xx = Math.max(0, x - band); xx <= Math.min(width - 1, x + band); xx += 1) {
        if (to[yy * width + xx] === 1) {
          hit = true;
          break;
        }
      }
    }
    if (hit) matched += 1;
  }
  return matched / from.length;
}

export function boundaryFScore(
  prediction: Uint8Array,
  truth: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  band: number
): number {
  const pb = boundaryPixels(binarise(prediction, threshold), width, height);
  const tb = boundaryPixels(binarise(truth, threshold), width, height);
  if (pb.length === 0 && tb.length === 0) return 1;
  if (pb.length === 0 || tb.length === 0) return 0;
  const pMap = new Uint8Array(width * height);
  const tMap = new Uint8Array(width * height);
  for (const i of pb) pMap[i] = 1;
  for (const i of tb) tMap[i] = 1;
  const precision = matchedShare(pb, tMap, width, height, band);
  const recall = matchedShare(tb, pMap, width, height, band);
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

export function meanAbsoluteAlphaError(prediction: Uint8Array, truth: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < truth.length; i += 1) sum += Math.abs(prediction[i]! - truth[i]!);
  return truth.length === 0 ? 0 : sum / (255 * truth.length);
}

export function coverageFraction(mask: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < mask.length; i += 1) sum += mask[i]!;
  return mask.length === 0 ? 0 : sum / (255 * mask.length);
}
