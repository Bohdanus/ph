/**
 * Reduce Color Fringing, algo 1, as WebGL2 passes (PEWORK-1039, slice DF-3): GLSL ES 3.00 fragment shaders in
 * `highp int` that reproduce `reduceColorFringingInt` (`defringe-int.ts`, the byte oracle) byte for byte. The
 * runner (`webgl2-filter-runner.ts`, `defringe`) owns the textures, the program cache and the lifecycle; this
 * module owns the shader text, the table texture's layout and contents, and the parameter check.
 *
 * NO FLOAT IN THE PIXEL PATH. Every pass reads with `texelFetch` from an integer sampler and writes an integer
 * attachment; the only float in any of these shaders is the built-in `gl_FragCoord`, converted once to the
 * pixel's integer coordinate (as every pass of the runner does). `webgl2-defringe.test.ts` asserts that no float
 * type, float literal or filtering sampler call appears, and runs the shader text itself (translated
 * mechanically to JavaScript) against the oracle's stages.
 *
 * THE PASSES, and why this split. The oracle's stages are: decode and Oklab per pixel; separable 7x7 luminance
 * max and min; three Sobel magnitudes; the axial gate dilated by `fringeWidth`; the gate; the propagation window;
 * the encode. A window stage needs its whole input plane written first, so each window is its own pass (two for a
 * separable one); everything per-pixel is fused into the pass that first needs it:
 *
 * | # | program              | reads                               | writes   | holds                                        |
 * | - | -------------------- | ----------------------------------- | -------- | -------------------------------------------- |
 * | 1 | `defringe.lab`       | source RGBA8UI, tables              | RGBA32I  | Oklab L, a, b (Q16), luminance Y (Q16)        |
 * | 2 | `defringe.lumaRows`  | pass 1 (.w)                         | RG32I    | max, min of Y over x +-3 (clamped)            |
 * | 3 | `defringe.edgeAxial` | pass 2, source, tables              | RG32I    | phiEdge (Q12), axialRaw (Q12)                 |
 * | 4 | `defringe.dilateRows`| pass 3                              | RG32I    | phiEdge, max of axialRaw over x +-fringeWidth |
 * | 5 | `defringe.gate`      | pass 4, pass 1, source, tables      | RG32I    | gate G (Q12), alpha byte                      |
 * | 6 | `defringe.propagate` | pass 5, pass 1, source, tables      | RGBA8UI  | the output bytes                              |
 *
 * - Pass 1 keeps Y beside Oklab so the luminance window reads one plane; Y and L reach 65536 (white), one past
 *   16 bits, and a, b are signed, so the plane is 32-bit.
 * - Pass 3 finishes the vertical half of the 7x7 window and turns it into phiEdge at once (the window's output
 *   is not needed again), and computes the Sobel magnitudes from the SOURCE bytes through the decode table
 *   (Q16 linear = (Q20 + 8) >> 4, exactly the oracle's `linearQ16`), so no linear-light plane is stored.
 * - Passes 4 and 5 are the separable dilation; a `fringeWidth` of 0 runs them with radius 0, which is the
 *   identity, exactly as the oracle skips the window. Pass 5 then evaluates the gate where the dilated axial
 *   value is known, and stores the alpha byte beside G so the propagation window fetches two texels per
 *   neighbour (gate plane, Oklab plane) instead of three.
 * - Pass 6 is the window, the mix, the inverse Oklab, the encode and the alpha. A pixel whose gate is 0, or
 *   whose neighbours all carry integer weight 0, is the source texel unchanged.
 *
 * OUT-OF-IMAGE FETCHES. The luminance window, the Sobel taps and the dilation CLAMP their coordinates to the image
 * (the oracle's `clampIndex`); the propagation window SKIPS a neighbour outside the image with an explicit test of
 * both coordinates before any fetch (the oracle's `continue`). `texelFetch` outside a texture is undefined
 * behaviour in GLSL, so no fetch here relies on it; every table index is in range by the bounds in the oracle's
 * header. The JavaScript emulator the tests run the shader text on throws on any out-of-range fetch.
 *
 * INTEGER ARITHMETIC. Every intermediate is below 2^31 by the oracle's bound table, so `int` products never wrap.
 * `>>` on a negative `int` extends the sign (GLSL ES 3.00 section 5.9), as JavaScript's does. Integer division
 * appears only in `udiv`, on a non-negative numerator below 2^31 - d and a positive divisor; GLSL ES 3.00 requires
 * `/` to truncate there, and `udiv` also corrects a quotient that is one off (as some drivers that emulated integer
 * division through floats produced), from the exact remainder; on a conforming driver the correction never fires.
 *
 * TABLES. The seven lookup tables (decode, encode thresholds, cube root, spatial and range weights, the two hue
 * windows) are uploaded as ONE R32I texture, 1024 texels wide (WebGL2 guarantees 2048), each table starting on its
 * own row: index i of a table at row `base` is texel (i & 1023, base + (i >> 10)). The 4097-entry hue tables take
 * five rows each. The tables come from the oracle's copy accessors only (`decodeQ20Table()` and so on).
 */
