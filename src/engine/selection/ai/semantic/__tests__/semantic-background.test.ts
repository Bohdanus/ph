/**
 * PEWORK-158 (ADR 0010): foreground validation, the plausibility gate, the background inversion and the explicit
 * lossy binary step.
 */
import { describe, expect, it } from 'vitest';
import {
  isCanonicalRasterSelectionMask,
  isRasterSelectionPixelSelectedAt,
} from '../../../../../util/selection-mask.ts';
import { invertCoverage, selectBackground, toBinarySelection } from '../background.ts';
import { assessPlausibility, validateForegroundCoverage } from '../foreground.ts';
import type { BackgroundCoverage } from '../types.ts';

const fg = (width: number, height: number, data: Uint8Array | Float32Array, x = 0, y = 0) => ({
  x,
  y,
  width,
  height,
  data,
});
const ok = <T>(r: { ok: true; value: T } | { ok: false; refusal: unknown }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.refusal)}`);
  return r.value;
};

describe('validateForegroundCoverage', () => {
  it('copies Uint8 coverage (later caller mutation cannot change it) and freezes the record', () => {
    const data = new Uint8Array([0, 1, 254, 255]);
    const v = ok(validateForegroundCoverage(fg(2, 2, data)));
    data[0] = 99;
    expect([...v.data]).toEqual([0, 1, 254, 255]);
    expect(Object.isFrozen(v)).toBe(true);
    expect(v.role).toBe('foreground');
  });

  it('converts Float32 0..1 by Math.round(v * 255), keeping fractions', () => {
    const v = ok(validateForegroundCoverage(fg(4, 1, new Float32Array([0, 0.5, 0.25, 1]))));
    expect([...v.data]).toEqual([0, 128, 64, 255]);
  });

  it('refuses nonfinite floats as no-result with the hint, and out-of-range floats', () => {
    expect(validateForegroundCoverage(fg(2, 1, new Float32Array([0, Number.NaN])))).toEqual({
      ok: false,
      refusal: { code: 'no-result', detail: 'nonfinite', hint: 'manual-refinement' },
    });
    expect(validateForegroundCoverage(fg(2, 1, new Float32Array([0, 1.0001])))).toMatchObject({
      refusal: { code: 'out-of-range' },
    });
    expect(validateForegroundCoverage(fg(2, 1, new Float32Array([-0.0001, 1])))).toMatchObject({
      refusal: { code: 'out-of-range' },
    });
  });

  it('refuses oversized dimensions before reading or allocating the data', () => {
    expect(validateForegroundCoverage(fg(4097, 4097, new Uint8Array(1)))).toMatchObject({
      refusal: { code: 'too-large' },
    });
    expect(validateForegroundCoverage(fg(4096, 4096, new Uint8Array(1)))).toMatchObject({
      refusal: { detail: 'data-length' },
    });
  });

  it('refuses other array types, proxies, wrong lengths, bad dimensions and hostile getters, never throwing', () => {
    const u8 = new Uint8Array(4);
    const lying = Object.defineProperty(new Uint8Array(2), 'length', { value: 4 });
    const cases: unknown[] = [
      fg(2, 2, new Uint16Array(4) as unknown as Uint8Array),
      fg(2, 2, new Uint8ClampedArray(4) as unknown as Uint8Array),
      fg(2, 2, new Proxy(u8, {})),
      fg(2, 2, lying),
      fg(2, 2, new Uint8Array(5)),
      fg(0, 2, u8),
      fg(2.5, 2, u8),
      { ...fg(2, 2, u8), x: Number.NaN },
      { ...fg(2, 2, u8), x: 2 ** 25 },
      null,
      7,
      Object.defineProperty({}, 'x', {
        get() {
          throw new Error('boom');
        },
      }),
    ];
    for (const value of cases) {
      const r = validateForegroundCoverage(value);
      expect(r.ok).toBe(false);
    }
  });

  it('reads each field exactly once', () => {
    const counts: Record<string, number> = {};
    const target = fg(2, 2, new Uint8Array(4));
    const spy = new Proxy(target, {
      get(t, key, receiver) {
        counts[String(key)] = (counts[String(key)] ?? 0) + 1;
        return Reflect.get(t, key, receiver);
      },
    });
    expect(validateForegroundCoverage(spy).ok).toBe(true);
    expect(counts).toEqual({ x: 1, y: 1, width: 1, height: 1, data: 1 });
  });
});

describe('plausibility gate: > 90 % or < 1 % of the frame is implausible (exact integer boundaries)', () => {
  // 10 x 10 frame: full coverage is 255 * 100 = 25,500. 90 % is a sum of 22,950, 1 % a sum of 255.
  const withSum = (sum: number) => {
    const data = new Uint8Array(100);
    let left = sum;
    for (let i = 0; i < 100 && left > 0; i += 1) {
      data[i] = Math.min(255, left);
      left -= data[i]!;
    }
    return ok(validateForegroundCoverage(fg(10, 10, data)));
  };

  it('accepts exactly 90 % and exactly 1 %', () => {
    expect(assessPlausibility(withSum(22_950)).ok).toBe(true);
    expect(assessPlausibility(withSum(255)).ok).toBe(true);
  });

  it('refuses one unit above 90 % and one unit below 1 %, with the hint', () => {
    expect(assessPlausibility(withSum(22_951))).toEqual({
      ok: false,
      refusal: { code: 'implausible', detail: 'above-max', hint: 'manual-refinement' },
    });
    expect(assessPlausibility(withSum(254))).toMatchObject({ ok: false, refusal: { detail: 'below-min' } });
    expect(assessPlausibility(withSum(0))).toMatchObject({ ok: false, refusal: { detail: 'below-min' } });
  });

  it('never throws on hostile options or coverage', () => {
    const hostile = Object.defineProperty({}, 'allowImplausible', {
      get() {
        throw new Error('boom');
      },
    });
    expect(assessPlausibility(withSum(255), hostile)).toMatchObject({ ok: false, refusal: { detail: 'options' } });
    expect(assessPlausibility(withSum(255), null as never)).toMatchObject({
      ok: false,
      refusal: { detail: 'options' },
    });
    expect(assessPlausibility(null as never)).toMatchObject({ ok: false, refusal: { detail: 'coverage' } });
    expect(assessPlausibility({ ...withSum(255), data: new Uint8Array(3) })).toMatchObject({ ok: false });
    expect(assessPlausibility(withSum(255), {}, 0)).toMatchObject({ ok: false, refusal: { detail: 'frame-area' } });
  });

  it('lets an explicit opt-in through', () => {
    expect(assessPlausibility(withSum(25_500), { allowImplausible: true }).ok).toBe(true);
    expect(assessPlausibility(withSum(0), { allowImplausible: true }).ok).toBe(true);
  });
});

describe('selectBackground: background = 255 - foreground inside the document', () => {
  const all256 = new Uint8Array(256).map((_, i) => i);

  it('is exact for all 256 values (oracle: i XOR 255) and keeps every fractional level', () => {
    const bg = ok(selectBackground(fg(16, 16, all256), { width: 16, height: 16 }));
    for (let i = 0; i < 256; i += 1) expect(bg.data[i]).toBe(i ^ 0xff);
    expect(new Set(bg.data).size).toBe(256);
    expect(bg.role).toBe('background');
    for (let v = 0; v < 256; v += 1) expect(invertCoverage(v)).toBe(v ^ 0xff);
  });

  it('round-trips: inverting the background again gives back the foreground exactly', () => {
    const bg = ok(selectBackground(fg(16, 16, all256), { width: 16, height: 16 }));
    const again = ok(selectBackground(fg(16, 16, bg.data), { width: 16, height: 16 }));
    expect([...again.data]).toEqual([...all256]);
  });

  it('does not mutate the foreground and never thresholds (127 -> 128, 128 -> 127)', () => {
    const data = new Uint8Array([127, 128, 1, 254]);
    const bg = ok(selectBackground(fg(2, 2, data), { width: 2, height: 2 }));
    expect([...bg.data]).toEqual([128, 127, 254, 1]);
    expect([...data]).toEqual([127, 128, 1, 254]);
  });

  it('treats document pixels the foreground does not cover as background 255 and clips foreground outside the canvas', () => {
    // 2 x 2 foreground at (-1, 1) on a 3 x 3 document: only its right column lands, on document (0, 1) and (0, 2).
    const bg = ok(selectBackground(fg(2, 2, new Uint8Array([10, 20, 30, 40]), -1, 1), { width: 3, height: 3 }));
    expect([...bg.data]).toEqual([255, 255, 255, 235, 255, 255, 215, 255, 255]);
    expect([bg.x, bg.y, bg.width, bg.height]).toEqual([0, 0, 3, 3]);
  });

  it('refuses a foreground entirely outside the document instead of selecting everything', () => {
    expect(selectBackground(fg(2, 2, new Uint8Array(4).fill(255), 3, 0), { width: 3, height: 3 })).toMatchObject({
      ok: false,
      refusal: { code: 'size-mismatch' },
    });
  });

  it('transparent-area rule: background = 255 - min(fg, alpha), hand table over the (fg, alpha) corners', () => {
    const levels = [0, 1, 128, 254, 255];
    // Rows: fg; columns: alpha. Written out by hand: alpha 0 is fully background, alpha 255 is the pure inversion,
    // and nothing jumps between alpha 0 and alpha 1.
    const expected = [
      [255, 255, 255, 255, 255],
      [255, 254, 254, 254, 254],
      [255, 254, 127, 127, 127],
      [255, 254, 127, 1, 1],
      [255, 254, 127, 1, 0],
    ];
    const data = new Uint8Array(25);
    const alpha = new Uint8Array(25);
    levels.forEach((f, r) => levels.forEach((a, c) => ((data[r * 5 + c] = f), (alpha[r * 5 + c] = a))));
    const bg = ok(selectBackground(fg(5, 5, data), { width: 5, height: 5 }, { documentAlpha: alpha }));
    expect([...bg.data]).toEqual(expected.flat());
    const pure = ok(selectBackground(fg(5, 5, data), { width: 5, height: 5 }));
    expect([...pure.data]).toEqual([...data].map((v) => 255 - v));
  });

  it('alpha applies only where the foreground covers; uncovered document pixels stay 255', () => {
    const bg = ok(
      selectBackground(
        fg(1, 1, new Uint8Array([200]), 1, 0),
        { width: 2, height: 1 },
        {
          documentAlpha: new Uint8Array([255, 100]),
        }
      )
    );
    expect([...bg.data]).toEqual([255, 155]);
  });

  it('refuses a malformed document alpha, document rect or options', () => {
    const f = fg(2, 2, new Uint8Array(4));
    expect(selectBackground(f, { width: 2, height: 2 }, { documentAlpha: new Uint8Array(3) })).toMatchObject({
      refusal: { detail: 'document-alpha' },
    });
    expect(selectBackground(f, { width: 0, height: 2 })).toMatchObject({ refusal: { code: 'malformed' } });
    expect(selectBackground(f, { width: 5000, height: 5000 })).toMatchObject({ refusal: { code: 'too-large' } });
    expect(selectBackground(f, { width: 2, height: 2 }, null as never)).toMatchObject({
      refusal: { detail: 'options' },
    });
  });
});

describe('toBinarySelection: the explicit lossy step to the existing binary mask', () => {
  const bgOf = (width: number, height: number, values: number[]): BackgroundCoverage =>
    Object.freeze({ role: 'background' as const, x: 0, y: 0, width, height, data: new Uint8Array(values) });

  it('selects coverage >= 128 by default, crops to the selected bounds and positions the mask', () => {
    // 4 x 3: selected pixels are (1, 1) = 128 and (2, 2) = 255; 127 at (0, 0) is not selected.
    const values = [127, 0, 0, 0, 0, 128, 0, 0, 0, 0, 255, 0];
    const mask = ok(toBinarySelection(bgOf(4, 3, values)));
    expect([mask.x, mask.y, mask.width, mask.height]).toEqual([1, 1, 2, 2]);
    const raster = { width: mask.width, height: mask.height, data: mask.data };
    expect(isCanonicalRasterSelectionMask(raster)).toBe(true);
    expect(isRasterSelectionPixelSelectedAt(raster, 0, 0)).toBe(true);
    expect(isRasterSelectionPixelSelectedAt(raster, 1, 0)).toBe(false);
    expect(isRasterSelectionPixelSelectedAt(raster, 0, 1)).toBe(false);
    expect(isRasterSelectionPixelSelectedAt(raster, 1, 1)).toBe(true);
  });

  it('honours an explicit threshold and refuses invalid thresholds', () => {
    const b = bgOf(2, 1, [1, 200]);
    expect(ok(toBinarySelection(b, 1))).toMatchObject({ x: 0, width: 2 });
    expect(ok(toBinarySelection(b, 201 - 1))).toMatchObject({ x: 1, width: 1 });
    for (const t of [0, 256, 1.5, Number.NaN])
      expect(toBinarySelection(b, t)).toMatchObject({ refusal: { detail: 'threshold' } });
  });

  it('never throws on a hostile or malformed coverage', () => {
    const throwing = Object.defineProperty({}, 'x', {
      get() {
        throw new Error('boom');
      },
    });
    for (const bad of [
      null,
      7,
      throwing,
      { ...bgOf(2, 1, [200, 200]), data: [200, 200] },
      { ...bgOf(2, 1, [1, 2]), x: 0.5 },
    ]) {
      expect(toBinarySelection(bad as never).ok).toBe(false);
    }
    expect(toBinarySelection({ ...bgOf(1, 1, [200]), width: 5000, height: 5000 })).toMatchObject({
      refusal: { code: 'too-large' },
    });
  });

  it('refuses an empty selection instead of emitting nothing', () => {
    expect(toBinarySelection(bgOf(2, 2, [0, 127, 50, 1]))).toEqual({
      ok: false,
      refusal: { code: 'empty-selection', detail: 'below-threshold' },
    });
  });
});
