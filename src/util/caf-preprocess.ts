/**
 * Internal Content-Aware Fill preprocessing. Inputs are the validated geometry
 * and binary hole mask of one level; no image/UI ownership is transferred.
 */

/** Inclusive Chebyshev dilation in O(width * height), independent of radius. */
export function dilateCafHole(mask: Uint8Array, w: number, h: number, rad: number): Uint8Array {
  if (rad <= 0) return mask;
  // Radius beyond either axis is equivalent to covering that entire axis.
  const rx = Math.min(rad, w - 1);
  const ry = Math.min(rad, h - 1);
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let count = 0;
    for (let x = 0; x <= rx; x++) count += mask[row + x]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = count > 0 ? 1 : 0;
      if (x >= rx) count -= mask[row + x - rx]!;
      if (x + rx + 1 < w) count += mask[row + x + rx + 1]!;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = 0; y <= ry; y++) count += tmp[y * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = count > 0 ? 1 : 0;
      if (y >= ry) count -= tmp[(y - ry) * w + x]!;
      if (y + ry + 1 < h) count += tmp[(y + ry + 1) * w + x]!;
    }
  }
  return out;
}

/**
 * The same simultaneous 8-neighbour onion-peeling initialization, but visit
 * each hole once in its distance wave rather than scanning the full level per
 * wave. Status 2 means queued, NOT filled; a wave can write its values in
 * place without those values becoming visible to another pixel in that wave.
 */
export function initializeCafHoleColors(w: number, h: number, hole: Uint8Array, lab: Float32Array): void {
  const n = w * h;
  const filled = new Uint8Array(n);
  let remaining = 0;
  for (let i = 0; i < n; i++) {
    if (hole[i]) remaining++;
    else filled[i] = 1;
  }
  if (remaining === 0 || remaining === n) return;
  // One queue slot per hole. Mark before enqueue so converging frontiers
  // cannot add the same pixel twice. The signed index range is checked by CAF.
  const queue = new Int32Array(remaining);
  let head = 0;
  let tail = 0;

  const enqueueNeighbors = (i: number) => {
    const x = i % w;
    const y = Math.floor(i / w);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (filled[j] !== 0) continue;
        filled[j] = 2;
        queue[tail++] = j;
      }
    }
  };

  for (let i = 0; i < n; i++) if (filled[i] === 1) enqueueNeighbors(i);

  while (head < tail) {
    const waveEnd = tail;
    // Keep the original accumulation order and Float32 assignment. Only
    // earlier waves/known pixels contribute, exactly as with the old scan.
    for (let k = head; k < waveEnd; k++) {
      const i = queue[k]!;
      const x = i % w;
      const y = Math.floor(i / w);
      let count = 0;
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      let s3 = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (filled[j] !== 1) continue;
          count++;
          s0 += lab[j * 4]!;
          s1 += lab[j * 4 + 1]!;
          s2 += lab[j * 4 + 2]!;
          s3 += lab[j * 4 + 3]!;
        }
      }
      lab[i * 4] = s0 / count;
      lab[i * 4 + 1] = s1 / count;
      lab[i * 4 + 2] = s2 / count;
      lab[i * 4 + 3] = s3 / count;
    }
    // Make the entire wave visible only after all of its averages are done.
    for (; head < waveEnd; head++) {
      const i = queue[head]!;
      filled[i] = 1;
      enqueueNeighbors(i);
    }
  }
}