import {
  ALPHA_Q16,
  AXIAL_Q15,
  CHROMA_Q16,
  EDGE_MAX_Q16,
  EDGE_SPAN_Q16,
  HUE_GREEN_UNIT,
  HUE_PURPLE_UNIT,
  LUMA_Q14,
  M_LAB,
  M_LAB_INV,
  M_LMS,
  M_LMS_INV,
  cbrtQ16Table,
  decodeQ20Table,
  encodeQ16Table,
  hueGreenQ12Table,
  huePurpleQ12Table,
  rangeQ14Table,
  spatialQ14Table,
} from './defringe-int.ts';
import {
  FRINGE_MAX_AMOUNT,
  FRINGE_MAX_REACH,
  FRINGE_MAX_WIDTH,
  FRINGE_MIN_REACH,
  type ReduceColorFringingParams,
} from './reduce-color-fringing.ts';

/** Width of the table texture, in texels: half of the 2048 every WebGL2 context must accept. */
export const DEFRINGE_TABLE_WIDTH = 1024;

/** The first row of each table in the table texture; a table of n entries takes ceil(n / 1024) rows. */
export const DEFRINGE_TABLE_ROWS = Object.freeze({
  decode: 0,
  encode: 1,
  cbrt: 2,
  spatial: 3,
  range: 4,
  purple: 6,
  green: 11,
});

/** Rows of the table texture. */
export const DEFRINGE_TABLE_HEIGHT = 16;

/**
 * The table texture's texels, row-major, DEFRINGE_TABLE_WIDTH x DEFRINGE_TABLE_HEIGHT; unused texels are 0.
 * Built fresh on every call from the oracle's copy accessors.
 */
export const defringeTableTexels = (): Int32Array => {
  const texels = new Int32Array(DEFRINGE_TABLE_WIDTH * DEFRINGE_TABLE_HEIGHT);
  const place = (row: number, table: Int32Array) => texels.set(table, row * DEFRINGE_TABLE_WIDTH);
  place(DEFRINGE_TABLE_ROWS.decode, decodeQ20Table());
  place(DEFRINGE_TABLE_ROWS.encode, encodeQ16Table());
  place(DEFRINGE_TABLE_ROWS.cbrt, cbrtQ16Table());
  place(DEFRINGE_TABLE_ROWS.spatial, spatialQ14Table());
  place(DEFRINGE_TABLE_ROWS.range, rangeQ14Table());
  place(DEFRINGE_TABLE_ROWS.purple, huePurpleQ12Table());
  place(DEFRINGE_TABLE_ROWS.green, hueGreenQ12Table());
  return texels;
};

const row3 = (row: readonly number[]) => row.join(', ');

/**
 * The helpers every pass shares, written one statement per line (the tests translate this text to JavaScript
 * line by line). Each helper is the oracle function of the same name.
 */
