/**
 * PEWORK-158 (ADR 0010): predictor output validation, min-max normalisation, EXIF orientation and the inverse mapping
 * from the 320 x 320 map back to document space.
 */
import { describe, expect, it } from 'vitest';
import {
  orientRaster,
  storedToUpright,
  uprightSize,
  uprightToStored,
  validateAnalysisRegion,
  validateRgbaRaster,
  type AnalysisRegion,
  type ExifOrientation,
} from '../geometry.ts';
import { foregroundFromPrediction, mapToDocument, normalisePredictorOutput } from '../postprocess.ts';
import { PREDICTOR_SIZE } from '../types.ts';
import { referenceBilinear } from './reference.ts';

const S = PREDICTOR_SIZE;
const ORIENTATIONS: readonly ExifOrientation[] = [1, 2, 3, 4, 5, 6, 7, 8];

const probs = (fill: (x: number, y: number) => number) => {
  const data = new Float32Array(S * S);
  for (let y = 0; y < S; y += 1) for (let x = 0; x < S; x += 1) data[y * S + x] = fill(x, y);
  return { kind: 'probabilities' as const, width: S, height: S, data };
};

describe('predictor output contract', () => {
  it('refuses raw logits instead of squashing them', () => {
    const out = { ...probs(() => 0.5), kind: 'logits' };
    expect(normalisePredictorOutput(out)).toEqual({
      ok: false,
      refusal: { code: 'unsupported-output', detail: 'logits' },
    });
  });

  it('refuses a NaN or an infinity anywhere as no-result with the manual-refinement hint', () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      const out = probs((x, y) => (x === 319 && y === 200 ? bad : x / 319));
      expect(normalisePredictorOutput(out)).toEqual({
        ok: false,
        refusal: { code: 'no-result', detail: 'nonfinite', hint: 'manual-refinement' },
      });
    }
  });

  it('refuses a constant map (range below one 8-bit step) as no-result, never an all-selected result', () => {
    expect(normalisePredictorOutput(probs(() => 0.5))).toMatchObject({
      ok: false,
      refusal: { code: 'no-result', detail: 'constant' },
    });
    expect(normalisePredictorOutput(probs((x) => (x === 0 ? 0.503 : 0.5)))).toMatchObject({
      ok: false,
      refusal: { detail: 'constant' },
    });
    expect(normalisePredictorOutput(probs((x) => (x === 0 ? 0.505 : 0.5))).ok).toBe(true);
  });

  it('refuses values outside [0, 1] as not probabilities', () => {
    expect(normalisePredictorOutput(probs((x) => (x === 3 ? 1.5 : 0.2)))).toMatchObject({
      ok: false,
      refusal: { code: 'unsupported-output', detail: 'not-probabilities' },
    });
    expect(normalisePredictorOutput(probs((x) => (x === 3 ? -0.01 : 0.2))).ok).toBe(false);
    expect(normalisePredictorOutput(probs((x) => (x === 3 ? 1 + 2 ** -9 : 0.2))).ok).toBe(false);
    expect(normalisePredictorOutput(probs((x) => (x === 3 ? -(2 ** -9) : 0.2))).ok).toBe(false);
  });

  it('accepts one fp16 step of slack (2^-10) around [0, 1] and clamps it before normalising', () => {
    const r = normalisePredictorOutput(probs((x) => (x === 0 ? 1 + 2 ** -10 : x === 1 ? -(2 ** -10) : 0.5)));
    if (!r.ok) throw new Error(JSON.stringify(r.refusal));
    expect(r.value[0]).toBe(1);
    expect(r.value[1]).toBe(0);
    expect(r.value[2]).toBe(0.5);
  });

  it('refuses wrong sizes, wrong array types and non-objects as malformed', () => {
    const good = probs((x) => x / 319);
    expect(normalisePredictorOutput({ ...good, width: 319 })).toMatchObject({ refusal: { code: 'malformed' } });
    expect(normalisePredictorOutput({ ...good, data: new Float64Array(S * S) })).toMatchObject({
      refusal: { code: 'malformed' },
    });
    expect(normalisePredictorOutput({ ...good, data: new Float32Array(S * S - 1) })).toMatchObject({
      refusal: { code: 'malformed' },
    });
    expect(normalisePredictorOutput(null)).toMatchObject({ refusal: { code: 'malformed' } });
    expect(normalisePredictorOutput(new Proxy(good, {}))).toMatchObject({ ok: true });
    expect(normalisePredictorOutput({ ...good, data: new Proxy(good.data, {}) })).toMatchObject({
      refusal: { code: 'malformed' },
    });
  });

  it('reads every field exactly once and survives a throwing getter', () => {
    const counts: Record<string, number> = {};
    const good = probs((x) => x / 319);
    const spy = new Proxy(good, {
      get(target, key, receiver) {
        counts[String(key)] = (counts[String(key)] ?? 0) + 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(normalisePredictorOutput(spy).ok).toBe(true);
    expect(counts).toEqual({ kind: 1, width: 1, height: 1, data: 1 });
    const hostile = Object.defineProperty({ ...good }, 'data', {
      get() {
        throw new Error('boom');
      },
    });
    expect(normalisePredictorOutput(hostile)).toMatchObject({ ok: false, refusal: { code: 'malformed' } });
  });

  it('min-max normalises: min -> 0, max -> 1, midpoint -> 0.5 (no sigmoid applied)', () => {
    const r = normalisePredictorOutput(probs((x) => (x === 0 ? 0.2 : x === 1 ? 0.6 : 0.4)));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value[0]).toBe(0);
    expect(r.value[1]).toBe(1);
    expect(r.value[2]).toBeCloseTo(0.5, 6);
    // A sigmoid would have mapped 0.4 elsewhere; logit-like values are refused above.
  });
});

