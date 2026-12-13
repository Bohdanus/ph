import { describe, expect, it } from 'vitest';
import { smudgePickupRgba8InPlace } from '../../tools/smudgePickup.ts';
import { smudgeDabs, type SmudgeBlendMode, type SmudgeEngineParams } from '../smudge-engine.ts';
import { encodeLinearPremulToSrgb8Pixel } from '../smudge-linear-color.ts';
import { emitStrokeDabs } from '../smudge-spline.ts';

// Deterministic PRNG so a failing case can be replayed from its seed.
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const MODES: SmudgeBlendMode[] = ['normal', 'darken', 'lighten', 'luminosity', 'color'];

const makeCase = (seed: number) => {
  const rand = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const width = 30 + Math.floor(rand() * 90);
  const height = 24 + Math.floor(rand() * 70);
  const hdr = rand() < 0.2;
  const data = new Float32Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const alpha = pick([0, 0, 1e-5, 4e-5, 2e-4, 1e-3, 0.004, 0.3, 0.7, 1, 1, 1]);
    const scale = hdr ? 3 : 1;
    data[pixel * 4] = rand() * alpha * scale;
    data[pixel * 4 + 1] = rand() * alpha * scale;
    data[pixel * 4 + 2] = rand() * alpha * scale;
    data[pixel * 4 + 3] = alpha;
  }
  const diameter = 3 + Math.floor(rand() * 34);
  const pointCount = 1 + Math.floor(rand() * 5);
  const points = Array.from({ length: pointCount }, () => ({
    x: -20 + rand() * (width + 40),
    y: -20 + rand() * (height + 40),
  }));
  const params: SmudgeEngineParams = {
    diameter,
    hardness: rand() * 100,
    strength: pick([0.3, 0.7, 0.95, 1, rand()]),
    flow: pick([1, 1, 0.5, rand()]),
    colorRate: pick([0, 0, 0.2]),
    fingerPainting: rand() < 0.4,
    foreground: [rand(), rand(), rand(), pick([1, 1, 0.5])].map((v, index, all) =>
      index < 3 ? v * all[3] : v
    ) as unknown as [number, number, number, number],
    infiniteCarry: rand() < 0.3,
    mode: pick(MODES),
    preserveAlpha: rand() < 0.35,
    sceneReferred: hdr,
    pickupSource: pick(['snapshot', 'snapshot', 'live']),
    selection: rand() < 0.3 ? Float32Array.from({ length: width * height }, () => pick([0, 0.5, 1, 1])) : undefined,
  };

  return { width, height, data, points, params, seed };
};

