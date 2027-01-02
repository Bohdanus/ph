/**
 * Bayer RAW ingestion on the CPU: sensor linearisation with per-quad black subtraction, the hot / dead
 * pixel impulse filter, and a directional gradient-corrected demosaic (spec: RAW & Parametric Develop Graph,
 * 3.1 and 3.2, Bayer half). Pure functions over a one-channel mosaic; no host dependencies, not wired into
 * any tool, no X-Trans.
 *
 * PIPELINE (spec 6.3 Stage 0 order): `linearizeMosaic` -> `filterHotPixels` -> `demosaicBayer`, whose
 * output is what `developHighlightsToAp1` (highlight-recovery.ts) expects: demosaiced camera RGB, 1.0 at clip.
 *
 * DEMOSAIC. Green is reconstructed at every red / blue site first, then red and blue are interpolated in the
 * colour-difference domain (R - G, B - G) over that green plane.
 *  - Green at a red / blue site c: a horizontal and a vertical estimate, each the mean of the two green
 *    neighbours plus a second-order correction from the same-colour samples two pixels away
 *    (Hamilton-Adams, the directional form of Malvar-He-Cutler's gradient correction):
 *        G_H = (g[x-1] + g[x+1]) / 2 + (2 c - c[x-2] - c[x+2]) / 4
 *    Each is weighted by the spec's directional variance weight, w_H = V_V / (V_H + V_V + 1e-6), where
 *    V_H = |g[x-1] - g[x+1]| + |2 c - c[x-2] - c[x+2]| and V_V likewise: a strong vertical gradient (a
 *    vertical edge) hands the pixel to the HORIZONTAL estimate, which runs along the edge, so there is no
 *    zipper. The result is clamped to the range of the four adjacent greens, which stops highlight ringing
 *    and keeps linear ramps exact.
 *  - Red and blue: at a green site the two same-row (or same-column) neighbours of the wanted colour give
 *    its colour difference; at the opposite colour's site the four diagonal neighbours do. Colour
 *    differences, not raw values, are averaged, so a neutral edge stays neutral.
 *  - Borders mirror the image about its edge pixel (reflect-101), which keeps the CFA phase: every
 *    mirrored sample has the same colour as the site it stands in for, so no border special case is needed.
 *
 * DEVIATIONS FROM THE SPEC TEXT, all deliberate and covered by tests:
 *  - The spec names "Malvar-He-Cutler / RCD hybrid". This is the Hamilton-Adams / MHC directional green
 *    with the spec's own weight, and bilinear colour difference for red / blue; there is no RCD low-pass
 *    ratio stage. Its quality limits are those of that family (see the zipper test for what it does hold).
 *  - "Local cross-channel gradient is flat" (3.1 step 3) is not defined in the spec. Here: the spread of the
 *    four immediate neighbours (which are the other colours at every site) is at most `flatTolerance` of
 *    their mean, the pixel is also more than `neighbourRatio` (1.25) times the brightest of them, and it
 *    exceeds its same-colour maximum by at least `minExcess` in absolute terms. The extra test compares
 *    across colours, so it is deliberately loose: a real highlight larger than a pixel lifts its immediate
 *    neighbours to about its own level and is left alone. Limits: a hot pixel inside a bright area (under 1.8x its
 *    same-colour neighbours) is not detected, and a one-pixel specular whose neighbours stay below 80 % of
 *    its peak is indistinguishable from an impulse and is clamped; so is a 3 x 3 feature visible in only one colour
 *    (saturated red with almost no green or blue), which samples as a single photosite. Neighbours are the same-colour
 *    sites within two pixels that lie inside the image (eight in the interior); a pixel with none (1 x 1, 2 x 2) is
 *    left alone. Dead (stuck-low) pixels are not corrected: the spec text defines only the upper clamp.
 *  - The 1e-6 in the weight is absolute, so the weight is not scale invariant for HDR input; for the
 *    normalised 0..1 mosaic it is the spec's number.
 *  - Black subtraction uses the spec's quad order q = 2 (y mod 2) + (x mod 2) in the mosaic's OWN
 *    coordinates, independent of the CFA pattern. A crop with an odd offset must rotate the quad array.
 *
 * NOT DECIDED HERE (PEWORK-112 owns the decoder contract): crop / orientation, bit packing, endianness,
 * linearisation tables, per-channel gains, and which stages a decoder has already applied.
 */

