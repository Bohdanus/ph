/**
 * Frozen fixtures and the seam/border measurement harness for `wiener-tiled-inverse.test.ts` (PEWORK-1043).
 * No seed, size, position or threshold here may change after the first measurement. The harness compares the
 * tiled inverse with the independent global oracle (`wienerDeconvolve`, run with padding = max(default, 2R))
 * per channel and per region (corner, border, seam, interior). It has no `console` output: a scratch script
 * imports `measureMatrix` to print the table.
 */

import { convolve2d } from '../convolve2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { discPsf, gaussianPsf, normalizePsf, type Psf } from '../psf.ts';
import { defaultWienerPadding, wienerDeconvolve } from '../wiener-deconvolution.ts';
import { executeTiledWienerInverse, planTiledWienerInverse } from '../wiener-tiled-inverse.ts';

/** mulberry32, the generator of `wiener-deconvolution.test.ts`. */
export const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Odd asymmetric 5x5 PSF, origin (2, 2), mass skewed towards +x / +y (sum 22 before normalising). */
export const asymPsf = (): Psf =>
  normalizePsf(5, 5, [0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 6, 3, 1, 0, 0, 3, 2, 1, 0, 0, 1, 1, 1]);

export type CaseId = 'c1' | 'c2' | 'c3' | 'c4' | 'c5';
export type ImageId = 'I1' | 'I2' | 'I3' | 'I4' | 'I5';

export interface TiledCase {
  readonly id: CaseId;
  readonly label: string;
  readonly psf: () => Psf;
  readonly noiseToSignal: number;
  readonly supportRadius: number;
}

export const CASES: readonly TiledCase[] = [
  { id: 'c1', label: 'asym 5x5', psf: asymPsf, noiseToSignal: 0.01, supportRadius: 16 },
  { id: 'c2', label: 'gauss 1.5', psf: () => gaussianPsf(1.5), noiseToSignal: 0.01, supportRadius: 24 },
  { id: 'c3', label: 'gauss 0.8', psf: () => gaussianPsf(0.8), noiseToSignal: 0.001, supportRadius: 16 },
  { id: 'c4', label: 'disc 1.5', psf: () => discPsf(1.5), noiseToSignal: 0.1, supportRadius: 16 },
  { id: 'c5', label: 'asym 5x5', psf: asymPsf, noiseToSignal: 0.001, supportRadius: 24 },
];

export const caseById = (id: CaseId): TiledCase => CASES.find((c) => c.id === id) as TiledCase;

export const IMAGE_IDS: readonly ImageId[] = ['I1', 'I2', 'I3', 'I4', 'I5'];
export const MEASURE_CORE = 48;
const IMPULSE_XS = [0, 31, 32, 33, 47, 48, 49, 63, 64, 65, 96];
const IMPULSE_YS = [0, 31, 32, 33, 47, 48, 49, 60];

const textureValue = (x: number, y: number, u: number): number =>
  0.5 + 0.2 * Math.sin(0.7 * x) * Math.cos(0.5 * y) + 0.15 * Math.sin(1.1 * (x + y)) + 0.3 * (u - 0.5);

/** I3's formula at any size: `colourChannels` texture channels (seeds 0x1043 + c), optional uniform alpha last. */
export const texture = (width: number, height: number, colourChannels: number, withAlpha: boolean): FloatImage => {
  const channels = colourChannels + (withAlpha ? 1 : 0);
  const data = new Float32Array(width * height * channels);
  for (let c = 0; c < colourChannels; c++) {
    const u = rng(0x1043 + c);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) data[(y * width + x) * channels + c] = textureValue(x, y, u());
    }
  }
  if (withAlpha) {
    const a = rng(0x1043 + 3);
    for (let i = 0; i < width * height; i++) data[i * channels + colourChannels] = a();
  }
  return { width, height, channels, data };
};

export interface ImageFixture {
  readonly id: ImageId;
  readonly image: FloatImage;
  readonly alphaChannel: number | null;
}

export const buildImage = (id: ImageId, psf: Psf): ImageFixture => {
  switch (id) {
    case 'I1': {
      const data = new Float32Array(97 * 61);
      for (const y of IMPULSE_YS) for (const x of IMPULSE_XS) data[y * 97 + x] = 1;
      return { id, image: { width: 97, height: 61, channels: 1, data }, alphaChannel: null };
    }
    case 'I2':
      return {
        id,
        image: { width: 131, height: 77, channels: 3, data: new Float32Array(131 * 77 * 3).fill(Math.fround(0.6)) },
        alphaChannel: null,
      };
    case 'I3':
      return { id, image: texture(131, 77, 3, true), alphaChannel: 3 };
    case 'I4':
      return { id, image: convolve2d(texture(97, 61, 3, false), psf, { boundary: 'reflect' }), alphaChannel: null };
    case 'I5':
      return { id, image: texture(131, 77, 1, false), alphaChannel: null };
  }
};

/** Oracle padding used for every comparison: max(default, 2R) (the default-padding oracle is worse at borders). */
export const harnessPadding = (psf: Psf, supportRadius: number): number =>
  Math.max(defaultWienerPadding(psf), 2 * supportRadius);

export type Region = 'corner' | 'border' | 'seam' | 'interior';
export const REGIONS: readonly Region[] = ['corner', 'border', 'seam', 'interior'];

