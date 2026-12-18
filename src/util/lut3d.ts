/**
 * 3D LUT loading and interpolation (Develop-graph spec §5.3 slice).
 *
 * Hardware-style trilinear interpolation mixes colourful lattice corners into neutral
 * input and leaves Mach-band creases along the grey diagonal. Tetrahedral (simplex)
 * interpolation splits each cell along the neutral axis (0,0,0)->(1,1,1), so every
 * tetrahedron contains both neutral corners and a neutral input only ever blends neutral
 * nodes. It also needs 4 lattice reads instead of 8.
 *
 * Pure CPU math with no canvas or GPU dependency: a reference for the canvas/ImageData
 * host today and a test oracle for a later shader port.
 */

export type Rgb = readonly [number, number, number];

export type Lut3D = Readonly<{
  size: number;
  domainMin: Rgb;
  domainMax: Rgb;
  /** RGB triples, red varying fastest: index = 3 * (r + size * (g + size * b)). */
  data: Float32Array;
  title?: string;
}>;

/** Largest accepted lattice size. 129^3 RGB floats is about 26 MB. */
export const MAX_LUT3D_SIZE = 129;
export const MIN_LUT3D_SIZE = 2;

export class CubeLutParseError extends Error {
  constructor(message: string, lineNumber?: number) {
    super(lineNumber === undefined ? message : `${message} (cube file line ${lineNumber})`);
    this.name = 'CubeLutParseError';
  }
}

const DECIMAL_NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/** Number() also reads 0x, 0b and 0o literals; .cube files only use decimal syntax. */
function parseDecimal(token: string | undefined): number {
  return token !== undefined && DECIMAL_NUMBER.test(token) ? Number(token) : Number.NaN;
}

function parseTriple(tokens: string[], keyword: string, lineNumber: number): Rgb {
  const values = tokens.slice(1).map(parseDecimal);
  if (values.length !== 3 || values.some((value) => !Number.isFinite(value))) {
    throw new CubeLutParseError(`${keyword} needs three numbers`, lineNumber);
  }
  return [values[0]!, values[1]!, values[2]!];
}

/**
 * Parse an Adobe/Resolve `.cube` 3D LUT. 1D LUTs are rejected. Resolve's
 * `LUT_3D_INPUT_RANGE min max` is read as the same domain on all three channels. Header
 * keywords must come before the first data row, and LUT_3D_SIZE may appear only once.
 */
