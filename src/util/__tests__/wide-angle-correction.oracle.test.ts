/**
 * PEWORK-1393, beyond wide-angle-correction.test.ts: an independent model of the renderer, written from the lens model and the
 * definition of an invalid pixel in docs/PERSPECTIVE-WARP.md and not from the code, compared with the real renderer over seeded
 * parameter sets, sizes and sources. The model is brute force: one forward mapping per output pixel, one alpha-weighted bilinear
 * sample. A byte is compared with the model's number to within half a unit and 1e-7.
 *
 * What it pins that the module's own tests leave alone: every output byte and the transparent set for accepted input, the exact
 * `invalidPixels` count (pixels past the source, pixels that map to no finite point, pixels past a barrel fold, pixels that are both
 * counted once), a pixel that maps exactly onto the source edge or between the edge and the first texel centre, the largest finite
 * strengths, the blend bounds to the last representable number, and that a refused request allocates nothing.
 *
 * Set WIDE_ANGLE_ORACLE_CASES to run more seeded cases (default 400 for each of three seeds, well under a second) and WIDE_ANGLE_ORACLE_HEAVY=1 to also
 * render the 25,000,000 pixel limit once (a few seconds, 100 MB buffers).
 * The most negative finite `k1` has its own case: the model above has no number for its slope at the principal point.
 */
import { describe, expect, it } from 'vitest';

import { renderWideAngleCorrected, sourcePointForOutput, type WideAngleParams } from '../wide-angle-correction.ts';

type Geo = { principal?: { x: number; y: number }; focal?: number };

function seeded(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Model = Readonly<{
  /** Unrounded output channels. */
  out: Float64Array;
  outside: Uint8Array;
  folded: Uint8Array;
  invalid: number;
  identity: boolean;
  nonFinite: number;
  edgeBand: number;
  /** Pixels whose lens radius is within 1e-9 of the fold: the module's bisected fold distance and this model may split them. */
  foldTies: number;
}>;

/**
 * The doc's model. Pixel centres at (i + 0.5, j + 0.5); v = (q - c) / f with f the half diagonal; the scene ray rho = |v| / fn lands at
 * the lens radius fn * ((1 - blend) * rho + blend * 2 * tan(atan(rho) / 2)); then Brown-Conrady with only k1: w * (1 + k1 |w|^2).
 * A pixel is invalid when the source point is outside [0, w] x [0, h] (NaN included) or the lens radius is at or past the fold of
 * r * (1 + k1 * r^2) (its slope 1 + 3 * k1 * r^2 is not positive), which only a negative k1 has.
 */
function model(src: ImageData, params: WideAngleParams, geo: Geo): Model {
  const { width: w, height: h, data } = src;
  const { k1, blend } = params;
  const fn = geo.focal ?? 1;
  const cx = geo.principal?.x ?? w / 2;
  const cy = geo.principal?.y ?? h / 2;
  const f = Math.hypot(w, h) / 2;
  const n = w * h;
  const out = new Float64Array(n * 4);
  const outside = new Uint8Array(n);
  const folded = new Uint8Array(n);
  if (k1 === 0 && blend === 0) {
    for (let i = 0; i < n * 4; i++) out[i] = data[i]!;
    return { out, outside, folded, invalid: 0, identity: true, nonFinite: 0, edgeBand: 0, foldTies: 0 };
  }
  let invalid = 0;
  let nonFinite = 0;
  let edgeBand = 0;
  let foldTies = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const vx = (x + 0.5 - cx) / f;
      const vy = (y + 0.5 - cy) / f;
      const radius = Math.hypot(vx, vy);
      let wx = vx;
      let wy = vy;
      if (radius > 0 && blend !== 0) {
        const rho = radius / fn;
        const lens = fn * ((1 - blend) * rho + blend * 2 * Math.tan(Math.atan(rho) / 2));
        wx = (vx * lens) / radius;
        wy = (vy * lens) / radius;
      }
      const l2 = wx * wx + wy * wy;
      const factor = 1 + k1 * l2;
      const px = cx + f * (wx * factor);
      const py = cy + f * (wy * factor);
      const inside = px >= 0 && px <= w && py >= 0 && py <= h;
      const fold = k1 < 0 && 1 + 3 * k1 * l2 <= 0;
      if (k1 < 0 && Math.abs(1 + 3 * k1 * l2) < 1e-9) foldTies++;
      outside[i] = inside ? 0 : 1;
      folded[i] = fold ? 1 : 0;
      if (!Number.isFinite(px) || !Number.isFinite(py)) nonFinite++;
      else if (inside && (px < 0.5 || px > w - 0.5 || py < 0.5 || py > h - 0.5)) edgeBand++;
      if (!inside || fold) invalid++;
      if (!inside) continue;
      const u = Math.min(Math.max(px, 0.5), w - 0.5);
      const v = Math.min(Math.max(py, 0.5), h - 0.5);
      const x0 = Math.min(Math.floor(u - 0.5), w - 1);
      const y0 = Math.min(Math.floor(v - 0.5), h - 1);
      const x1 = Math.min(x0 + 1, w - 1);
      const y1 = Math.min(y0 + 1, h - 1);
      const fx = u - 0.5 - x0;
      const fy = v - 0.5 - y0;
      let alpha = 0;
      const colour = [0, 0, 0];
      for (const [tx, wxs] of [
        [x0, 1 - fx],
        [x1, fx],
      ] as const) {
        for (const [ty, wys] of [
          [y0, 1 - fy],
          [y1, fy],
        ] as const) {
          const o = (ty * w + tx) * 4;
          const a = data[o + 3]! * wxs * wys;
          alpha += a;
          for (let c = 0; c < 3; c++) colour[c]! += data[o + c]! * a;
        }
      }
      if (!(alpha > 0)) continue;
      out[i * 4] = colour[0]! / alpha;
      out[i * 4 + 1] = colour[1]! / alpha;
      out[i * 4 + 2] = colour[2]! / alpha;
      out[i * 4 + 3] = alpha;
    }
  }
  return { out, outside, folded, invalid, identity: false, nonFinite, edgeBand, foldTies };
}