const PRELUDE = `#version 300 es
precision highp int;
precision highp isampler2D;
precision highp usampler2D;

uniform highp isampler2D u_tables;

const int TABLE_DECODE = ${DEFRINGE_TABLE_ROWS.decode};
const int TABLE_ENCODE = ${DEFRINGE_TABLE_ROWS.encode};
const int TABLE_CBRT = ${DEFRINGE_TABLE_ROWS.cbrt};
const int TABLE_SPATIAL = ${DEFRINGE_TABLE_ROWS.spatial};
const int TABLE_RANGE = ${DEFRINGE_TABLE_ROWS.range};
const int TABLE_PURPLE = ${DEFRINGE_TABLE_ROWS.purple};
const int TABLE_GREEN = ${DEFRINGE_TABLE_ROWS.green};

// Entry index of the table starting at row rowBase; 0 <= index < 1024 * rows of that table.
int tableAt(int rowBase, int index) {
  return texelFetch(u_tables, ivec2(index & 1023, rowBase + (index >> 10)), 0).r;
}

// floor(n / d) for 0 <= n, 0 < d, n + d < 2^31. GLSL truncates; a quotient one off is corrected from the remainder.
int udiv(int n, int d) {
  int q = n / d;
  int r = n - q * d;
  if (r < 0) {
    q = q - 1;
  } else if (r >= d) {
    q = q + 1;
  }
  return q;
}

// floor(sqrt(n)), 0 <= n < 2^31: 16 fixed rounds; res + bit stays below 2^31.
int isqrt(int n) {
  int rem = n;
  int res = 0;
  int bit = 1 << 30;
  for (int i = 0; i < 16; i++) {
    if (rem >= res + bit) {
      rem = rem - (res + bit);
      res = (res >> 1) + bit;
    } else {
      res = res >> 1;
    }
    bit = bit >> 2;
  }
  return res;
}

int smoothstepQ12(int e0, int e1, int x) {
  if (x <= e0) {
    return 0;
  }
  if (x >= e1) {
    return 4096;
  }
  int span = e1 - e0;
  int t = udiv((x - e0) * 4096 + (span >> 1), span);
  int square = t * t;
  int k = 12288 - 2 * t;
  return ((square >> 12) * k + (((square & 4095) * k + 8388608) >> 12)) >> 12;
}

int mulQ12(int a, int b) {
  return (a * b + 2048) >> 12;
}

int dot3Q16(int c0, int c1, int c2, int v0, int v1, int v2) {
  int hi = c0 * (v0 >> 8) + c1 * (v1 >> 8) + c2 * (v2 >> 8);
  int lo = c0 * (v0 & 255) + c1 * (v1 & 255) + c2 * (v2 & 255);
  return (hi + ((lo + 32768) >> 8)) >> 8;
}

int mulQ16(int a, int b) {
  int hi = a * (b >> 8);
  int lo = a * (b & 255);
  return (hi + ((lo + 32768) >> 8)) >> 8;
}

// Q20 in [0, 2^20] to Q16: scaled into [2^17, 2^20] by at most 6 factors of 8, then the table, interpolated.
int cbrtQ16(int x) {
  if (x <= 0) {
    return 0;
  }
  int v = x;
  int shift = 0;
  for (int i = 0; i < 6; i++) {
    if (v < 131072) {
      v = v << 3;
      shift = shift + 1;
    }
  }
  int offset = v - 131072;
  int k = offset >> 10;
  int frac = offset & 1023;
  int y0 = tableAt(TABLE_CBRT, k);
  int y = y0 + (((tableAt(TABLE_CBRT, k + 1) - y0) * frac + 512) >> 10);
  if (shift == 0) {
    return y;
  }
  return (y + (1 << (shift - 1))) >> shift;
}

int lumaQ16(int r, int g, int b) {
  return (${LUMA_Q14[0]} * r + ${LUMA_Q14[1]} * g + ${LUMA_Q14[2]} * b + 8192) >> 14;
}

// Q16 linear (any int) to a byte: the number of encode thresholds at or below c; 8 halvings.
int encodeQ16(int c) {
  int lo = 0;
  int hi = 255;
  for (int i = 0; i < 8; i++) {
    if (lo < hi) {
      int mid = (lo + hi) >> 1;
      if (c >= tableAt(TABLE_ENCODE, mid)) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
  }
  return lo;
}

// Gate-plane Q16 linear light of the three channels of a source texel (the oracle's linearQ16).
ivec4 linearQ16At(uvec4 s) {
  int r = (tableAt(TABLE_DECODE, int(s.r)) + 8) >> 4;
  int g = (tableAt(TABLE_DECODE, int(s.g)) + 8) >> 4;
  int b = (tableAt(TABLE_DECODE, int(s.b)) + 8) >> 4;
  return ivec4(r, g, b, 0);
}
`;