export function parseCubeLut(text: string): Lut3D {
  let size = 0;
  let title: string | undefined;
  const domainKeywords = new Set<string>();
  let domainMin: Rgb = [0, 0, 0];
  let domainMax: Rgb = [1, 1, 1];
  let data: Float32Array | null = null;
  let filled = 0;

  const lines = text.split(/\r\n|\r|\n/);
  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const line = lines[index]!.trim();
    if (line === '' || line.startsWith('#')) continue;

    const tokens = line.split(/\s+/);
    const keyword = tokens[0]!.toUpperCase();
    if (keyword === 'TITLE' && data === null) {
      title = line.slice(5).trim().replace(/^"|"$/g, '');
    } else if (keyword === 'LUT_1D_SIZE') {
      throw new CubeLutParseError('1D LUTs are not supported', lineNumber);
    } else if (data !== null && !/^[-+.\d]/.test(keyword)) {
      throw new CubeLutParseError(`Header keyword ${tokens[0]} after data rows`, lineNumber);
    } else if (keyword === 'LUT_3D_SIZE') {
      if (size !== 0) throw new CubeLutParseError('Duplicate LUT_3D_SIZE', lineNumber);
      size = parseDecimal(tokens[1]);
      if (!Number.isInteger(size) || size < MIN_LUT3D_SIZE || size > MAX_LUT3D_SIZE) {
        throw new CubeLutParseError(
          `LUT_3D_SIZE must be an integer from ${MIN_LUT3D_SIZE} to ${MAX_LUT3D_SIZE}`,
          lineNumber
        );
      }
    } else if (
      (keyword === 'DOMAIN_MIN' || keyword === 'DOMAIN_MAX' || keyword === 'LUT_3D_INPUT_RANGE') &&
      (domainKeywords.has(keyword) ||
        (keyword === 'LUT_3D_INPUT_RANGE' ? domainKeywords.size > 0 : domainKeywords.has('LUT_3D_INPUT_RANGE')))
    ) {
      throw new CubeLutParseError(`Duplicate or conflicting domain line ${tokens[0]}`, lineNumber);
    } else if (keyword === 'DOMAIN_MIN') {
      domainKeywords.add(keyword);
      domainMin = parseTriple(tokens, 'DOMAIN_MIN', lineNumber);
    } else if (keyword === 'DOMAIN_MAX') {
      domainKeywords.add(keyword);
      domainMax = parseTriple(tokens, 'DOMAIN_MAX', lineNumber);
    } else if (keyword === 'LUT_3D_INPUT_RANGE') {
      domainKeywords.add(keyword);
      const range = tokens.slice(1).map(parseDecimal);
      if (tokens.length !== 3 || range.some((value) => !Number.isFinite(value))) {
        throw new CubeLutParseError('LUT_3D_INPUT_RANGE needs two numbers', lineNumber);
      }
      domainMin = [range[0]!, range[0]!, range[0]!];
      domainMax = [range[1]!, range[1]!, range[1]!];
    } else if (/^[-+.\d]/.test(keyword)) {
      if (size === 0) throw new CubeLutParseError('Data before LUT_3D_SIZE', lineNumber);
      if (data === null) data = new Float32Array(size * size * size * 3);
      const triple = parseTriple(['', ...tokens], 'data row', lineNumber);
      if (filled + 3 > data.length) throw new CubeLutParseError('More data rows than size^3', lineNumber);
      for (let channel = 0; channel < 3; channel++) {
        const value = Math.fround(triple[channel]!);
        if (!Number.isFinite(value)) {
          throw new CubeLutParseError(`Data row component ${channel + 1} must fit in finite Float32`, lineNumber);
        }
        data[filled++] = value;
      }
    } else if (keyword.startsWith('LUT_') || keyword.startsWith('DOMAIN_')) {
      throw new CubeLutParseError(`Unsupported keyword ${tokens[0]}`, lineNumber);
    }
    // Other unknown header lines are ignored, as most .cube readers do.
  }

  if (size === 0) throw new CubeLutParseError('Missing LUT_3D_SIZE');
  const expected = size * size * size * 3;
  if (data === null || filled !== expected) {
    throw new CubeLutParseError(`Expected ${expected / 3} data rows, found ${filled / 3}`);
  }
  for (let axis = 0; axis < 3; axis++) {
    if (!(domainMax[axis]! > domainMin[axis]!)) {
      throw new CubeLutParseError('DOMAIN_MAX must be greater than DOMAIN_MIN on every channel');
    }
  }
  return { size, domainMin, domainMax, data, ...(title === undefined ? {} : { title }) };
}

/** Build a LUT by evaluating `fn` at every lattice node over [0, 1]^3. */
export function buildLut3D(size: number, fn: (r: number, g: number, b: number) => Rgb): Lut3D {
  if (!Number.isInteger(size) || size < MIN_LUT3D_SIZE || size > MAX_LUT3D_SIZE) {
    throw new RangeError(`LUT size must be an integer from ${MIN_LUT3D_SIZE} to ${MAX_LUT3D_SIZE}`);
  }
  const data = new Float32Array(size * size * size * 3);
  const last = size - 1;
  let offset = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const out = fn(r / last, g / last, b / last);
        for (let channel = 0; channel < 3; channel++) {
          const value = Math.fround(out[channel]!);
          if (!Number.isFinite(value)) {
            throw new RangeError(`LUT node (${r}, ${g}, ${b}) component ${channel + 1} must fit in finite Float32`);
          }
          data[offset++] = value;
        }
      }
    }
  }
  return { size, domainMin: [0, 0, 0], domainMax: [1, 1, 1], data };
}

/**
 * Like normalizeAxis, but an infinity stays infinite so extrapolation is monotone all the way out:
 * an identity LUT maps +Infinity to +Infinity, just as it maps 1e300 to 1e300. NaN maps to the minimum.
 */
function extrapolationAxis(lut: Lut3D, value: number, axis: 0 | 1 | 2): number {
  if (Number.isNaN(value)) return 0;
  const min = lut.domainMin[axis];
  return (value - min) / (lut.domainMax[axis] - min);
}