function image(width: number, height: number, bytes: Uint8ClampedArray): ImageData {
  return { data: bytes, width, height, colorSpace: 'srgb' } as ImageData;
}

const flat = (width: number, height: number, value = 255): ImageData =>
  image(width, height, new Uint8ClampedArray(width * height * 4).fill(value));

/** Opaque (modes 0, 1, 4) or with transparent and partly transparent pixels (modes 2, 3). */
function makeSource(rnd: () => number, w: number, h: number): ImageData {
  const data = new Uint8ClampedArray(w * h * 4);
  const mode = Math.floor(rnd() * 5);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mode === 0) data.set([255, 255, 255, 255], o);
    else if (mode === 1) data.set([i % w, Math.floor(i / w), 7, 255], o);
    else if (mode === 2) data.set([rnd() * 256, rnd() * 256, rnd() * 256, rnd() * 256], o);
    else if (mode === 3) data.set([rnd() * 256, rnd() * 256, rnd() * 256, rnd() < 0.3 ? 0 : 255], o);
    else data.set([rnd() * 256, rnd() * 256, rnd() * 256, 255], o);
  }
  return image(w, h, data);
}

const SIZES: readonly (readonly [number, number])[] = [
  [1, 1],
  [1, 2],
  [2, 1],
  [1, 7],
  [7, 1],
  [1, 31],
  [31, 1],
  [2, 2],
  [3, 3],
  [4, 4],
  [5, 7],
  [8, 6],
  [9, 9],
  [12, 12],
  [16, 10],
  [17, 13],
  [24, 24],
  [33, 20],
  [40, 30],
  [64, 1],
  [1, 64],
  [47, 47],
  [48, 46],
];
// The strengths the renderer accepts run from tiny to the largest finite number; the most negative one has its own case.
const K1S = [
  0,
  -0,
  1e-300,
  -1e-300,
  1e-15,
  -1e-15,
  1e-12,
  -1e-12,
  1e-9,
  -1e-9,
  1e-6,
  -1e-6,
  0.01,
  -0.01,
  0.05,
  -0.05,
  0.2,
  -0.2,
  0.45,
  -0.45,
  0.6,
  -0.6,
  0.6000001,
  -0.6000001,
  1,
  -1,
  5,
  -5,
  100,
  -100,
  1e6,
  -1e6,
  1e30,
  -1e30,
  1e300,
  -1e300,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
  -Number.MIN_VALUE,
];
const BLENDS = [0, -0, 1e-300, 1e-12, 0.25, 0.5, 0.75, 1 - 1e-12, 1 - 2 ** -53, 1, Number.MIN_VALUE];