export type CfaPattern = 'RGGB' | 'BGGR' | 'GRBG' | 'GBRG';
export type CfaColor = 'R' | 'G' | 'B';
export type RgbImage = Readonly<{ width: number; height: number; data: Float32Array }>;
export type Mosaic = Readonly<{ width: number; height: number; data: Float32Array }>;

/** Physical sensor saturation sits just below the ADC clip (spec 3.1). */
export const CLIP_THRESHOLD = 0.985;
export const HOT_PIXEL_RATIO = 1.8;
export const HOT_PIXEL_FLAT_TOLERANCE = 0.5;
export const HOT_PIXEL_MIN_EXCESS = 0.02;
/** The pixel must also stand this far above its brightest immediate neighbour (any colour). */
export const HOT_PIXEL_NEIGHBOUR_RATIO = 1.25;
/** The directional-weight regulariser (spec 3.2). */
export const DIRECTION_EPSILON = 1e-6;

/** Largest finite value representable by the output Float32 arrays. */
const FLOAT32_MAX = 3.4028234663852886e38;

const PATTERNS: readonly CfaPattern[] = ['RGGB', 'BGGR', 'GRBG', 'GBRG'];
/** Mirror margin of the padded copy; at least 3 (see `pad`). Reflection keeps the CFA phase for any value. */
const PAD = 4;

export type LinearizeOptions = Readonly<{
  /** Black level per quad, index q = 2 * (y mod 2) + (x mod 2). */
  blackLevels: readonly [number, number, number, number];
  /** Saturation ceiling in the same units as the raw values. */
  whiteLevel: number;
  /** r_lin at or above this is flagged clipped. Default 0.985. */
  clipThreshold?: number;
}>;

export type LinearizedMosaic = Readonly<{
  mosaic: Mosaic;
  /** 1 where the linearised value reached the clip threshold. */
  clipMask: Uint8Array;
}>;

function assertSize(width: number, height: number, length: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`bayer: size must be positive integers, got ${width} x ${height}`);
  }
  if (length !== width * height) {
    throw new RangeError(`bayer: data length ${length} does not match ${width} x ${height}`);
  }
}

function assertPattern(cfa: CfaPattern): void {
  if (!PATTERNS.includes(cfa)) throw new RangeError(`bayer: unknown CFA pattern ${String(cfa)}`);
}

/** Colour of the photosite at (x, y). The pattern is read in the order of the quad index. */
export function cfaColorAt(cfa: CfaPattern, x: number, y: number): CfaColor {
  return cfa[((y & 1) << 1) | (x & 1)] as CfaColor;
}

/** Mirror about the edge pixel (reflect-101); keeps parity because the period is even. */
function reflect(i: number, n: number): number {
  if (n === 1) return 0;
  const period = 2 * (n - 1);
  const m = ((i % period) + period) % period;
  return m < n ? m : period - m;
}

/**
 * r_lin = max(0, (raw - B_q) / (W - B_q)) per quad, plus the clip mask (spec 3.1 step 2). Non-finite raw
 * values count as 0. Values above the white level are kept (the mask marks them), not clamped.
 * Unrepresentable Float32 results are rejected.
 */
