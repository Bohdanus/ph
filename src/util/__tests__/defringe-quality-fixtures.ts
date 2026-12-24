/**
 * Seeded fixtures and the tolerance measure for the Reduce Color Fringing quality contract (PEWORK-1038,
 * DF-1). Shared by `defringe-quality.test.ts` (library-maths transcription vs the float `defringeRgba8`)
 * and `filters/__tests__/defringe-int.test.ts` (integer algo 1 vs the float version). Integer generators
 * only (`Math.imul`, shifts), so the bytes are the same on every engine.
 */

export type Rgba8 = { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray };

/** Integer LCG (Numerical Recipes constants); `next()` returns an unsigned 32-bit value. */
export const lcg = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
};

const clampByte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/** Scene 1: a bright blob on a dark field, a purple rim on its left and a green rim on its right, noise. */
export const blobRimScene = (width: number, height: number, seed: number): Rgba8 => {
  const next = lcg(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const cx = width >> 1;
  const cy = height >> 1;
  const radius = (Math.min(width, height) * 3) >> 4;
  const r2 = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
      const noise = (next() >>> 24) % 9;
      let rgb: [number, number, number] = [30, 34, 40];
      if (d2 < r2) rgb = [250, 250, 245];
      else if (d2 < r2 * 1.5) rgb = x < cx ? [200, 90, 220] : [90, 210, 110];
      data[o] = clampByte(rgb[0] + noise);
      data[o + 1] = clampByte(rgb[1] + noise);
      data[o + 2] = clampByte(rgb[2] + noise);
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
};

/**
 * Scene 2: dark strokes against a bright sky, each stroke edged purple on one side and green on the other
 * with a 1-3 px fringe, over a vertical sky gradient; alpha varies by column band (255, 200, 120, 40, 0) so
 * the alpha gate and the alpha weight are exercised.
 */
export const strokeScene = (width: number, height: number, seed: number): Rgba8 => {
  const next = lcg(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const alphas = [255, 200, 120, 40, 0, 255];
  for (let y = 0; y < height; y++) {
    const sky = 200 + Math.floor((y * 50) / height);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const period = 17 + (y >> 4);
      const phase = (x + ((y * 3) >> 2)) % period;
      const fringe = 1 + ((y >> 3) % 3);
      let rgb: [number, number, number] = [sky, sky + 3, 255];
      if (phase < 3) rgb = [20, 18, 25];
      else if (phase < 3 + fringe) rgb = [170, 70, 200];
      else if (phase >= period - fringe) rgb = [70, 190, 90];
      const noise = (next() >>> 25) % 7;
      data[o] = clampByte(rgb[0] + noise - 3);
      data[o + 1] = clampByte(rgb[1] + noise - 3);
      data[o + 2] = clampByte(rgb[2] + noise - 3);
      data[o + 3] = alphas[((x * alphas.length) / width) | 0];
    }
  }
  return { width, height, data };
};

/**
 * Scene 3: pathological. 4x4 cells chosen at random among white, black, purple, green, magenta, cyan and
 * a random colour, so about half the image is a gated edge and many neighbours are fringes themselves.
 */
export const checkerScene = (width: number, height: number, seed: number): Rgba8 => {
  const next = lcg(seed);
  const palette: [number, number, number][] = [
    [255, 255, 255],
    [10, 10, 12],
    [190, 80, 230],
    [80, 220, 100],
    [230, 60, 200],
    [60, 210, 220],
  ];
  const cells = new Uint8Array(Math.ceil(width / 4) * Math.ceil(height / 4) * 3);
  for (let c = 0; c < cells.length; c += 3) {
    const pick = (next() >>> 24) % 7;
    const colour = pick < 6 ? palette[pick] : [next() >>> 24, next() >>> 24, next() >>> 24];
    cells[c] = colour[0];
    cells[c + 1] = colour[1];
    cells[c + 2] = colour[2];
  }
  const data = new Uint8ClampedArray(width * height * 4);
  const cellsAcross = Math.ceil(width / 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = ((y >> 2) * cellsAcross + (x >> 2)) * 3;
      const o = (y * width + x) * 4;
      data[o] = cells[c];
      data[o + 1] = cells[c + 1];
      data[o + 2] = cells[c + 2];
      data[o + 3] = 255 - ((next() >>> 24) & 31);
    }
  }
  return { width, height, data };
};