type Case = Readonly<{ w: number; h: number; params: WideAngleParams; geo: Geo; src: ImageData }>;

function makeCase(rnd: () => number): Case {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
  const [w, h] = rnd() < 0.8 ? pick(SIZES) : ([1 + Math.floor(rnd() * 48), 1 + Math.floor(rnd() * 48)] as const);
  const kind = rnd();
  let k1: number;
  if (kind < 0.45) k1 = pick(K1S);
  else if (kind < 0.75) k1 = (rnd() * 2 - 1) * 0.6;
  else if (kind < 0.9) k1 = (rnd() < 0.5 ? -1 : 1) * 10 ** (-12 + rnd() * 14);
  else k1 = -(rnd() * 0.6);
  const bk = rnd();
  const blend = bk < 0.4 ? pick(BLENDS) : bk < 0.5 ? 0 : rnd();
  const gk = rnd();
  let geo: Geo = {};
  if (gk < 0.3) geo = { focal: 0.2 + rnd() * 3 };
  else if (gk < 0.55) geo = { principal: { x: (rnd() * 7 - 3) * w, y: (rnd() * 7 - 3) * h } };
  else if (gk < 0.7) geo = { principal: { x: rnd() * w, y: rnd() * h }, focal: 0.3 + rnd() * 2 };
  else if (gk < 0.73) geo = { principal: { x: 1e6, y: -1e6 } };
  else if (gk < 0.76) geo = { principal: { x: 0.5, y: 0.5 }, focal: 1 };
  else if (gk < 0.8) geo = { focal: pick([1e-6, 1e-4, 1e4, 1e6]) };
  return { w, h, params: { k1, blend }, geo, src: makeSource(rnd, w, h) };
}

type Verdict = {
  badBytes: string[];
  badInvalid: string[];
  badSum: string[];
  tally: Record<'identity' | 'foldedAndOutside' | 'foldedInside' | 'nonFinite' | 'edgeBand' | 'opaque', number>;
};

function check(c: Case, verdict: Verdict, label: string): void {
  const real = renderWideAngleCorrected(c.src, c.params, c.geo);
  const m = model(c.src, c.params, c.geo);
  const n = c.w * c.h;
  for (let i = 0; i < n * 4; i++) {
    // Where the sampled alpha is below 1e-3 the colour is a ratio of two tiny numbers, and one ulp of position moves it by a byte:
    // the pixel is transparent whatever its colour, so only its alpha byte is compared.
    if (i % 4 !== 3 && m.out[i - (i % 4) + 3]! < 1e-3) continue;
    // a byte may differ from the model's only where the model's number sits on a rounding tie to within 1e-7
    if (Math.abs(real.data[i]! - m.out[i]!) > 0.5 + 1e-7) {
      verdict.badBytes.push(
        `${label} ${c.w}x${c.h} ${JSON.stringify(c.params)} ${JSON.stringify(c.geo)} byte ${i} real ${real.data[i]} model ${m.out[i]}`
      );
      break;
    }
  }
  if (Math.abs(real.invalidPixels - m.invalid) > m.foldTies)
    verdict.badInvalid.push(
      `${label} ${c.w}x${c.h} ${JSON.stringify(c.params)} ${JSON.stringify(c.geo)} real ${real.invalidPixels} model ${m.invalid}`
    );
  if (m.identity) verdict.tally.identity++;
  let opaque = true;
  for (let i = 3; i < c.src.data.length; i += 4) if (c.src.data[i] !== 255) opaque = false;
  let outsideCount = 0;
  for (let i = 0; i < n; i++) {
    if (m.outside[i]) outsideCount++;
    if (m.folded[i] && m.outside[i]) verdict.tally.foldedAndOutside++;
    if (m.folded[i] && !m.outside[i]) verdict.tally.foldedInside++;
  }
  verdict.tally.nonFinite += m.nonFinite;
  verdict.tally.edgeBand += m.edgeBand;
  if (opaque && !m.identity) {
    // opaque source: every valid pixel is painted, so invalid + valid and painted = width * height
    verdict.tally.opaque++;
    let validPainted = 0;
    for (let i = 0; i < n; i++) if (real.data[i * 4 + 3]! > 0 && !m.folded[i]) validPainted++;
    if (Math.abs(real.invalidPixels + validPainted - n) > m.foldTies)
      verdict.badSum.push(`${label} ${real.invalidPixels} + ${validPainted} != ${n}`);
    // and exactly the pixels past the source are transparent
    let transparent = 0;
    for (let i = 0; i < n; i++) if (real.data[i * 4 + 3] === 0) transparent++;
    if (transparent !== outsideCount)
      verdict.badSum.push(`${label} transparent ${transparent} outside ${outsideCount}`);
  }
}