export function linearizeMosaic(
  raw: ArrayLike<number>,
  width: number,
  height: number,
  options: LinearizeOptions
): LinearizedMosaic {
  assertSize(width, height, raw.length);
  const { blackLevels, whiteLevel } = options;
  const threshold = options.clipThreshold ?? CLIP_THRESHOLD;
  if (blackLevels.length !== 4 || !blackLevels.every((b) => Number.isFinite(b))) {
    throw new RangeError('bayer: blackLevels must be four finite numbers');
  }
  if (!Number.isFinite(whiteLevel)) throw new RangeError(`bayer: whiteLevel must be finite, got ${whiteLevel}`);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new RangeError(`bayer: clipThreshold must be a positive number, got ${threshold}`);
  }
  for (let q = 0; q < 4; q++) {
    if (!(whiteLevel > blackLevels[q]!)) {
      throw new RangeError(`bayer: whiteLevel ${whiteLevel} must exceed black level ${blackLevels[q]} of quad ${q}`);
    }
  }
  const data = new Float32Array(width * height);
  const clipMask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const black = blackLevels[((y & 1) << 1) | (x & 1)]!;
      const v = raw[i]!;
      let lin = 0;
      if (Number.isFinite(v)) {
        const difference = v - black;
        const range = whiteLevel - black;
        // Halving first keeps subtraction finite for extreme finite inputs.
        const ratio =
          Number.isFinite(difference) && Number.isFinite(range)
            ? difference / range
            : (v / 2 - black / 2) / (whiteLevel / 2 - black / 2);
        lin = Math.max(0, ratio);
      }
      if (!Number.isFinite(lin) || lin > FLOAT32_MAX) {
        throw new RangeError('bayer: linearized sample exceeds the Float32 range');
      }
      data[i] = lin;
      clipMask[i] = lin >= threshold ? 1 : 0;
    }
  }
  return { mosaic: { width, height, data }, clipMask };
}

export type HotPixelOptions = Readonly<{
  /** A pixel is a candidate above this multiple of its same-colour maximum. Default 1.8. */
  ratio?: number;
  /** Largest spread of the four immediate neighbours, as a fraction of their mean, to count as flat. Default 0.5. */
  flatTolerance?: number;
  /** Smallest absolute excess over the same-colour maximum. Default 0.02. */
  minExcess?: number;
  /** The pixel must exceed its brightest immediate neighbour by this factor. Default 1.25. */
  neighbourRatio?: number;
}>;

export type HotPixelResult = Readonly<{ mosaic: Mosaic; corrected: number }>;

/**
 * Clamp isolated hot pixels to the maximum of their same-colour neighbours (the sites two pixels away that lie inside
 * the image: eight in the interior, fewer at the border), so a hot
 * photosite does not become a 5 x 5 coloured star in the demosaic (spec 3.1 step 3). Reads the input
 * only, so one correction never changes another pixel's test.
 */
export function filterHotPixels(mosaic: Mosaic, cfa: CfaPattern, options: HotPixelOptions = {}): HotPixelResult {
  const { width, height, data } = mosaic;
  assertSize(width, height, data.length);
  assertPattern(cfa);
  const ratio = options.ratio ?? HOT_PIXEL_RATIO;
  const flatTolerance = options.flatTolerance ?? HOT_PIXEL_FLAT_TOLERANCE;
  const minExcess = options.minExcess ?? HOT_PIXEL_MIN_EXCESS;
  const neighbourRatio = options.neighbourRatio ?? HOT_PIXEL_NEIGHBOUR_RATIO;
  const out = Float32Array.from(data);
  let corrected = 0;
  const at = (x: number, y: number) => data[reflect(y, height) * width + reflect(x, width)]!;
  // With a positive finite ratio both candidate tests only get harder as the running maximum grows, so a pixel can
  // be rejected as soon as one neighbour already rules it out; almost every pixel is rejected on the first read.
  const monotone = ratio > 0 && Number.isFinite(ratio);
  const w2 = 2 * width;
  const offsets = [-w2 - 2, -w2, -w2 + 2, -2, 2, w2 - 2, w2, w2 + 2];
  for (let y = 0; y < height; y++) {
    const interiorRow = y >= 2 && y < height - 2;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const v = data[i]!;
      let maxSame = -Infinity;
      let rejected = false;
      if (interiorRow && x >= 2 && x < width - 2) {
        for (let k = 0; k < 8; k++) {
          maxSame = Math.max(maxSame, data[i + offsets[k]!]!);
          if (monotone && (!(v > ratio * maxSame) || !(v - maxSame >= minExcess))) {
            rejected = true;
            break;
          }
        }
      } else {
        // Border: only the same-colour sites that lie inside the image. Mirroring across the edge is not used: it
        // would alias a pixel onto itself one row or column in from the border, and the site on the pixel's other
        // side is already one of its neighbours. A pixel with none (1 x 1, 2 x 2) is left alone.
        let found = 0;
        for (let dy = -2; dy <= 2; dy += 2) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -2; dx <= 2; dx += 2) {
            const nx = x + dx;
            if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
            maxSame = Math.max(maxSame, data[ny * width + nx]!);
            found++;
          }
        }
        if (found === 0) continue;
      }
      if (rejected || !(v > ratio * maxSame) || !(v - maxSame >= minExcess)) continue;
      const n0 = width === 1 ? at(x, y - 1) : at(x - 1, y);
      const n1 = width === 1 ? at(x, y + 1) : at(x + 1, y);
      const n2 = height === 1 || width === 1 ? n0 : at(x, y - 1);
      const n3 = height === 1 || width === 1 ? n1 : at(x, y + 1);
      const mean = (n0 + n1 + n2 + n3) / 4;
      const spread = Math.max(n0, n1, n2, n3) - Math.min(n0, n1, n2, n3);
      // Flat cross-channel neighbourhood that does not itself rise toward the pixel: a real highlight is
      // blurred by the lens and lifts its immediate neighbours, an impulse does not.
      if (spread <= flatTolerance * Math.max(mean, 1e-6) && v > neighbourRatio * Math.max(n0, n1, n2, n3)) {
        out[i] = maxSame;
        corrected++;
      }
    }
  }
  return { mosaic: { width, height, data: out }, corrected };
}

