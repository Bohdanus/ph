/**
 * PEWORK-158: independent reference implementations, written differently from the production code on purpose.
 *
 * - `referenceLanczos` computes PIL-style Lanczos-3 resampling in plain float64: for every output sample it visits
 *   EVERY source sample, weights it by L((i + 0.5 - centre) / max(1, scale)) (zero outside the window), normalises the
 *   weights, and rounds the pass result half up and clamps to uint8 (horizontal pass, then vertical). No fixed point,
 *   no window bookkeeping. Tolerance against production: at most 1 uint8 level per value (PIL's 22-bit fixed-point
 *   weights can move a value that lies near a .5 rounding boundary by one level, and that can carry through the second
 *   pass); the tests also require that almost all values agree exactly.
 * - `referenceBilinear` is the tent-filter form of the align-corners-false bilinear upsample used for the mask map:
 *   every source sample i contributes max(0, 1 - |s - i|), s = (2d + 1) * src / (2 * dst) - 0.5 clamped. Tolerance 1e-9.
 * - `referenceNormalise` folds max-pixel scaling and the ImageNet affine into one multiply-add,
 *   v * (1 / (M * std)) - mean / std, with its own copy of the constants. Tolerance 1e-6 absolute after float32 storage.
 */
export const REF_MEAN = [0.485, 0.456, 0.406];
export const REF_STD = [0.229, 0.224, 0.225];

const refSinc = (t: number) => (t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t));
const refL = (t: number) => (Math.abs(t) < 3 || t === -3 ? refSinc(t) * refSinc(t / 3) : 0);

function lanczosAxis(src: Uint8Array, n: number, out: number, lines: number, horizontal: boolean): Uint8Array {
  const scale = n / out;
  const fs = Math.max(1, scale);
  const result = new Uint8Array(out * lines);
  for (let line = 0; line < lines; line += 1) {
    for (let o = 0; o < out; o += 1) {
      const centre = (o + 0.5) * scale;
      let wsum = 0;
      let vsum = 0;
      for (let i = 0; i < n; i += 1) {
        const w = refL((i + 0.5 - centre) / fs);
        if (w === 0) continue;
        const v = horizontal ? src[line * n + i]! : src[i * lines + line]!;
        wsum += w;
        vsum += w * v;
      }
      const value = Math.min(255, Math.max(0, Math.floor(vsum / wsum + 0.5)));
      if (horizontal) result[line * out + o] = value;
      else result[o * lines + line] = value;
    }
  }
  return result;
}

export function referenceLanczos(plane: Uint8Array, w: number, h: number, outW: number, outH: number): Uint8Array {
  const afterH = outW === w ? plane : lanczosAxis(plane, w, outW, h, true);
  return outH === h ? new Uint8Array(afterH) : lanczosAxis(afterH, h, outH, outW, false);
}

export function referenceBilinear(map: ArrayLike<number>, size: number, outW: number, outH: number): Float64Array {
  const coord = (d: number, dst: number) => Math.min(size - 1, Math.max(0, ((2 * d + 1) * size) / (2 * dst) - 0.5));
  const tent = (s: number, i: number) => Math.max(0, 1 - Math.abs(s - i));
  const out = new Float64Array(outW * outH);
  for (let dy = 0; dy < outH; dy += 1) {
    const sy = coord(dy, outH);
    for (let dx = 0; dx < outW; dx += 1) {
      const sx = coord(dx, outW);
      let acc = 0;
      for (let j = 0; j < size; j += 1) {
        const wy = tent(sy, j);
        if (wy === 0) continue;
        for (let i = 0; i < size; i += 1) acc += wy * tent(sx, i) * map[j * size + i]!;
      }
      out[dy * outW + dx] = acc;
    }
  }
  return out;
}

/** Steps 2 to 4 in reference form, on already-resized uint8 planes: returns NCHW float32. */
export function referenceNormalise(planes: readonly Uint8Array[], size: number): Float32Array {
  const M = Math.max(...planes.map((p) => p.reduce((a, b) => Math.max(a, b), 0)));
  const out = new Float32Array(3 * size * size);
  planes.forEach((p, c) => {
    const a = M === 0 ? 0 : 1 / (M * REF_STD[c]!);
    const b = -REF_MEAN[c]! / REF_STD[c]!;
    for (let i = 0; i < size * size; i += 1) out[c * size * size + i] = p[i]! * a + b;
  });
  return out;
}