/** Pass 1: Q16 Oklab and luminance per pixel (`linearToOklabQ16`, `lumaQ16(linearQ16(...))`). */
export const DEFRINGE_LAB_FRAGMENT_SHADER = `${PRELUDE}
uniform highp usampler2D u_source;
out ivec4 outValue;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  uvec4 s = texelFetch(u_source, pixel, 0);
  int r20 = tableAt(TABLE_DECODE, int(s.r));
  int g20 = tableAt(TABLE_DECODE, int(s.g));
  int b20 = tableAt(TABLE_DECODE, int(s.b));
  int l = cbrtQ16(dot3Q16(${row3(M_LMS[0])}, r20, g20, b20));
  int m = cbrtQ16(dot3Q16(${row3(M_LMS[1])}, r20, g20, b20));
  int sc = cbrtQ16(dot3Q16(${row3(M_LMS[2])}, r20, g20, b20));
  int labL = dot3Q16(${row3(M_LAB[0])}, l, m, sc);
  int labA = dot3Q16(${row3(M_LAB[1])}, l, m, sc);
  int labB = dot3Q16(${row3(M_LAB[2])}, l, m, sc);
  int luma = lumaQ16((r20 + 8) >> 4, (g20 + 8) >> 4, (b20 + 8) >> 4);
  outValue = ivec4(labL, labA, labB, luma);
}
`;

/** Pass 2: the horizontal half of the 7x7 luminance max and min, x clamped to the image. */
export const DEFRINGE_LUMA_ROWS_FRAGMENT_SHADER = `${PRELUDE}
uniform highp isampler2D u_lab;
out ivec4 outValue;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastX = textureSize(u_lab, 0).x - 1;
  int high = texelFetch(u_lab, pixel, 0).w;
  int low = high;
  for (int k = -3; k <= 3; k++) {
    int u = texelFetch(u_lab, ivec2(clamp(pixel.x + k, 0, lastX), pixel.y), 0).w;
    high = max(high, u);
    low = min(low, u);
  }
  outValue = ivec4(high, low, 0, 0);
}
`;

/**
 * Pass 3: the vertical half of the luminance window, turned into phiEdge, and the axial gate before its
 * dilation: smoothstep of | |grad R| + |grad B| - 2 |grad G| | over the three Sobel magnitudes, taps clamped.
 */