describe('EXIF orientation 1..8', () => {
  // Hand table: where the stored crop's top-left and top-right pixels appear in the upright raster of size Wu x Hu.
  const corners: Record<ExifOrientation, [string, string]> = {
    1: ['TL', 'TR'],
    2: ['TR', 'TL'],
    3: ['BR', 'BL'],
    4: ['BL', 'BR'],
    5: ['TL', 'BL'],
    6: ['TR', 'BR'],
    7: ['BR', 'TR'],
    8: ['BL', 'TL'],
  };
  const place = (name: string, wu: number, hu: number) =>
    ({ TL: [0, 0], TR: [wu - 1, 0], BL: [0, hu - 1], BR: [wu - 1, hu - 1] })[name];

  it.each(ORIENTATIONS)('orientation %i puts the stored corners where the EXIF table says', (o) => {
    const [w, h] = [5, 3];
    const [wu, hu] = uprightSize(w, h, o);
    expect([wu, hu]).toEqual(o >= 5 ? [3, 5] : [5, 3]);
    expect(storedToUpright(0, 0, w, h, o)).toEqual(place(corners[o][0], wu, hu));
    expect(storedToUpright(w - 1, 0, w, h, o)).toEqual(place(corners[o][1], wu, hu));
  });

  it.each(ORIENTATIONS)('orientation %i is a bijection and uprightToStored is its exact inverse', (o) => {
    const [w, h] = [5, 3];
    const [wu, hu] = uprightSize(w, h, o);
    const seen = new Set<string>();
    for (let sy = 0; sy < h; sy += 1) {
      for (let sx = 0; sx < w; sx += 1) {
        const [ux, uy] = storedToUpright(sx, sy, w, h, o);
        expect(ux >= 0 && ux < wu && uy >= 0 && uy < hu).toBe(true);
        seen.add(`${ux},${uy}`);
        expect(uprightToStored(ux, uy, w, h, o)).toEqual([sx, sy]);
      }
    }
    expect(seen.size).toBe(w * h);
  });

  it.each(ORIENTATIONS)(
    'orientRaster(%i) crops and reorients: upright pixel at storedToUpright(p) is stored p',
    (o) => {
      const [dw, dh] = [7, 6];
      const data = new Uint8Array(dw * dh * 4).map((_, i) => (i * 13 + 5) % 256);
      const doc = validateRgbaRaster({ width: dw, height: dh, data });
      if (!doc.ok) throw new Error('raster');
      const region: AnalysisRegion = { x: 2, y: 1, width: 4, height: 3, orientation: o };
      const up = orientRaster(doc.value, region);
      expect([up.width, up.height]).toEqual(uprightSize(4, 3, o));
      for (let sy = 0; sy < 3; sy += 1) {
        for (let sx = 0; sx < 4; sx += 1) {
          const [ux, uy] = storedToUpright(sx, sy, 4, 3, o);
          const from = ((1 + sy) * dw + 2 + sx) * 4;
          const to = (uy * up.width + ux) * 4;
          expect([...up.data.subarray(to, to + 4)]).toEqual([...data.subarray(from, from + 4)]);
        }
      }
    }
  );

  it('validates the analysis region: inside the document, integer, orientation 1..8', () => {
    const doc = { width: 10, height: 8 };
    expect(validateAnalysisRegion(undefined, doc)).toEqual({
      ok: true,
      value: { x: 0, y: 0, width: 10, height: 8, orientation: 1 },
    });
    expect(validateAnalysisRegion({ x: 1, y: 1, width: 9, height: 7, orientation: 6 }, doc).ok).toBe(true);
    expect(validateAnalysisRegion({ x: 2, y: 1, width: 9, height: 7, orientation: 1 }, doc)).toMatchObject({
      refusal: { code: 'size-mismatch' },
    });
    expect(validateAnalysisRegion({ x: 0, y: 0, width: 4, height: 4, orientation: 9 }, doc)).toMatchObject({
      refusal: { detail: 'orientation' },
    });
    expect(validateAnalysisRegion({ x: 0.5, y: 0, width: 4, height: 4, orientation: 1 }, doc)).toMatchObject({
      refusal: { code: 'malformed' },
    });
    expect(validateAnalysisRegion({ x: -1, y: 0, width: 4, height: 4, orientation: 1 }, doc)).toMatchObject({
      refusal: { code: 'size-mismatch' },
    });
  });
});