const CASES = Number(process.env.WIDE_ANGLE_ORACLE_CASES ?? 400);
let memo: Verdict | undefined;
function sweep(): Verdict {
  if (memo) return memo;
  const verdict: Verdict = {
    badBytes: [],
    badInvalid: [],
    badSum: [],
    tally: { identity: 0, foldedAndOutside: 0, foldedInside: 0, nonFinite: 0, edgeBand: 0, opaque: 0 },
  };
  for (const seed of [101, 202, 303]) {
    const rnd = seeded(seed);
    for (let t = 0; t < CASES; t++) check(makeCase(rnd), verdict, `seed ${seed} case ${t}`);
  }
  memo = verdict;
  return verdict;
}

describe('the renderer against an independent model (PEWORK-1393)', () => {
  it('every output byte and the transparent set agree, for sizes from 1 x 1 to 48 x 46 and strengths from tiny to the largest finite', () => {
    expect(sweep().badBytes).toEqual([]);
  });

  it('invalidPixels is the exact count of pixels past the source, at no finite point or past a fold, each counted once (a pixel exactly on the fold may go either way)', () => {
    expect(sweep().badInvalid).toEqual([]);
  });

  it('invalid pixels plus valid painted pixels make width * height on an opaque source, and only pixels past the source are transparent', () => {
    expect(sweep().badSum).toEqual([]);
  });

  it('the sweep reaches every kind of pixel it is meant to judge', () => {
    const { tally } = sweep();
    expect(tally.identity).toBeGreaterThan(0);
    expect(tally.opaque).toBeGreaterThan(100);
    expect(tally.foldedInside).toBeGreaterThan(1000);
    expect(tally.foldedAndOutside).toBeGreaterThan(1000);
    expect(tally.nonFinite).toBeGreaterThan(500);
    expect(tally.edgeBand).toBeGreaterThan(1000);
  });

  it.each([
    [30000, 1],
    [1, 30000],
  ])('agrees on the longest accepted side, %s x %s', (w, h) => {
    const rnd = seeded(7 + w);
    for (const params of [
      { k1: 0.3, blend: 0 },
      { k1: -0.6, blend: 0.5 },
      { k1: 0, blend: 0.7 },
    ]) {
      const verdict: Verdict = {
        badBytes: [],
        badInvalid: [],
        badSum: [],
        tally: { identity: 0, foldedAndOutside: 0, foldedInside: 0, nonFinite: 0, edgeBand: 0, opaque: 0 },
      };
      check({ w, h, params, geo: {}, src: makeSource(rnd, w, h) }, verdict, `${w} x ${h} ${JSON.stringify(params)}`);
      expect(verdict.badBytes).toEqual([]);
      expect(verdict.badInvalid).toEqual([]);
      expect(verdict.badSum).toEqual([]);
    }
  });

  it('counts a pixel with no finite source point (NaN and both infinities) as invalid and leaves it transparent', () => {
    const src = flat(3, 3);
    // Infinity * 0 is NaN on one axis and the other axis is infinite; a focal length of the smallest positive number overflows the scene
    // radius of every pixel but the one on the principal point, which makes both axes NaN there
    for (const [params, geo, invalid] of [
      [{ k1: 1e308, blend: 0 }, { principal: { x: 0.5, y: 1e5 } }, 9],
      [{ k1: 1e300, blend: 0 }, { principal: { x: 1e5, y: 1e5 } }, 9],
      [{ k1: -1e300, blend: 0 }, { principal: { x: 1e5, y: 1e5 } }, 9],
      [{ k1: 0.2, blend: 0.5 }, { focal: Number.MIN_VALUE }, 8],
    ] as const) {
      const out = renderWideAngleCorrected(src, params, geo);
      expect(out.invalidPixels, JSON.stringify([params, geo])).toBe(invalid);
      let painted = 0;
      for (let i = 3; i < out.data.length; i += 4) if (out.data[i]! > 0) painted++;
      expect(painted, JSON.stringify([params, geo])).toBe(9 - invalid);
    }
    const first = sourcePointForOutput(
      { k1: 0.2, blend: 0.5 },
      { width: 3, height: 3, focal: Number.MIN_VALUE },
      { x: 0.5, y: 0.5 }
    );
    expect(Number.isNaN(first.x) && Number.isNaN(first.y)).toBe(true);
  });
});