/**
 * Reflect-padded copy in which negative and non-finite samples are replaced by 0. Reflecting about an edge pixel
 * preserves the parity of the position, so the CFA phase of a padded sample is the same for any PAD; PAD only has
 * to be at least 3 (the green ring one pixel outside the image reads two samples further out).
 */
function pad(mosaic: Mosaic): { data: Float32Array; stride: number } {
  const { width, height, data } = mosaic;
  const stride = width + 2 * PAD;
  const rows = height + 2 * PAD;
  const out = new Float32Array(stride * rows);
  const xs = new Int32Array(stride);
  for (let px = 0; px < stride; px++) xs[px] = reflect(px - PAD, width);
  for (let py = 0; py < rows; py++) {
    const src = reflect(py - PAD, height) * width;
    const dst = py * stride;
    for (let px = 0; px < stride; px++) {
      const v = data[src + xs[px]!]!;
      out[dst + px] = v > 0 && v < Infinity ? v : 0;
    }
  }
  return { data: out, stride };
}

/**
 * Demosaic a Bayer mosaic into interleaved camera RGB (Float32, 3 channels). The input is read only.
 * Negative or non-finite samples count as 0. Output channels are non-negative and finite.
 * Interpolated values outside the Float32 range are rejected.
 */
export function demosaicBayer(mosaic: Mosaic, cfa: CfaPattern): RgbImage {
  const { width, height, data } = mosaic;
  assertSize(width, height, data.length);
  assertPattern(cfa);
  // A single row or column contains only green and one primary. Interpolate
  // along the observed axis and use neutral chroma for the unobserved primary.
  // A lone photosite supplies the only available value for all three channels.
  if (width === 1 || height === 1) {
    const out = new Float32Array(width * height * 3);
    const length = Math.max(width, height);
    const colorAt = (i: number) => cfaColorAt(cfa, width === 1 ? 0 : i, width === 1 ? i : 0);
    const sample = (i: number) => {
      const v = data[i]!;
      return v > 0 && v < Infinity ? v : 0;
    };
    for (let i = 0; i < length; i++) {
      const color = colorAt(i);
      const value = sample(i);
      const adjacent =
        length === 1
          ? value
          : ((i > 0 ? sample(i - 1) : sample(i + 1)) + (i + 1 < length ? sample(i + 1) : sample(i - 1))) / 2;
      const green = color === 'G' ? value : adjacent;
      const red =
        color === 'R'
          ? value
          : color === 'G' && length > 1 && colorAt(i > 0 ? i - 1 : i + 1) === 'R'
            ? adjacent
            : green;
      const blue =
        color === 'B'
          ? value
          : color === 'G' && length > 1 && colorAt(i > 0 ? i - 1 : i + 1) === 'B'
            ? adjacent
            : green;
      out[3 * i] = Math.max(0, red);
      out[3 * i + 1] = Math.max(0, green);
      out[3 * i + 2] = Math.max(0, blue);
    }
    return { width, height, data: out };
  }
  const { data: p, stride } = pad(mosaic);
  const colorAt = (px: number, py: number): CfaColor => cfaColorAt(cfa, px - PAD, py - PAD);

  // Green plane over the image plus a one-pixel ring (needed by the colour differences).
  const green = new Float32Array(stride * 3);
  const fillGreenRow = (py: number): void => {
    const row = (py % 3) * stride;
    for (let px = PAD - 1; px < width + PAD + 1; px++) {
      const i = py * stride + px;
      if (colorAt(px, py) === 'G') {
        green[row + px] = p[i]!;
        continue;
      }
      const c = p[i]!;
      const gl = p[i - 1]!;
      const gr = p[i + 1]!;
      const gu = p[i - stride]!;
      const gd = p[i + stride]!;
      const hCorr = 2 * c - p[i - 2]! - p[i + 2]!;
      const vCorr = 2 * c - p[i - 2 * stride]! - p[i + 2 * stride]!;
      const gH = (gl + gr) / 2 + hCorr / 4;
      const gV = (gu + gd) / 2 + vCorr / 4;
      const vH = Math.abs(gl - gr) + Math.abs(hCorr);
      const vV = Math.abs(gu - gd) + Math.abs(vCorr);
      const wH = vV / (vH + vV + DIRECTION_EPSILON);
      const g = wH * gH + (1 - wH) * gV;
      green[row + px] = Math.min(Math.max(g, Math.min(gl, gr, gu, gd)), Math.max(gl, gr, gu, gd));
    }
  };
  fillGreenRow(PAD - 1);
  fillGreenRow(PAD);

  const out = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const py = y + PAD;
    fillGreenRow(py + 1);
    const prev = ((py - 1) % 3) * stride;
    const curr = (py % 3) * stride;
    const next = ((py + 1) % 3) * stride;
    for (let x = 0; x < width; x++) {
      const px = x + PAD;
      const i = py * stride + px;
      const o = (y * width + x) * 3;
      const color = colorAt(px, py);
      let r: number;
      let g: number;
      let b: number;
      if (color === 'G') {
        g = p[i]!;
        // Both horizontal neighbours of a green site have the same colour; the vertical pair has the other.
        const horizontalIsRed = colorAt(px - 1, py) === 'R';
        const left = p[i - 1]! - green[curr + px - 1]!;
        const right = p[i + 1]! - green[curr + px + 1]!;
        const up = p[i - stride]! - green[prev + px]!;
        const down = p[i + stride]! - green[next + px]!;
        const hMean = (left + right) / 2;
        const vMean = (up + down) / 2;
        if (horizontalIsRed) {
          r = g + hMean;
          b = g + vMean;
        } else {
          b = g + hMean;
          r = g + vMean;
        }
      } else {
        g = green[curr + px]!;
        const diag =
          (p[i - stride - 1]! -
            green[prev + px - 1]! +
            (p[i - stride + 1]! - green[prev + px + 1]!) +
            (p[i + stride - 1]! - green[next + px - 1]!) +
            (p[i + stride + 1]! - green[next + px + 1]!)) /
          4;
        if (color === 'R') {
          r = p[i]!;
          b = g + diag;
        } else {
          b = p[i]!;
          r = g + diag;
        }
      }
      if (Math.max(r, g, b) > FLOAT32_MAX) {
        throw new RangeError('bayer: demosaiced sample exceeds the Float32 range');
      }
      out[o] = Math.max(0, r);
      out[o + 1] = Math.max(0, g);
      out[o + 2] = Math.max(0, b);
    }
  }
  return { width, height, data: out };
}