describe('smudge engine properties (seeded fuzz)', () => {
  it('holds its invariants over 60 random strokes', () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 60; seed += 1) {
      const c = makeCase(seed);
      const before = c.data.slice();
      const touched = new Uint8Array(c.width * c.height);
      const raster = { width: c.width, height: c.height, data: c.data };
      const dabs = emitStrokeDabs(c.points, { diameter: c.params.diameter, spacing: 0.04 });
      let result;
      try {
        result = smudgeDabs(raster, dabs, { ...c.params, touched });
      } catch (error) {
        failures.push(`seed ${seed}: threw ${(error as Error).message}`);
        continue;
      }

      const hdr = c.params.sceneReferred === true;
      let nonFinite = 0;
      let invariant = 0;
      let untouchedChanged = 0;
      let alphaChanged = 0;
      let selectionBreach = 0;
      for (let pixel = 0; pixel < c.width * c.height; pixel += 1) {
        const o = pixel * 4;
        const a = raster.data[o + 3];
        for (let ch = 0; ch < 4; ch += 1) if (!Number.isFinite(raster.data[o + ch])) nonFinite += 1;
        if (
          !hdr &&
          (a < -1e-6 ||
            a > 1 + 1e-6 ||
            raster.data[o] > a + 1e-6 ||
            raster.data[o + 1] > a + 1e-6 ||
            raster.data[o + 2] > a + 1e-6)
        )
          invariant += 1;
        if (hdr && (a < -1e-6 || a > 1 + 1e-6)) invariant += 1;
        for (let ch = 0; ch < 3; ch += 1) if (raster.data[o + ch] < -1e-6) invariant += 1;
        if (touched[pixel] === 0) {
          for (let ch = 0; ch < 4; ch += 1) if (raster.data[o + ch] !== before[o + ch]) untouchedChanged += 1;
        }
        if (c.params.preserveAlpha && Math.abs(a - before[o + 3]) > 1e-6) alphaChanged += 1;
        if (
          c.params.selection &&
          c.params.selection[pixel] === 0 &&
          [0, 1, 2, 3].some((ch) => raster.data[o + ch] !== before[o + ch])
        )
          selectionBreach += 1;
      }
      if (nonFinite) failures.push(`seed ${seed}: ${nonFinite} non-finite (mode ${c.params.mode})`);
      if (invariant)
        failures.push(
          `seed ${seed}: ${invariant} invariant violations (mode ${c.params.mode}, hdr ${hdr}, pa ${c.params.preserveAlpha})`
        );
      if (untouchedChanged) failures.push(`seed ${seed}: ${untouchedChanged} untouched values changed`);
      if (alphaChanged)
        failures.push(`seed ${seed}: preserveAlpha changed ${alphaChanged} alphas (mode ${c.params.mode})`);
      if (selectionBreach) failures.push(`seed ${seed}: ${selectionBreach} pixels changed where selection=0`);
      void result;
    }
    expect(failures).toEqual([]);
  }, 30_000);

  it('encodes every smudged pixel to clean 8-bit bytes: no colour under an alpha byte of 0', () => {
    // Guards the faint-alpha encode fix: a premultiplied alpha that rounds to byte 0 must be written
    // as 0,0,0,0, never as colour bytes under alpha 0. The fuzz canvases carry alphas from 1e-5 to
    // 0.004, so strokes leave many pixels in that faint band.
    let faintEncoded = 0;
    const dirty: string[] = [];
    for (let seed = 1; seed <= 40; seed += 1) {
      const c = makeCase(seed);
      if (c.params.sceneReferred) continue;
      const touched = new Uint8Array(c.width * c.height);
      smudgeDabs(
        { width: c.width, height: c.height, data: c.data },
        emitStrokeDabs(c.points, { diameter: c.params.diameter, spacing: 0.04 }),
        { ...c.params, touched }
      );
      const bytes = new Uint8ClampedArray(4);
      for (let pixel = 0; pixel < c.width * c.height; pixel += 1) {
        if (touched[pixel] === 0) continue;
        encodeLinearPremulToSrgb8Pixel(c.data, pixel * 4, bytes, 0);
        if (bytes[3] !== 0) continue;
        if (c.data[pixel * 4 + 3] > 0) faintEncoded += 1;
        if (bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 0)
          dirty.push(`seed ${seed} pixel ${pixel}: ${Array.from(bytes).join(',')} from alpha ${c.data[pixel * 4 + 3]}`);
      }
    }
    // The property is only meaningful if the strokes really produced faint, non-zero alphas.
    expect(faintEncoded).toBeGreaterThan(100);
    expect(dirty.slice(0, 5)).toEqual([]);
  }, 30_000);

  it('is deterministic over random strokes', () => {
    for (let seed = 200; seed < 220; seed += 1) {
      const a = makeCase(seed);
      const b = makeCase(seed);
      const dabs = emitStrokeDabs(a.points, { diameter: a.params.diameter });
      smudgeDabs({ width: a.width, height: a.height, data: a.data }, dabs, a.params);
      smudgeDabs({ width: b.width, height: b.height, data: b.data }, dabs, b.params);
      expect(Array.from(a.data)).toEqual(Array.from(b.data));
    }
  }, 30_000);
  it('carries no state between strokes, so a cancelled stroke leaves nothing to roll back', () => {
    // Engine level: stroke B gives bit-identical results whether or not another stroke ran just before it.
    for (let seed = 300; seed < 310; seed += 1) {
      const a = makeCase(seed);
      const b1 = makeCase(seed + 1000);
      const b2 = makeCase(seed + 1000);
      const dabsA = emitStrokeDabs(a.points, { diameter: a.params.diameter });
      const dabsB = emitStrokeDabs(b1.points, { diameter: b1.params.diameter });
      smudgeDabs({ width: a.width, height: a.height, data: a.data }, dabsA, a.params);
      smudgeDabs({ width: b1.width, height: b1.height, data: b1.data }, dabsB, b1.params);
      smudgeDabs({ width: b2.width, height: b2.height, data: b2.data }, dabsB, b2.params);
      expect(Array.from(b1.data)).toEqual(Array.from(b2.data));
    }

    // Processor level, on real 8-bit bytes: the same stroke after an unrelated one is byte-identical.
    const base = (): Uint8ClampedArray => {
      const bytes = new Uint8ClampedArray(120 * 60 * 4);
      for (let pixel = 0; pixel < 120 * 60; pixel += 1)
        bytes.set(pixel % 120 < 55 ? [240, 30, 20, 255] : [20, 40, 230, 255], pixel * 4);

      return bytes;
    };
    const stroke = {
      toolName: 'smudge' as const,
      size: 20,
      hardness: 60,
      strength: 90,
      points: [
        { x: 15, y: 30 },
        { x: 105, y: 34 },
      ],
    };
    const other = {
      toolName: 'smudge' as const,
      size: 31,
      hardness: 20,
      strength: 70,
      mode: 'color' as const,
      points: [
        { x: 90, y: 10 },
        { x: 10, y: 50 },
      ],
    };
    const alone = base();
    smudgePickupRgba8InPlace(alone, 120, 60, stroke);
    const afterOther = base();
    smudgePickupRgba8InPlace(base(), 120, 60, other);
    smudgePickupRgba8InPlace(afterOther, 120, 60, stroke);
    expect(Array.from(afterOther)).toEqual(Array.from(alone));
  }, 30_000);
});