/**
 * The photo-like fixture: a sky gradient with soft texture, a few dozen specular highlights of random
 * size with soft purple or green halos of random width and hue, and dark branches across bright areas
 * with a purple fringe on one side (the classic lens case). Smooth regions dominate, as in a photograph,
 * and about 2-5 % of pixels are gated.
 */
export const photoLikeScene = (width: number, height: number, seed: number): Rgba8 => {
  const next = lcg(seed);
  const rnd = (n: number) => (next() >>> 8) % n;
  const r = new Float64Array(width * height);
  const g = new Float64Array(width * height);
  const b = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const t = y / height;
      const tex = ((Math.imul(x * 73856093, 1) ^ Math.imul(y, 19349663)) >>> 0) % 11;
      r[i] = 70 + 90 * t + tex;
      g[i] = 100 + 70 * t + tex;
      b[i] = 170 - 60 * t + tex;
    }
  }
  const highlights = 24 + rnd(16);
  for (let h = 0; h < highlights; h++) {
    const cx = rnd(width);
    const cy = rnd(height);
    const radius = 3 + rnd(Math.max(4, width >> 5));
    const rim = 1 + rnd(4);
    const purple = rnd(2) === 0;
    const tint: [number, number, number] = purple
      ? [150 + rnd(80), 50 + rnd(60), 170 + rnd(80)]
      : [50 + rnd(60), 160 + rnd(90), 60 + rnd(70)];
    const outer = radius + rim;
    for (let y = Math.max(0, cy - outer); y < Math.min(height, cy + outer + 1); y++) {
      for (let x = Math.max(0, cx - outer); x < Math.min(width, cx + outer + 1); x++) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        const i = y * width + x;
        if (d2 <= radius * radius) {
          r[i] = 252;
          g[i] = 251;
          b[i] = 247;
        } else if (d2 <= outer * outer) {
          r[i] = (r[i] + 3 * tint[0]) / 4;
          g[i] = (g[i] + 3 * tint[1]) / 4;
          b[i] = (b[i] + 3 * tint[2]) / 4;
        }
      }
    }
  }
  const branches = 6 + rnd(6);
  for (let k = 0; k < branches; k++) {
    let x = rnd(width);
    let y = 0;
    const drift = rnd(5) - 2;
    while (y < height) {
      for (let t = -1; t <= 1; t++) {
        const xx = x + t;
        if (xx >= 0 && xx < width) {
          const i = y * width + xx;
          r[i] = 25;
          g[i] = 22;
          b[i] = 20;
        }
      }
      for (const [xx, colour] of [
        [x - 2, [160, 80, 190]],
        [x + 2, [120, 120, 150]],
      ] as const) {
        if (xx >= 0 && xx < width) {
          const i = y * width + xx;
          r[i] = (r[i] + colour[0]) / 2;
          g[i] = (g[i] + colour[1]) / 2;
          b[i] = (b[i] + colour[2]) / 2;
        }
      }
      y++;
      if (rnd(3) === 0) x += drift + rnd(3) - 1;
      if (x < 0 || x >= width) break;
    }
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const noise = ((next() >>> 24) % 5) - 2;
    data[i * 4] = clampByte(Math.round(r[i]) + noise);
    data[i * 4 + 1] = clampByte(Math.round(g[i]) + noise);
    data[i * 4 + 2] = clampByte(Math.round(b[i]) + noise);
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
};

/** The four fixtures of the quality contract, by name. The photo-like one is 512 x 384 (0.2 MP). */
export const QUALITY_FIXTURES: readonly { readonly name: string; readonly make: () => Rgba8 }[] = [
  { name: 'blob-rim', make: () => blobRimScene(160, 128, 7) },
  { name: 'strokes', make: () => strokeScene(160, 128, 11) },
  { name: 'checker', make: () => checkerScene(128, 128, 3) },
  { name: 'photo-like', make: () => photoLikeScene(512, 384, 2026) },
];