export const DEFRINGE_EDGE_AXIAL_FRAGMENT_SHADER = `${PRELUDE}
uniform highp isampler2D u_rows;
uniform highp usampler2D u_source;
out ivec4 outValue;

int sobelQ15(int n00, int n10, int n20, int n01, int n21, int n02, int n12, int n22) {
  int gx = n20 + 2 * n21 + n22 - n00 - 2 * n01 - n02;
  int gy = n02 + 2 * n12 + n22 - n00 - 2 * n10 - n20;
  int sx = (abs(gx) + 8) >> 4;
  int sy = (abs(gy) + 8) >> 4;
  return isqrt(sx * sx + sy * sy);
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(u_rows, 0);
  ivec4 own = texelFetch(u_rows, pixel, 0);
  int lumaMax = own.x;
  int lumaMin = own.y;
  for (int k = -3; k <= 3; k++) {
    ivec4 u = texelFetch(u_rows, ivec2(pixel.x, clamp(pixel.y + k, 0, size.y - 1)), 0);
    lumaMax = max(lumaMax, u.x);
    lumaMin = min(lumaMin, u.y);
  }
  int phiEdge = mulQ12(smoothstepQ12(${row3(EDGE_SPAN_Q16)}, lumaMax - lumaMin), smoothstepQ12(${row3(EDGE_MAX_Q16)}, lumaMax));
  int x0 = clamp(pixel.x - 1, 0, size.x - 1);
  int x2 = clamp(pixel.x + 1, 0, size.x - 1);
  int y0 = clamp(pixel.y - 1, 0, size.y - 1);
  int y2 = clamp(pixel.y + 1, 0, size.y - 1);
  ivec4 n00 = linearQ16At(texelFetch(u_source, ivec2(x0, y0), 0));
  ivec4 n10 = linearQ16At(texelFetch(u_source, ivec2(pixel.x, y0), 0));
  ivec4 n20 = linearQ16At(texelFetch(u_source, ivec2(x2, y0), 0));
  ivec4 n01 = linearQ16At(texelFetch(u_source, ivec2(x0, pixel.y), 0));
  ivec4 n21 = linearQ16At(texelFetch(u_source, ivec2(x2, pixel.y), 0));
  ivec4 n02 = linearQ16At(texelFetch(u_source, ivec2(x0, y2), 0));
  ivec4 n12 = linearQ16At(texelFetch(u_source, ivec2(pixel.x, y2), 0));
  ivec4 n22 = linearQ16At(texelFetch(u_source, ivec2(x2, y2), 0));
  int gradR = sobelQ15(n00.x, n10.x, n20.x, n01.x, n21.x, n02.x, n12.x, n22.x);
  int gradG = sobelQ15(n00.y, n10.y, n20.y, n01.y, n21.y, n02.y, n12.y, n22.y);
  int gradB = sobelQ15(n00.z, n10.z, n20.z, n01.z, n21.z, n02.z, n12.z, n22.z);
  int axialRaw = smoothstepQ12(${row3(AXIAL_Q15)}, abs(gradR + gradB - 2 * gradG));
  outValue = ivec4(phiEdge, axialRaw, 0, 0);
}
`;

/** Pass 4: the horizontal half of the axial dilation (max over x +- u_radius, clamped); phiEdge passes through. */
export const DEFRINGE_DILATE_ROWS_FRAGMENT_SHADER = `${PRELUDE}
uniform highp isampler2D u_edgeAxial;
uniform int u_radius;
out ivec4 outValue;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastX = textureSize(u_edgeAxial, 0).x - 1;
  ivec4 own = texelFetch(u_edgeAxial, pixel, 0);
  int axial = own.y;
  for (int k = -u_radius; k <= u_radius; k++) {
    axial = max(axial, texelFetch(u_edgeAxial, ivec2(clamp(pixel.x + k, 0, lastX), pixel.y), 0).y);
  }
  outValue = ivec4(own.x, axial, 0, 0);
}
`;

/**
 * Pass 5: the vertical half of the dilation, then the gate (`fringeGateQ12`'s per-pixel loop): edge, axial,
 * alpha, chroma trust and the two hue lobes scaled by their amounts. Writes G and the alpha byte.
 */