describe('the strongest barrel model (PEWORK-1393)', () => {
  // The model maps the principal point to itself for every k1, so that pixel is painted and is not past the fold.
  it.each([-1e308, -Number.MAX_VALUE])('counts the pixel at the principal point as valid for k1 = %s', (k1) => {
    const source = {
      data: new Uint8ClampedArray([10, 20, 30, 255]),
      width: 1,
      height: 1,
      colorSpace: 'srgb',
    } as ImageData;
    const out = renderWideAngleCorrected(source, { k1, blend: 0 });
    expect(Array.from(out.data)).toEqual([10, 20, 30, 255]);
    expect(out.invalidPixels).toBe(0);
  });
});

describe('the source edge and the blend bounds (PEWORK-1393)', () => {
  /** Searches the ulps of k1 for a pixel whose real source coordinate is exactly `target` on one axis, with blend 0 and k1 > 0. */
  function exactEdgeCases(axis: 'x' | 'y', rnd: () => number, wanted: number) {
    const found: {
      w: number;
      h: number;
      k1: number;
      principal: { x: number; y: number };
      px: number;
      py: number;
      target: number;
    }[] = [];
    const step = (value: number, up: boolean): number => {
      const buffer = new Float64Array([value]);
      const bits = new BigInt64Array(buffer.buffer);
      bits[0]! += up === value > 0 ? 1n : -1n;
      return buffer[0]!;
    };
    for (let trial = 0; trial < 3000 && found.length < wanted; trial++) {
      const along = 1 + Math.floor(rnd() * 6);
      const across = 1 + 2 * Math.floor(rnd() * 3); // odd, so a pixel centre sits on the principal point's other coordinate
      const w = axis === 'x' ? along : across;
      const h = axis === 'x' ? across : along;
      const size = along;
      const target = rnd() < 0.5 ? 0 : size;
      const c = (rnd() * 3 - 1) * size;
      const pixel = Math.floor(rnd() * size);
      const d = pixel + 0.5 - c;
      if (Math.abs(d) < 1e-3 || Math.abs((target - c) / d) > 50) continue;
      const f = Math.hypot(w, h) / 2;
      const r2 = (d / f) ** 2;
      let k = ((target - c) / d - 1) / r2;
      for (let i = 0; i < 64; i++) k = step(k, false);
      for (let i = 0; i < 160; i++) {
        k = step(k, true);
        if (!(k > 0)) continue;
        const principal = axis === 'x' ? { x: c, y: h / 2 } : { x: w / 2, y: c };
        const px = axis === 'x' ? pixel : (w - 1) / 2;
        const py = axis === 'x' ? (h - 1) / 2 : pixel;
        const p = sourcePointForOutput(
          { k1: k, blend: 0 },
          { width: w, height: h, principal },
          { x: px + 0.5, y: py + 0.5 }
        );
        if ((axis === 'x' ? p.x : p.y) === target) {
          found.push({ w, h, k1: k, principal, px, py, target });
          break;
        }
      }
    }
    return found;
  }

  it.each(['x', 'y'] as const)(
    'a pixel mapped exactly onto the source edge (%s axis) is valid, painted and not counted',
    (axis) => {
      const cases = exactEdgeCases(axis, seeded(axis === 'x' ? 11 : 12), 8);
      expect(cases.length).toBeGreaterThanOrEqual(4);
      expect(cases.some((c) => c.target === 0)).toBe(true);
      expect(cases.some((c) => c.target !== 0)).toBe(true);
      for (const c of cases) {
        const src = flat(c.w, c.h, 200);
        const out = renderWideAngleCorrected(src, { k1: c.k1, blend: 0 }, { principal: c.principal });
        let past = 0;
        for (let y = 0; y < c.h; y++) {
          for (let x = 0; x < c.w; x++) {
            const p = sourcePointForOutput(
              { k1: c.k1, blend: 0 },
              { width: c.w, height: c.h, principal: c.principal },
              { x: x + 0.5, y: y + 0.5 }
            );
            if (!(p.x >= 0 && p.x <= c.w && p.y >= 0 && p.y <= c.h)) past++;
          }
        }
        expect(out.data[(c.py * c.w + c.px) * 4 + 3], JSON.stringify(c)).toBe(200);
        expect(out.invalidPixels, JSON.stringify(c)).toBe(past);
      }
    }
  );

  it('accepts every blend and k1 the model has an inverse for, to the last representable number, and refuses the next one without allocating', () => {
    const accepted: WideAngleParams[] = [
      { k1: 0.2, blend: 0 },
      { k1: 0.2, blend: -0 },
      { k1: 0.2, blend: Number.MIN_VALUE },
      { k1: 0.2, blend: 1 - 2 ** -53 },
      { k1: 0.2, blend: 1 },
      { k1: -0.2, blend: 1 },
      { k1: Number.MAX_VALUE, blend: 0.5 },
      { k1: Number.MIN_VALUE, blend: 0 },
    ];
    for (const params of accepted)
      expect(() => renderWideAngleCorrected(flat(6, 4), params), JSON.stringify(params)).not.toThrow();
    const refused: WideAngleParams[] = [
      { k1: 0.2, blend: 1 + 2 ** -52 },
      { k1: 0.2, blend: -Number.MIN_VALUE },
      { k1: 0.2, blend: Number.NaN },
      { k1: 0.2, blend: Infinity },
      { k1: 0.2, blend: -Infinity },
      { k1: Number.NaN, blend: 0.5 },
      { k1: Infinity, blend: 0.5 },
      { k1: -Infinity, blend: 0 },
    ];
    const source = flat(6, 4);
    const Original = globalThis.Uint8ClampedArray;
    const sizes: number[] = [];
    class Spy extends Original {
      constructor(length: number) {
        super(length);
        sizes.push(length);
      }
    }
    globalThis.Uint8ClampedArray = Spy as unknown as typeof Uint8ClampedArray;
    try {
      for (const params of refused) {
        expect(() => renderWideAngleCorrected(source, params), JSON.stringify(params)).toThrow(RangeError);
      }
    } finally {
      globalThis.Uint8ClampedArray = Original;
    }
    expect(sizes).toEqual([]);
  });

  it.skipIf(process.env.WIDE_ANGLE_ORACLE_HEAVY !== '1')(
    'renders the 25,000,000 pixel limit and counts it',
    () => {
      const w = 5000;
      const h = 5000;
      const out = renderWideAngleCorrected(flat(w, h), { k1: -0.6, blend: 0.2 });
      let transparent = 0;
      for (let i = 3; i < out.data.length; i += 4) if (out.data[i] === 0) transparent++;
      expect(transparent).toBe(0);
      expect(out.invalidPixels).toBeGreaterThan(3_000_000);
      expect(out.invalidPixels).toBeLessThan(w * h);
    },
    60_000
  );
});