/** Region of pixel (x, y) for image w x h, tile core C and support radius R (corner > border > seam > interior). */
export const classifyRegion = (x: number, y: number, w: number, h: number, C: number, R: number): Region => {
  const bx = x < R || x >= w - R;
  const by = y < R || y >= h - R;
  if (bx && by) return 'corner';
  if (bx || by) return 'border';
  const tilesX = Math.ceil(w / C);
  const tilesY = Math.ceil(h / C);
  let sx = false;
  for (let i = 1; i < tilesX; i++) if (i * C - R <= x && x < i * C + R) sx = true;
  let sy = false;
  for (let i = 1; i < tilesY; i++) if (i * C - R <= y && y < i * C + R) sy = true;
  return sx || sy ? 'seam' : 'interior';
};

export const regionCounts = (w: number, h: number, C: number, R: number): Record<Region, number> => {
  const counts: Record<Region, number> = { corner: 0, border: 0, seam: 0, interior: 0 };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) counts[classifyRegion(x, y, w, h, C, R)]++;
  return counts;
};

export interface MeasureRow {
  readonly caseId: CaseId;
  readonly imageId: ImageId;
  readonly strength: number;
  readonly channel: number;
  readonly region: Region;
  readonly n: number;
  readonly max: number;
  readonly rms: number;
  /** max(range, 1). */
  readonly scale: number;
  /** max - min of the source channel. */
  readonly range: number;
  /** max |oracle output| of the channel. */
  readonly peak: number;
  readonly tailBound: number;
}

/** Per-channel, per-region error rows of `tiled` against `oracle` for source `src`. */
export const regionRows = (
  meta: { caseId: CaseId; imageId: ImageId; strength: number; tailBound: number },
  src: FloatImage,
  tiled: FloatImage,
  oracle: FloatImage,
  alphaChannel: number | null,
  core: number,
  supportRadius: number
): MeasureRow[] => {
  const { width: w, height: h, channels } = src;
  const rows: MeasureRow[] = [];
  for (let c = 0; c < channels; c++) {
    if (c === alphaChannel) continue;
    let lo = Infinity;
    let hi = -Infinity;
    let peak = 0;
    for (let i = c; i < src.data.length; i += channels) {
      lo = Math.min(lo, src.data[i]);
      hi = Math.max(hi, src.data[i]);
      peak = Math.max(peak, Math.abs(oracle.data[i]));
    }
    const range = hi - lo;
    const acc: Record<Region, { n: number; max: number; sq: number }> = {
      corner: { n: 0, max: 0, sq: 0 },
      border: { n: 0, max: 0, sq: 0 },
      seam: { n: 0, max: 0, sq: 0 },
      interior: { n: 0, max: 0, sq: 0 },
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * channels + c;
        const e = Math.abs(tiled.data[i] - oracle.data[i]);
        const a = acc[classifyRegion(x, y, w, h, core, supportRadius)];
        a.n++;
        a.max = Math.max(a.max, e);
        a.sq += e * e;
      }
    }
    for (const region of REGIONS) {
      const a = acc[region];
      if (a.n === 0) continue;
      rows.push({
        ...meta,
        channel: c,
        region,
        n: a.n,
        max: a.max,
        rms: Math.sqrt(a.sq / a.n),
        scale: Math.max(range, 1),
        range,
        peak,
      });
    }
  }
  return rows;
};

export interface MeasureRun {
  readonly rows: MeasureRow[];
  readonly source: FloatImage;
  readonly tiled: FloatImage;
  readonly oracle: FloatImage;
  readonly alphaChannel: number | null;
}

/** One (case, image, strength) run: tiled at `core` versus the oracle with the harness padding. */
export const measure = (caseId: CaseId, imageId: ImageId, strength = 1, core = MEASURE_CORE): MeasureRun => {
  const tc = caseById(caseId);
  const psf = tc.psf();
  const fx = buildImage(imageId, psf);
  const padding = harnessPadding(psf, tc.supportRadius);
  const plan = planTiledWienerInverse(fx.image, psf, {
    noiseToSignal: tc.noiseToSignal,
    supportRadius: tc.supportRadius,
    tileCore: core,
    padding,
    alphaChannel: fx.alphaChannel,
    strength,
  });
  const tiled = executeTiledWienerInverse(fx.image, psf, plan).image;
  const oracle = wienerDeconvolve(fx.image, psf, {
    noiseToSignal: tc.noiseToSignal,
    boundary: 'reflect',
    padding,
    alphaChannel: fx.alphaChannel,
    strength,
  }).image;
  const rows = regionRows(
    { caseId, imageId, strength, tailBound: plan.tailBound },
    fx.image,
    tiled,
    oracle,
    fx.alphaChannel,
    core,
    tc.supportRadius
  );
  return { rows, source: fx.image, tiled, oracle, alphaChannel: fx.alphaChannel };
};

/** The full acceptance matrix: every case x every image at full strength, plus I3 x c1 at strength 0.5. */
export const measureMatrix = (): MeasureRow[] => {
  const rows: MeasureRow[] = [];
  for (const tc of CASES) for (const id of IMAGE_IDS) rows.push(...measure(tc.id, id).rows);
  rows.push(...measure('c1', 'I3', 0.5).rows);
  return rows;
};

/** Gate verdict for one row (section 2.2 of the design): max and RMS gates, plus the bound in seam/interior. */
export const rowGate = (
  row: MeasureRow,
  gateMax: number,
  gateRms: number
): { maxOk: boolean; rmsOk: boolean; boundOk: boolean } => ({
  maxOk: row.max <= gateMax * row.scale,
  rmsOk: row.rms <= gateRms * row.scale,
  boundOk:
    (row.region !== 'seam' && row.region !== 'interior') ||
    row.max <= row.tailBound * row.range + 2 ** -20 * (row.scale + row.peak),
});