export const DEFRINGE_GATE_FRAGMENT_SHADER = `${PRELUDE}
uniform highp isampler2D u_dilated;
uniform highp isampler2D u_lab;
uniform highp usampler2D u_source;
uniform int u_radius;
uniform int u_purpleAmount;
uniform int u_greenAmount;
out ivec4 outValue;

int hueWindow(int a, int b, int chroma, int ux, int uy, int tableRow) {
  int dotAB = a * ux + b * uy;
  if (dotAB <= 0) {
    return 0;
  }
  int d = udiv(dotAB + (chroma >> 1), chroma);
  return tableAt(tableRow, min(d, 4096));
}

int gateQ12(int phiEdge, int axial, int alpha, int a, int b) {
  if (phiEdge == 0 || axial == 0) {
    return 0;
  }
  int phiAlpha = smoothstepQ12(${row3(ALPHA_Q16)}, udiv(alpha * 65536 + 127, 255));
  if (phiAlpha == 0) {
    return 0;
  }
  int chroma = isqrt(a * a + b * b);
  int trust = smoothstepQ12(${row3(CHROMA_Q16)}, chroma);
  if (trust == 0) {
    return 0;
  }
  int purpleLobe = udiv(hueWindow(a, b, chroma, ${row3(HUE_PURPLE_UNIT)}, TABLE_PURPLE) * u_purpleAmount + 50, 100);
  int greenLobe = udiv(hueWindow(a, b, chroma, ${row3(HUE_GREEN_UNIT)}, TABLE_GREEN) * u_greenAmount + 50, 100);
  int phiHue = mulQ12(trust, max(purpleLobe, greenLobe));
  return mulQ12(mulQ12(mulQ12(phiEdge, axial), phiAlpha), phiHue);
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int lastY = textureSize(u_dilated, 0).y - 1;
  ivec4 own = texelFetch(u_dilated, pixel, 0);
  int axial = own.y;
  for (int k = -u_radius; k <= u_radius; k++) {
    axial = max(axial, texelFetch(u_dilated, ivec2(pixel.x, clamp(pixel.y + k, 0, lastY)), 0).y);
  }
  int alpha = int(texelFetch(u_source, pixel, 0).a);
  ivec4 lab = texelFetch(u_lab, pixel, 0);
  outValue = ivec4(gateQ12(own.x, axial, alpha, lab.y, lab.z), alpha, 0, 0);
}
`;

/**
 * Pass 6: the propagation window (`propagateChromaQ16`), the inverse Oklab (`oklabToLinearQ16`), the encode and
 * the alpha. A neighbour outside the image is skipped BEFORE it is fetched; the window's own centre is skipped.
 */
export const DEFRINGE_PROPAGATE_FRAGMENT_SHADER = `${PRELUDE}
uniform highp isampler2D u_gate;
uniform highp isampler2D u_lab;
uniform highp usampler2D u_source;
uniform int u_reach;
out uvec4 outColor;

int roundDiv512(int n, int d) {
  int mag = abs(n);
  int q1 = udiv(mag, d);
  int r = mag - q1 * d;
  int q = q1 * 512 + udiv(r * 512 + (d >> 1), d);
  if (n < 0) {
    return -q;
  }
  return q;
}

int mixQ16(int value, int target, int gate) {
  return value + (((target - value) * gate + 2048) >> 12);
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  uvec4 s = texelFetch(u_source, pixel, 0);
  int mixGate = texelFetch(u_gate, pixel, 0).x;
  if (mixGate == 0) {
    outColor = s;
    return;
  }
  ivec2 size = textureSize(u_gate, 0);
  ivec4 own = texelFetch(u_lab, pixel, 0);
  int sumA = 0;
  int sumB = 0;
  int sumW = 0;
  for (int dy = -u_reach; dy <= u_reach; dy++) {
    int ny = pixel.y + dy;
    if (ny < 0 || ny >= size.y) {
      continue;
    }
    for (int dx = -u_reach; dx <= u_reach; dx++) {
      int nx = pixel.x + dx;
      if (nx < 0 || nx >= size.x || (dx == 0 && dy == 0)) {
        continue;
      }
      ivec4 g = texelFetch(u_gate, ivec2(nx, ny), 0);
      int clean = 4096 - g.x;
      if (clean <= 0) {
        continue;
      }
      int cleanAlpha = (((clean * clean + 2048) >> 12) * g.y + 128) >> 8;
      ivec4 nb = texelFetch(u_lab, ivec2(nx, ny), 0);
      int dL = nb.x - own.x;
      int rangeIndex = (abs(dL) + 32) >> 6;
      int spatialRange = (tableAt(TABLE_SPATIAL, dx * dx + dy * dy) * tableAt(TABLE_RANGE, min(rangeIndex, 1024)) + 8192) >> 14;
      int w = (cleanAlpha * spatialRange + 2048) >> 12;
      if (w == 0) {
        continue;
      }
      sumA += (w * nb.y + 256) >> 9;
      sumB += (w * nb.z + 256) >> 9;
      sumW += w;
    }
  }
  if (sumW == 0) {
    outColor = s;
    return;
  }
  int labA = mixQ16(own.y, roundDiv512(sumA, sumW), mixGate);
  int labB = mixQ16(own.z, roundDiv512(sumB, sumW), mixGate);
  int l0 = dot3Q16(${row3(M_LAB_INV[0])}, own.x, labA, labB);
  int m0 = dot3Q16(${row3(M_LAB_INV[1])}, own.x, labA, labB);
  int s0 = dot3Q16(${row3(M_LAB_INV[2])}, own.x, labA, labB);
  int l = mulQ16(mulQ16(l0, l0), l0);
  int m = mulQ16(mulQ16(m0, m0), m0);
  int sc = mulQ16(mulQ16(s0, s0), s0);
  int red = encodeQ16(dot3Q16(${row3(M_LMS_INV[0])}, l, m, sc));
  int green = encodeQ16(dot3Q16(${row3(M_LMS_INV[1])}, l, m, sc));
  int blue = encodeQ16(dot3Q16(${row3(M_LMS_INV[2])}, l, m, sc));
  outColor = uvec4(uint(red), uint(green), uint(blue), s.a);
}
`;