function normalizeAxis(lut: Lut3D, value: number, axis: 0 | 1 | 2): number {
  const min = lut.domainMin[axis];
  const span = lut.domainMax[axis] - min;
  // NaN has no position, so it maps to the domain minimum. Infinities clamp to their own
  // edge instead of folding onto the minimum.
  if (Number.isNaN(value)) return 0;
  if (value === Infinity) return 1;
  if (value === -Infinity) return 0;
  return (value - min) / span;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function node(lut: Lut3D, r: number, g: number, b: number, channel: number): number {
  return lut.data[3 * (r + lut.size * (g + lut.size * b)) + channel]!;
}

/** Tetrahedral interpolation at a point already normalised to [0, 1]^3. */
function tetrahedralUnit(lut: Lut3D, ur: number, ug: number, ub: number, out: number[]): number[] {
  const last = lut.size - 1;
  const qr = clamp01(ur) * last;
  const qg = clamp01(ug) * last;
  const qb = clamp01(ub) * last;
  const ir = Math.min(Math.floor(qr), last - 1);
  const ig = Math.min(Math.floor(qg), last - 1);
  const ib = Math.min(Math.floor(qb), last - 1);
  const fr = qr - ir;
  const fg = qg - ig;
  const fb = qb - ib;

  // Walk the cell from (0,0,0) to (1,1,1) crossing the axes in descending order of the
  // fractional offsets. The weights below are the barycentric coordinates in that simplex.
  let w1: number, w2: number, w3: number;
  let r1 = 0,
    g1 = 0,
    b1 = 0;
  let r2 = 0,
    g2 = 0,
    b2 = 0;
  if (fr >= fg) {
    if (fg >= fb) {
      w1 = fr - fg;
      w2 = fg - fb;
      w3 = fb;
      r1 = 1;
      r2 = 1;
      g2 = 1;
    } else if (fr >= fb) {
      w1 = fr - fb;
      w2 = fb - fg;
      w3 = fg;
      r1 = 1;
      r2 = 1;
      b2 = 1;
    } else {
      w1 = fb - fr;
      w2 = fr - fg;
      w3 = fg;
      b1 = 1;
      r2 = 1;
      b2 = 1;
    }
  } else if (fb > fg) {
    w1 = fb - fg;
    w2 = fg - fr;
    w3 = fr;
    b1 = 1;
    g2 = 1;
    b2 = 1;
  } else if (fb > fr) {
    w1 = fg - fb;
    w2 = fb - fr;
    w3 = fr;
    g1 = 1;
    g2 = 1;
    b2 = 1;
  } else {
    w1 = fg - fr;
    w2 = fr - fb;
    w3 = fb;
    g1 = 1;
    r2 = 1;
    g2 = 1;
  }
  const w0 = 1 - (w1 + w2 + w3);

  for (let channel = 0; channel < 3; channel++) {
    out[channel] =
      w0 * node(lut, ir, ig, ib, channel) +
      w1 * node(lut, ir + r1, ig + g1, ib + b1, channel) +
      w2 * node(lut, ir + r2, ig + g2, ib + b2, channel) +
      w3 * node(lut, ir + 1, ig + 1, ib + 1, channel);
  }
  return out;
}

/** Tetrahedral lookup. Input outside the LUT domain is clamped to it. */
export function sampleLut3DTetrahedral(lut: Lut3D, rgb: Rgb, out: number[] = [0, 0, 0]): number[] {
  return tetrahedralUnit(
    lut,
    normalizeAxis(lut, rgb[0], 0),
    normalizeAxis(lut, rgb[1], 1),
    normalizeAxis(lut, rgb[2], 2),
    out
  );
}

/** Trilinear lookup, kept as the comparison baseline for the tetrahedral path. */
export function sampleLut3DTrilinear(lut: Lut3D, rgb: Rgb, out: number[] = [0, 0, 0]): number[] {
  const last = lut.size - 1;
  const qr = clamp01(normalizeAxis(lut, rgb[0], 0)) * last;
  const qg = clamp01(normalizeAxis(lut, rgb[1], 1)) * last;
  const qb = clamp01(normalizeAxis(lut, rgb[2], 2)) * last;
  const ir = Math.min(Math.floor(qr), last - 1);
  const ig = Math.min(Math.floor(qg), last - 1);
  const ib = Math.min(Math.floor(qb), last - 1);
  const fr = qr - ir;
  const fg = qg - ig;
  const fb = qb - ib;
  for (let channel = 0; channel < 3; channel++) {
    let sum = 0;
    for (let corner = 0; corner < 8; corner++) {
      const dr = corner & 1;
      const dg = (corner >> 1) & 1;
      const db = (corner >> 2) & 1;
      const weight = (dr ? fr : 1 - fr) * (dg ? fg : 1 - fg) * (db ? fb : 1 - fb);
      sum += weight * node(lut, ir + dr, ig + dg, ib + db, channel);
    }
    out[channel] = sum;
  }
  return out;
}

/**
 * Tetrahedral lookup that continues the LUT linearly past its domain instead of clamping,
 * for scene-referred super-white input (a LUT authored over a shaper such as ACEScct only
 * covers part of the unbounded range). Beyond an edge it follows the tangent of the edge
 * cell, one axis at a time. Inside the domain it equals sampleLut3DTetrahedral.
 */
export function sampleLut3DTetrahedralExtrapolated(lut: Lut3D, rgb: Rgb, out: number[] = [0, 0, 0]): number[] {
  const u: [number, number, number] = [
    extrapolationAxis(lut, rgb[0], 0),
    extrapolationAxis(lut, rgb[1], 1),
    extrapolationAxis(lut, rgb[2], 2),
  ];
  const clamped: [number, number, number] = [clamp01(u[0]), clamp01(u[1]), clamp01(u[2])];
  tetrahedralUnit(lut, clamped[0], clamped[1], clamped[2], out);

  const step = 1 / (lut.size - 1);
  const edgeHigh = [0, 0, 0];
  const edgeLow = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const excess = u[axis]! - clamped[axis]!;
    if (excess === 0) continue;
    const high = [...clamped] as [number, number, number];
    const low = [...clamped] as [number, number, number];
    if (excess > 0) {
      high[axis] = 1;
      low[axis] = 1 - step;
    } else {
      high[axis] = step;
      low[axis] = 0;
    }
    tetrahedralUnit(lut, high[0], high[1], high[2], edgeHigh);
    tetrahedralUnit(lut, low[0], low[1], low[2], edgeLow);
    for (let channel = 0; channel < 3; channel++) {
      const slope = (edgeHigh[channel]! - edgeLow[channel]!) / step;
      // A flat edge stays flat even for an infinite excess (0 * Infinity would be NaN).
      if (slope !== 0) out[channel]! += slope * excess;
    }
  }
  return out;
}