describe('inverse mapping 320 x 320 -> document space (bilinear, half-pixel centres)', () => {
  it('is the identity for an upright 320 x 320 crop (sample points land on map centres)', () => {
    const map = new Float64Array(S * S).map((_, i) => ((i * 7) % 256) / 255);
    const fg = mapToDocument(map, { x: 0, y: 0, width: S, height: S, orientation: 1 });
    for (let i = 0; i < S * S; i += 1) expect(fg.data[i]).toBe((i * 7) % 256);
  });

  // Map m(mx, my) = mx / 320 depends only on the column. Bilinear reproduces a linear function exactly away from the
  // clamp, so an upright column ux of width Wu samples s = (ux + 0.5) * 320 / Wu - 0.5 and reads s / 320 =
  // (ux + 0.5) / Wu - 1/640. Hand values below are 255 times that, rounded (none is near a .5 tie).
  const columnRamp = new Float64Array(S * S).map((_, i) => (i % S) / S);

  // The same with the map depending only on the row: m = my / 320. Upright row uy of height Uh reads (uy + 0.5) / Uh
  // - 1/640. For orientations 5..8 the upright height Uh is the STORED width.
  const rowRamp = new Float64Array(S * S).map((_, i) => Math.floor(i / S) / S);

  it('row ramp, non-square crop, orientation 1: Uh = 3, rows 42, 127, 212', () => {
    const fg = mapToDocument(rowRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 1 });
    expect([...fg.data]).toEqual([42, 42, 42, 42, 127, 127, 127, 127, 212, 212, 212, 212]);
  });

  it('row ramp, same crop, orientation 6: upright y = stored x and Uh = stored width 4, columns 31, 95, 159, 223', () => {
    const fg = mapToDocument(rowRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 6 });
    for (let sy = 0; sy < 3; sy += 1) expect([...fg.data.subarray(sy * 4, sy * 4 + 4)]).toEqual([31, 95, 159, 223]);
  });

  it('agrees with the independent tent-filter bilinear reference (within the 0.5 rounding step) on a small map', () => {
    const size = 5;
    const map = new Float64Array(size * size).map((_, i) => ((i * 7) % 11) / 10);
    const [w, h] = [7, 4];
    const fg = mapToDocument(map, { x: 0, y: 0, width: w, height: h, orientation: 1 }, size);
    const ref = referenceBilinear(map, size, w, h);
    for (let i = 0; i < w * h; i += 1) expect(Math.abs(fg.data[i]! - ref[i]! * 255)).toBeLessThanOrEqual(0.5 + 1e-9);
  });

  it('non-square crop, orientation 1: coverage depends on stored x only, hand values 31, 95, 159, 223', () => {
    const fg = mapToDocument(columnRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 1 });
    expect([fg.x, fg.y, fg.width, fg.height]).toEqual([2, 1, 4, 3]);
    for (let sy = 0; sy < 3; sy += 1) expect([...fg.data.subarray(sy * 4, sy * 4 + 4)]).toEqual([31, 95, 159, 223]);
  });

  it('same crop, orientation 6 (rotate 90 CW): upright x = h - 1 - stored y, hand values 212, 127, 42 by stored row', () => {
    const fg = mapToDocument(columnRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 6 });
    expect([...fg.data]).toEqual([212, 212, 212, 212, 127, 127, 127, 127, 42, 42, 42, 42]);
  });

  it('same crop, orientation 8 (rotate 90 CCW): upright x = stored y, rows 42, 127, 212', () => {
    const fg = mapToDocument(columnRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 8 });
    expect([...fg.data]).toEqual([42, 42, 42, 42, 127, 127, 127, 127, 212, 212, 212, 212]);
  });

  it('same crop, orientation 2 (mirror): columns reversed 223, 159, 95, 31', () => {
    const fg = mapToDocument(columnRamp, { x: 2, y: 1, width: 4, height: 3, orientation: 2 });
    expect([...fg.data.subarray(0, 4)]).toEqual([223, 159, 95, 31]);
  });

  it.each(ORIENTATIONS)(
    'round trip, orientation %i: a map that is the upright image itself maps back to the stored pixels',
    (o) => {
      // A 320 x 320 stored crop: the upright map is the stored values moved by the orientation; mapping back must
      // return every stored value exactly (sample points land on centres when the upright size is 320).
      const stored = new Uint8Array(S * S).map((_, i) => (i * 31 + 7) % 256);
      const map = new Float64Array(S * S);
      for (let sy = 0; sy < S; sy += 1) {
        for (let sx = 0; sx < S; sx += 1) {
          const [ux, uy] = storedToUpright(sx, sy, S, S, o);
          map[uy * S + ux] = stored[sy * S + sx]! / 255;
        }
      }
      const fg = mapToDocument(map, { x: 0, y: 0, width: S, height: S, orientation: o });
      expect(Buffer.from(fg.data).equals(Buffer.from(stored))).toBe(true);
    }
  );

  it('scales a 2 x 1 crop by 160: centres sample map columns 79.5 and 239.5', () => {
    const fg = mapToDocument(columnRamp, { x: 0, y: 0, width: 2, height: 1, orientation: 1 });
    // s = (0.5) * 160 - 0.5 = 79.5 -> 79.5 / 320 * 255 = 63.35 -> 63; s = 239.5 -> 190.86 -> 191
    expect([...fg.data]).toEqual([63, 191]);
  });

  it('end to end: positioned at the crop, quantised with Math.round, plausibility enforced', () => {
    const disk = probs((x, y) => ((x - 160) ** 2 + (y - 160) ** 2 <= 80 ** 2 ? 0.9 : 0.1));
    const region: AnalysisRegion = { x: 3, y: 4, width: 64, height: 48, orientation: 1 };
    const r = foregroundFromPrediction(disk, region);
    if (!r.ok) throw new Error(JSON.stringify(r.refusal));
    expect([r.value.x, r.value.y, r.value.width, r.value.height]).toEqual([3, 4, 64, 48]);
    expect(r.value.data[24 * 64 + 32]).toBe(255);
    expect(r.value.data[0]).toBe(0);
    const tiny = probs((x, y) => (x === 0 && y === 0 ? 1 : 0));
    expect(foregroundFromPrediction(tiny, region)).toMatchObject({
      ok: false,
      refusal: { code: 'implausible', detail: 'below-min' },
    });
    expect(foregroundFromPrediction(tiny, region, { allowImplausible: true }).ok).toBe(true);
    const almostAll = probs((x, y) => (x === 0 && y === 0 ? 0 : 1));
    expect(foregroundFromPrediction(almostAll, region)).toMatchObject({
      ok: false,
      refusal: { detail: 'above-max', hint: 'manual-refinement' },
    });
  });
});