/** The six programs, in the order the runner draws them. */
export const DEFRINGE_FRAGMENT_SHADERS = Object.freeze({
  'defringe.lab': DEFRINGE_LAB_FRAGMENT_SHADER,
  'defringe.lumaRows': DEFRINGE_LUMA_ROWS_FRAGMENT_SHADER,
  'defringe.edgeAxial': DEFRINGE_EDGE_AXIAL_FRAGMENT_SHADER,
  'defringe.dilateRows': DEFRINGE_DILATE_ROWS_FRAGMENT_SHADER,
  'defringe.gate': DEFRINGE_GATE_FRAGMENT_SHADER,
  'defringe.propagate': DEFRINGE_PROPAGATE_FRAGMENT_SHADER,
});

export type DefringeProgramKey = keyof typeof DEFRINGE_FRAGMENT_SHADERS;

export const DEFRINGE_PROGRAM_KEYS = Object.freeze(Object.keys(DEFRINGE_FRAGMENT_SHADERS) as DefringeProgramKey[]);

/**
 * GPU bytes one `defringe` run holds at its peak, per pixel, and in total for a `pixels`-pixel raster: source
 * RGBA8UI 4, Oklab and luminance RGBA32I 16, two pooled RG32I planes 8 + 8 (the luminance rows, then the dilated
 * axial gate, share one; the edge and axial plane, then the gate and alpha plane, share the other), the result
 * RGBA8UI 4 and the pack RGBA8 4: 44 bytes per pixel, plus the 64 KiB R32I table texture.
 */
export const DEFRINGE_GPU_BYTES_PER_PIXEL = 44;
export const DEFRINGE_TABLE_BYTES = DEFRINGE_TABLE_WIDTH * DEFRINGE_TABLE_HEIGHT * 4;

const readInteger = (name: string, value: unknown, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}, got ${String(value)}`);
  }
  return value;
};

/**
 * The parameters, each read ONCE and checked exactly as `reduceColorFringingInt` checks them (a `RangeError`
 * with the same message), as a frozen copy: what is checked is what runs.
 */
export const readDefringeParams = (params: ReduceColorFringingParams): ReduceColorFringingParams => {
  const purpleAmount = params.purpleAmount;
  const greenAmount = params.greenAmount;
  const fringeWidth = params.fringeWidth;
  const reach = params.reach;
  return Object.freeze({
    purpleAmount: readInteger('purpleAmount', purpleAmount, 0, FRINGE_MAX_AMOUNT),
    greenAmount: readInteger('greenAmount', greenAmount, 0, FRINGE_MAX_AMOUNT),
    fringeWidth: readInteger('fringeWidth', fringeWidth, 0, FRINGE_MAX_WIDTH),
    reach: readInteger('reach', reach, FRINGE_MIN_REACH, FRINGE_MAX_REACH),
  });
};