/** Blend between the input and the graded colour. strength is clamped to [0, 1]. */
export function mixLutStrength(original: Rgb, graded: Rgb, strength: number): [number, number, number] {
  const s = clamp01(Number.isFinite(strength) ? strength : 0);
  if (s === 0) return [original[0], original[1], original[2]];
  if (s === 1) return [graded[0], graded[1], graded[2]];
  return [
    original[0] + (graded[0] - original[0]) * s,
    original[1] + (graded[1] - original[1]) * s,
    original[2] + (graded[2] - original[2]) * s,
  ];
}

const ACES_CCT_BREAK_LINEAR = 0.0078125;
const ACES_CCT_BREAK_ENCODED = 0.155251141552511;
const ACES_CCT_SLOPE = 10.5402377416545;
const ACES_CCT_OFFSET = 0.0729055341958355;
const ACES_CCT_LOG_SPAN = 17.52;
const ACES_CCT_LOG_OFFSET = 9.72;

/** ACEScct (S-2016-001) transfer function: linear AP1 to the quasi-log LUT shaper. */
export function acesCctEncode(linear: number): number {
  if (linear <= ACES_CCT_BREAK_LINEAR) return ACES_CCT_SLOPE * linear + ACES_CCT_OFFSET;
  return (Math.log2(linear) + ACES_CCT_LOG_OFFSET) / ACES_CCT_LOG_SPAN;
}

export function acesCctDecode(encoded: number): number {
  if (encoded <= ACES_CCT_BREAK_ENCODED) return (encoded - ACES_CCT_OFFSET) / ACES_CCT_SLOPE;
  return 2 ** (encoded * ACES_CCT_LOG_SPAN - ACES_CCT_LOG_OFFSET);
}