export type ToleranceReport = {
  readonly pixels: number;
  /** Pixels whose largest colour-channel difference exceeds `level`. */
  readonly over: number;
  /** The largest colour-channel difference anywhere. */
  readonly maxDiff: number;
  /** Pixels where either side changed a colour byte of the input (the gated set, as seen in bytes). */
  readonly touched: number;
  /** The first pixel over `level`, for the failure message; null when there is none. */
  readonly first: {
    readonly x: number;
    readonly y: number;
    readonly expected: number[];
    readonly actual: number[];
  } | null;
  /** Alpha bytes that differ (must be 0: both sides keep alpha). */
  readonly alphaDiffs: number;
};

/** Compares `actual` with `expected` per pixel (largest colour-channel difference) against `level`. */
export const compareRgba8 = (
  input: Rgba8,
  expected: Uint8ClampedArray,
  actual: Uint8ClampedArray,
  level: number
): ToleranceReport => {
  let over = 0;
  let maxDiff = 0;
  let touched = 0;
  let alphaDiffs = 0;
  let first: ToleranceReport['first'] = null;
  const pixels = input.width * input.height;
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    let diff = 0;
    let changed = false;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(expected[o + c] - actual[o + c]);
      if (d > diff) diff = d;
      if (expected[o + c] !== input.data[o + c] || actual[o + c] !== input.data[o + c]) changed = true;
    }
    if (expected[o + 3] !== actual[o + 3]) alphaDiffs++;
    if (changed) touched++;
    if (diff > maxDiff) maxDiff = diff;
    if (diff > level) {
      over++;
      if (first === null) {
        first = {
          x: i % input.width,
          y: Math.floor(i / input.width),
          expected: Array.from(expected.slice(o, o + 4)),
          actual: Array.from(actual.slice(o, o + 4)),
        };
      }
    }
  }
  return { pixels, over, maxDiff, touched, first, alphaDiffs };
};

/**
 * THE QUALITY CONTRACT (DF-1), between the float reference `defringeRgba8` and any implementation that
 * claims to be the same filter (the library-maths transcription in `defringe-quality.test.ts`, the integer
 * algo 1 in `filters/defringe-int.ts`): on every fixture above and every parameter set below, at most
 * `MAX_FRACTION_OVER` of the pixels may differ by more than `LEVEL` in any colour channel, and no pixel by
 * more than `HARD_MAX`. Alpha never differs.
 *
 * The numbers come from measurement (18 Dec 2026, node 24): the library-maths transcription and the
 * integer algo 1 both differ from the float version by at most 1 level on EVERY pixel of every fixture and
 * parameter set (0 pixels over 1 level, largest difference 1); the integer version differs by 1 level on
 * 7-28 % of the pixels it rewrites, depending on the fixture and parameter set. The contract keeps the card's 99.9 % and adds a hard cap one
 * level above the measured maximum. Measured sensitivity at the default parameters: a purple hue centre
 * moved by 2 degrees breaches it on every fixture (0.6-18 % of pixels over 1 level), an LMS matrix
 * coefficient moved by 0.01 on every fixture (0.2-15 %).
 */
export const QUALITY_CONTRACT = Object.freeze({ LEVEL: 1, MAX_FRACTION_OVER: 0.001, HARD_MAX: 2 });

/** The parameter sets the contract is measured over: the defaults, the maxima, and a weak mixed setting. */
export const QUALITY_PARAMS = Object.freeze([
  Object.freeze({ purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 }),
  Object.freeze({ purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 }),
  Object.freeze({ purpleAmount: 40, greenAmount: 70, fringeWidth: 0, reach: 1 }),
]);

/** Null when `report` meets the contract, else a message naming the fixture, the parameters and the pixel. */
export const contractBreach = (label: string, report: ToleranceReport): string | null => {
  const allowed = Math.floor(report.pixels * QUALITY_CONTRACT.MAX_FRACTION_OVER);
  if (report.over <= allowed && report.maxDiff <= QUALITY_CONTRACT.HARD_MAX && report.alphaDiffs === 0) return null;
  const at = report.first
    ? ` first at (${report.first.x}, ${report.first.y}): expected ${report.first.expected.join(',')}, got ${report.first.actual.join(',')}`
    : '';
  return (
    `${label}: ${report.over} of ${report.pixels} pixels differ by more than ${QUALITY_CONTRACT.LEVEL} level ` +
    `(allowed ${allowed}), largest difference ${report.maxDiff} (cap ${QUALITY_CONTRACT.HARD_MAX}), ` +
    `${report.alphaDiffs} alpha differences;${at}`
  );
};
