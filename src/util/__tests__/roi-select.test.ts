import { describe, expect, it } from 'vitest';
import {
  GRID,
  MODEL_INPUT,
  ROI_CACHE_ENTRIES,
  ROI_MARGIN_FRACTION,
  ROI_MIN_GAIN,
  ROI_MIN_SIDE,
  ROI_TRIGGER_FRACTION,
  RoiEmbeddingCache,
  SEAM_BAND_FRACTION,
  blendLogit,
  findReusable,
  fromModel,
  isSmallObject,
  planRoi,
  promptsToRoi,
  roiBand,
  seamBand,
  seamWeight,
  toModel,
  warpLogits,
  type Rect,
  type RoiKey,
  type RoiPlan,
  type Size,
} from '../roi-select.ts';

const DOC: Size = { width: 9504, height: 6336 };
const plan = (object: Rect, doc: Size = DOC, options = {}): Extract<RoiPlan, { ok: true }> => {
  const p = planRoi(object, doc, options);
  if (!p.ok) throw new Error(`refused: ${p.reason}`);
  return p;
};
/** Small deterministic generator. */
const rng = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('constants', () => {
  it('are the ticket numbers', () => {
    expect(MODEL_INPUT).toBe(1024);
    expect(GRID).toBe(256);
    expect(ROI_TRIGGER_FRACTION).toBe(0.42);
    expect(ROI_MARGIN_FRACTION).toBe(0.25);
    expect(ROI_MIN_SIDE).toBe(512);
    expect(ROI_MIN_GAIN).toBe(1.5);
    expect(ROI_CACHE_ENTRIES).toBe(2);
    expect(SEAM_BAND_FRACTION).toBe(1 / 8);
  });
});

describe('coordinates', () => {
  it('maps the test vector of the ticket: crop origin (1000, 500), 800 square, point (1400, 800) to (512, 384)', () => {
    const roi: Rect = { x: 1000, y: 500, w: 800, h: 800 };
    expect(toModel({ x: 1400, y: 800 }, roi)).toEqual({ x: 512, y: 384 });
    expect(fromModel({ x: 512, y: 384 }, roi)).toEqual({ x: 1400, y: 800 });
    expect(toModel({ x: 1000, y: 500 }, roi)).toEqual({ x: 0, y: 0 });
    expect(toModel({ x: 1800, y: 1300 }, roi)).toEqual({ x: 1024, y: 1024 });
  });
  it('maps a whole document anisotropically', () => {
    const whole: Rect = { x: 0, y: 0, w: 4000, h: 3000 };
    expect(toModel({ x: 2000, y: 1500 }, whole)).toEqual({ x: 512, y: 512 });
    expect(toModel({ x: 1000, y: 750 }, whole)).toEqual({ x: 256, y: 256 });
  });
  it('round-trips document to crop to document and back, for crops at any offset', () => {
    const next = rng(7);
    for (let i = 0; i < 500; i++) {
      const roi: Rect = {
        x: Math.floor(next() * 5000),
        y: Math.floor(next() * 4000),
        w: 512 + Math.floor(next() * 800),
        h: 0,
      };
      const r = { ...roi, h: roi.w };
      const p = { x: r.x + next() * r.w, y: r.y + next() * r.h };
      const back = fromModel(toModel(p, r), r);
      expect(back.x).toBeCloseTo(p.x, 9);
      expect(back.y).toBeCloseTo(p.y, 9);
      const m = { x: next() * 1024, y: next() * 1024 };
      const there = toModel(fromModel(m, r), r);
      expect(there.x).toBeCloseTo(m.x, 9);
      expect(there.y).toBeCloseTo(m.y, 9);
    }
  });
  it('moves prompts from the model space of the document to that of the crop, keeping labels', () => {
    const doc: Size = { width: 4000, height: 3000 };
    const roi: Rect = { x: 1000, y: 500, w: 800, h: 800 };
    // The document point (1400, 800) in the model space of the document.
    const inDoc = { x: (1400 / 4000) * 1024, y: (800 / 3000) * 1024, label: 1 };
    const { kept, dropped } = promptsToRoi([inDoc], doc, roi);
    expect(dropped).toBe(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.x).toBeCloseTo(512, 9);
    expect(kept[0]!.y).toBeCloseTo(384, 9);
    expect(kept[0]!.label).toBe(1);
  });
  it('drops a prompt outside the crop and counts it, and keeps one on its border', () => {
    const doc: Size = { width: 1024, height: 1024 };
    const roi: Rect = { x: 256, y: 256, w: 512, h: 512 };
    const prompts = [
      { x: 500, y: 500, label: 1 },
      { x: 100, y: 500, label: 0 },
      { x: 256, y: 256, label: 0 },
      { x: 768, y: 768, label: 0 },
      { x: 769, y: 500, label: 0 },
      { x: 500, y: 255, label: 0 },
      { x: 500, y: 769, label: 0 },
    ];
    const { kept, dropped } = promptsToRoi(prompts, doc, roi);
    expect(dropped).toBe(4);
    expect(kept.map((p) => p.label)).toEqual([1, 0, 0]);
    expect(kept[1]).toEqual({ x: 0, y: 0, label: 0 });
    expect(kept[2]).toEqual({ x: 1024, y: 1024, label: 0 });
  });
});

describe('isSmallObject', () => {
  it('is true under 42 percent of the long side of the document and false from it, by the object long side', () => {
    // 0.42 * 9504 = 3991.68
    expect(isSmallObject({ x: 0, y: 0, w: 3991, h: 10 }, DOC)).toBe(true);
    expect(isSmallObject({ x: 0, y: 0, w: 3992, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 3991 }, DOC)).toBe(true);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 3992 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 420, h: 420 }, { width: 1000, height: 1000 })).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 419.99, h: 1 }, { width: 1000, height: 1000 })).toBe(true);
    // The long side of the document is the reference, whichever way the document is turned.
    expect(isSmallObject({ x: 0, y: 0, w: 3000, h: 10 }, { width: 6336, height: 9504 })).toBe(true);
    expect(isSmallObject({ x: 0, y: 0, w: 3000, h: 10 }, DOC, 0.3)).toBe(false);
  });
  it('measures the part of the object that is on the document, as the plan does, and is false for one that is not on it', () => {
    const doc: Size = { width: 1000, height: 1000 };
    // 500 wide, 100 of it off the left edge: 400 on the document, under 420.
    expect(isSmallObject({ x: -100, y: 0, w: 500, h: 100 }, doc)).toBe(true);
    expect(planRoi({ x: -100, y: 0, w: 500, h: 100 }, doc, { minGain: 1 })).toMatchObject({ ok: true });
    expect(isSmallObject({ x: -100, y: 0, w: 521, h: 100 }, doc)).toBe(false);
    expect(isSmallObject({ x: 0, y: 900, w: 100, h: 500 }, doc)).toBe(true);
    expect(isSmallObject({ x: 1000, y: 0, w: 100, h: 100 }, doc)).toBe(false);
    expect(isSmallObject({ x: -100, y: 0, w: 100, h: 100 }, doc)).toBe(false);
    expect(isSmallObject({ x: 0, y: 1000, w: 100, h: 100 }, doc)).toBe(false);
  });
  it('is false for anything that is not a box in a document', () => {
    expect(isSmallObject({ x: 0, y: 0, w: 0, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: -1 }, DOC)).toBe(false);
    expect(isSmallObject({ x: Number.NaN, y: 0, w: 10, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 10 }, { width: 0, height: 10 })).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: Infinity, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: Number.NaN, w: 10, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: Infinity, w: 10, h: 10 }, DOC)).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 10 }, { width: 0, height: 10000 })).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 10 }, { width: 10000, height: 0 })).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 10 }, { width: Infinity, height: 100 })).toBe(false);
    expect(isSmallObject({ x: 0, y: 0, w: 10, h: 10 }, { width: 100, height: Number.NaN })).toBe(false);
  });
});

describe('planRoi', () => {
  it('centres a square with the margin on the object and says how much finer it resolves', () => {
    const p = plan({ x: 4000, y: 3000, w: 400, h: 300 });
    // 400 * 1.5 = 600, centre (4200, 3150).
    expect(p.roi).toEqual({ x: 3900, y: 2850, w: 600, h: 600 });
    expect(p.fit).toBe('none');
    expect(p.texel.whole).toEqual({ x: 9504 / 256, y: 6336 / 256 });
    expect(p.texel.roi).toBe(600 / 256);
    expect(p.gain).toBeCloseTo(6336 / 600, 12);
  });
  it('takes the long side of the object, wide or tall', () => {
    expect(plan({ x: 4000, y: 3000, w: 300, h: 400 }).roi.w).toBe(600);
    expect(plan({ x: 4000, y: 3000, w: 400, h: 300 }).roi.w).toBe(600);
  });
  it('never makes a crop smaller than 512 px', () => {
    expect(plan({ x: 4000, y: 3000, w: 100, h: 100 }).roi.w).toBe(512);
    expect(plan({ x: 4000, y: 3000, w: 341, h: 10 }).roi.w).toBe(512);
    expect(plan({ x: 4000, y: 3000, w: 342, h: 10 }).roi.w).toBe(513);
    expect(plan({ x: 4000, y: 3000, w: 100, h: 100 }, DOC, { minSide: 700 }).roi.w).toBe(700);
  });
  it('rounds the side up, to a whole pixel', () => {
    expect(plan({ x: 4000, y: 3000, w: 400.2, h: 10 }).roi.w).toBe(601);
    expect(plan({ x: 4000, y: 3000, w: 400, h: 10 }, DOC, { marginFraction: 0.3 }).roi.w).toBe(640);
  });
  it('shifts the crop inside the document at every side and says so', () => {
    const left = plan({ x: 10, y: 3000, w: 100, h: 100 });
    expect(left.roi).toEqual({ x: 0, y: 2794, w: 512, h: 512 });
    expect(left.fit).toBe('shifted');
    const right = plan({ x: 9450, y: 3000, w: 50, h: 100 });
    expect(right.roi.x).toBe(9504 - 512);
    expect(right.fit).toBe('shifted');
    const top = plan({ x: 4000, y: 5, w: 100, h: 100 });
    expect(top.roi.y).toBe(0);
    expect(top.fit).toBe('shifted');
    const bottom = plan({ x: 4000, y: 6300, w: 100, h: 30 });
    expect(bottom.roi.y).toBe(6336 - 512);
    expect(bottom.fit).toBe('shifted');
    // A crop that only just fits is not shifted.
    expect(plan({ x: 206, y: 3000, w: 100, h: 100 }).roi.x).toBe(0);
    expect(plan({ x: 206, y: 3000, w: 100, h: 100 }).fit).toBe('none');
    expect(plan({ x: 205, y: 3000, w: 100, h: 100 }).fit).toBe('shifted');
  });
  it('shrinks to the short side of a short document and says so', () => {
    const doc: Size = { width: 900, height: 400 };
    const p = plan({ x: 400, y: 150, w: 100, h: 100 }, doc, { minGain: 1 });
    expect(p.roi).toEqual({ x: 250, y: 0, w: 400, h: 400 });
    expect(p.fit).toBe('shrunk');
    expect(p.gain).toBe(1);
    // The default refuses it: a crop as large as the document resolves nothing finer.
    expect(planRoi({ x: 400, y: 150, w: 100, h: 100 }, doc)).toEqual({ ok: false, reason: 'no-gain' });
  });
  it('refuses with a reason: not small, too large for the document, no gain, bad input', () => {
    expect(planRoi({ x: 0, y: 0, w: 3992, h: 100 }, DOC)).toEqual({ ok: false, reason: 'not-small' });
    // Just under the trigger the crop is 63 percent of the long side: no gain on the short axis of a 3:2 document.
    expect(planRoi({ x: 0, y: 0, w: 3991, h: 100 }, DOC)).toEqual({ ok: false, reason: 'no-gain' });
    expect(planRoi({ x: 0, y: 0, w: 3991, h: 100 }, DOC, { minGain: 1 })).toMatchObject({ ok: true });
    expect(planRoi({ x: 0, y: 0, w: 100, h: 1000 }, { width: 100, height: 5000 })).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(planRoi({ x: 300, y: 300, w: 100, h: 100 }, { width: 700, height: 700 })).toEqual({
      ok: false,
      reason: 'no-gain',
    });
    expect(planRoi({ x: 300, y: 300, w: 100, h: 100 }, { width: 700, height: 700 }, { minGain: 1 })).toMatchObject({
      ok: true,
    });
    expect(planRoi({ x: 300, y: 300, w: 100, h: 100 }, { width: 768, height: 768 })).toMatchObject({ ok: true });
    expect(planRoi({ x: 300, y: 300, w: 100, h: 100 }, { width: 767, height: 767 })).toEqual({
      ok: false,
      reason: 'no-gain',
    });
    expect(planRoi({ x: 0, y: 0, w: 0, h: 5 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: 0, w: 5, h: Number.NaN }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: Infinity, y: 0, w: 5, h: 5 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: Number.NaN, w: 5, h: 5 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 20000, y: 0, w: 50, h: 50 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: -100, y: 0, w: 50, h: 50 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: 0, w: 5, h: 5 }, { width: 0, height: 100 })).toEqual({
      ok: false,
      reason: 'invalid-document',
    });
    expect(planRoi({ x: 0, y: 0, w: 5, h: 5 }, { width: 100, height: Number.NaN })).toEqual({
      ok: false,
      reason: 'invalid-document',
    });
  });
  it('refuses a box that is not finite, with the right reason', () => {
    expect(planRoi({ x: 0, y: 0, w: Infinity, h: 10 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: 0, w: 10, h: Infinity }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: -Infinity, w: 10, h: 10 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 0, y: 0, w: 10, h: 10 }, { width: Infinity, height: 100 })).toEqual({
      ok: false,
      reason: 'invalid-document',
    });
  });
  it('refuses an object that only touches the document from outside, on every side', () => {
    expect(planRoi({ x: -100, y: 3000, w: 100, h: 100 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 3000, y: -100, w: 100, h: 100 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 9504, y: 3000, w: 100, h: 100 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: 3000, y: 6336, w: 100, h: 100 }, DOC)).toEqual({ ok: false, reason: 'invalid-object' });
    expect(planRoi({ x: -99, y: 3000, w: 100, h: 100 }, DOC)).toMatchObject({ ok: true });
  });
  it('clips at the top and bottom as at the sides: only what is on the document is measured', () => {
    // 1500 tall, 500 of it inside: the long side is 500 (wanted 750), not 1500 (wanted 2250).
    expect(plan({ x: 3000, y: -1000, w: 100, h: 1500 }).roi.w).toBe(750);
    expect(plan({ x: 3000, y: 5836, w: 100, h: 1500 }).roi.w).toBe(750);
    expect(plan({ x: -1000, y: 3000, w: 1500, h: 100 }).roi.w).toBe(750);
    expect(plan({ x: 9004, y: 3000, w: 1500, h: 100 }).roi.w).toBe(750);
  });
  it('is not small at exactly 42 percent, as the trigger says, and the crop is exactly the object when the document is that narrow', () => {
    expect(planRoi({ x: 0, y: 0, w: 420, h: 100 }, { width: 1000, height: 1000 })).toEqual({
      ok: false,
      reason: 'not-small',
    });
    expect(planRoi({ x: 0, y: 0, w: 419, h: 100 }, { width: 1000, height: 1000 })).toMatchObject({ ok: true });
    const narrow = plan({ x: 0, y: 2000, w: 100, h: 100 }, { width: 100, height: 5000 }, { minGain: 1 });
    expect(narrow.roi).toEqual({ x: 0, y: 2000, w: 100, h: 100 });
    expect(narrow.fit).toBe('shrunk');
  });
  it('rounds the corner to the nearest pixel, halves up, on both axes', () => {
    // Object width 101 puts the centre at x + 50.5: 4050.5 - 256 = 3794.5 rounds to 3795.
    expect(plan({ x: 4000, y: 3000, w: 101, h: 100 }).roi.x).toBe(3795);
    expect(plan({ x: 4000, y: 3000, w: 100, h: 101 }).roi.y).toBe(2795);
    expect(plan({ x: 4000, y: 3000, w: 100, h: 100 }).roi.x).toBe(3794);
  });
  it('clips an object that sticks out of the document before it measures it', () => {
    // 200 wide, only 50 of it inside: the long side is 100 (the height), not 200.
    const p = plan({ x: -150, y: 3000, w: 200, h: 100 });
    expect(p.roi.w).toBe(512);
    expect(p.roi.x).toBe(0);
  });
  it('reproduces the numbers of the research addendum: 800 px crop on 9504 x 6336 is 11.9x on the long axis, 7.9x on the short one', () => {
    const p = plan({ x: 4000, y: 3000, w: 533, h: 200 });
    expect(p.roi.w).toBe(800);
    expect(p.texel.roi).toBe(3.125);
    expect(p.texel.whole.x / p.texel.roi).toBeCloseTo(11.88, 2);
    expect(p.texel.whole.y / p.texel.roi).toBeCloseTo(7.92, 2);
    expect(p.gain).toBeCloseTo(7.92, 2);
    // And 512 px, the only size at which the spec's 18x holds, on the long axis.
    const q = plan({ x: 4000, y: 3000, w: 100, h: 100 });
    expect(q.texel.whole.x / q.texel.roi).toBeCloseTo(18.56, 2);
    expect(q.texel.whole.y / q.texel.roi).toBeCloseTo(12.375, 3);
  });
  it('holds its invariants on random documents and objects: a whole-pixel square inside the document that holds the object', () => {
    const next = rng(11);
    let planned = 0;
    for (let i = 0; i < 3000; i++) {
      const doc: Size = { width: 300 + Math.floor(next() * 12000), height: 300 + Math.floor(next() * 9000) };
      const object: Rect = {
        x: next() * doc.width,
        y: next() * doc.height,
        w: 5 + next() * 4000,
        h: 5 + next() * 4000,
      };
      const p = planRoi(object, doc);
      if (!p.ok) continue;
      planned++;
      const { roi } = p;
      expect(Number.isInteger(roi.x) && Number.isInteger(roi.y) && Number.isInteger(roi.w)).toBe(true);
      expect(roi.h).toBe(roi.w);
      expect(roi.x).toBeGreaterThanOrEqual(0);
      expect(roi.y).toBeGreaterThanOrEqual(0);
      expect(roi.x + roi.w).toBeLessThanOrEqual(doc.width);
      expect(roi.y + roi.h).toBeLessThanOrEqual(doc.height);
      expect(roi.w).toBeGreaterThanOrEqual(Math.min(ROI_MIN_SIDE, Math.min(doc.width, doc.height)));
      expect(p.gain).toBeGreaterThanOrEqual(ROI_MIN_GAIN);
      // The crop holds the part of the object that is on the document.
      const x1 = Math.min(doc.width, object.x + object.w);
      const y1 = Math.min(doc.height, object.y + object.h);
      expect(roi.x).toBeLessThanOrEqual(object.x + 1e-9);
      expect(roi.y).toBeLessThanOrEqual(object.y + 1e-9);
      expect(roi.x + roi.w).toBeGreaterThanOrEqual(x1 - 1e-9);
      expect(roi.y + roi.h).toBeGreaterThanOrEqual(y1 - 1e-9);
    }
    expect(planned).toBeGreaterThan(300);
  });
});

describe('planRoi tuning options (PEWORK-364)', () => {
  const DOC_4000: Size = { width: 4000, height: 3000 };
  const probe = { x: 1900, y: 1400, w: 60, h: 60 };
  const refusal = { ok: false, reason: 'invalid-options' };
  const allPlans = (options: object) => planRoi(probe, DOC_4000, options);

  /** The tuning rules as they were before this change: the plan, verbatim, as the reference for valid options. */
  const legacy = (object: Rect, doc: Size, options: Record<string, number> = {}): RoiPlan => {
    const {
      triggerFraction = ROI_TRIGGER_FRACTION,
      marginFraction = ROI_MARGIN_FRACTION,
      minSide = ROI_MIN_SIDE,
      minGain = ROI_MIN_GAIN,
    } = options;
    const clipped = (() => {
      const x0 = Math.max(0, object.x);
      const y0 = Math.max(0, object.y);
      const x1 = Math.min(doc.width, object.x + object.w);
      const y1 = Math.min(doc.height, object.y + object.h);
      return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
    })();
    if (clipped === null) return { ok: false, reason: 'invalid-object' };
    const long = Math.max(clipped.w, clipped.h);
    if (!(long < triggerFraction * Math.max(doc.width, doc.height))) return { ok: false, reason: 'not-small' };
    const wanted = Math.max(minSide, Math.ceil(long * (1 + 2 * marginFraction)));
    const side = Math.min(wanted, Math.floor(Math.min(doc.width, doc.height)));
    if (side < long) return { ok: false, reason: 'too-large' };
    const cx = clipped.x + clipped.w / 2;
    const cy = clipped.y + clipped.h / 2;
    const x = Math.min(Math.max(0, Math.round(cx - side / 2)), Math.floor(doc.width) - side);
    const y = Math.min(Math.max(0, Math.round(cy - side / 2)), Math.floor(doc.height) - side);
    const moved = x !== Math.round(cx - side / 2) || y !== Math.round(cy - side / 2);
    const fit = side < wanted ? 'shrunk' : moved ? 'shifted' : 'none';
    const whole = { x: doc.width / GRID, y: doc.height / GRID };
    const texel = side / GRID;
    const gain = Math.min(whole.x / texel, whole.y / texel);
    if (gain < minGain) return { ok: false, reason: 'no-gain' };
    return { ok: true, roi: { x, y, w: side, h: side }, fit, texel: { whole, roi: texel }, gain };
  };

  it("defect: the card's probes: marginFraction NaN returned a crop of NaN, minSide 512.5 a fractional crop, minGain NaN a plan the default refuses", () => {
    expect(planRoi({ x: 1970, y: 1470, w: 60, h: 60 }, { width: 4000, height: 3000 })).toMatchObject({
      ok: true,
      roi: { w: 512 },
    });
    expect(planRoi(probe, DOC_4000, { marginFraction: Number.NaN })).toEqual(refusal);
    expect(planRoi(probe, DOC_4000, { minSide: 512.5 })).toEqual(refusal);
    expect(planRoi({ x: 300, y: 300, w: 100, h: 100 }, { width: 700, height: 700 }, { minGain: Number.NaN })).toEqual(
      refusal
    );
  });

  it.each([Number.NaN, Infinity, -Infinity, 0, -0.1, -1])(
    'defect: triggerFraction %s is refused (finite and above zero only)',
    (triggerFraction) => {
      expect(allPlans({ triggerFraction })).toEqual(refusal);
    }
  );

  it.each([Number.NaN, Infinity, -Infinity, -0.01, -0.6, -1])(
    'defect: marginFraction %s is refused (finite and not below zero only)',
    (marginFraction) => {
      expect(allPlans({ marginFraction })).toEqual(refusal);
    }
  );

  it.each([Number.NaN, Infinity, -Infinity, 0, -512, 512.5, 0.5, 1e-9, 511.999999])(
    'defect: minSide %s is refused (a whole number of pixels, at least 1)',
    (minSide) => {
      expect(allPlans({ minSide })).toEqual(refusal);
    }
  );

  it.each([Number.NaN, Infinity, -Infinity, 0, -1, -1.5])(
    'defect: minGain %s is refused (finite and above zero only)',
    (minGain) => {
      expect(allPlans({ minGain })).toEqual(refusal);
    }
  );

  it('defect: a value that is not a number is refused, null included (only undefined means "use the default")', () => {
    for (const key of ['triggerFraction', 'marginFraction', 'minSide', 'minGain']) {
      for (const value of [null, '0.25', true, {}, [], 10n]) {
        expect(planRoi(probe, DOC_4000, { [key]: value } as never), `${key} ${String(value)}`).toEqual(refusal);
      }
    }
  });

  it('defect: the refusal comes before any derived value, in every refusal that depends on the tuning', () => {
    // These all passed through to not-small / too-large / no-gain / a plan with a bad option before.
    expect(planRoi({ x: 0, y: 0, w: 3992, h: 100 }, DOC, { minGain: Number.NaN })).toEqual(refusal);
    expect(planRoi({ x: 0, y: 0, w: 3991, h: 100 }, DOC, { marginFraction: Number.NaN })).toEqual(refusal);
    expect(planRoi({ x: 0, y: 0, w: 100, h: 1000 }, { width: 100, height: 5000 }, { minSide: 512.5 })).toEqual(refusal);
  });

  it('control: a bad object (even one wholly off the document) or document is still reported as such, before the options are looked at', () => {
    expect(planRoi({ x: 0, y: 0, w: 0, h: 5 }, DOC, { minGain: Number.NaN })).toEqual({
      ok: false,
      reason: 'invalid-object',
    });
    expect(planRoi({ x: 20000, y: 0, w: 50, h: 50 }, DOC, { minSide: 0.5 })).toEqual({
      ok: false,
      reason: 'invalid-object',
    });
    expect(planRoi({ x: 0, y: 0, w: 5, h: 5 }, { width: 0, height: 100 }, { marginFraction: -3 })).toEqual({
      ok: false,
      reason: 'invalid-document',
    });
  });

  it('control: a zero margin is legal, a margin above one is legal, and the endpoints of the other values are legal', () => {
    expect(planRoi(probe, DOC_4000, { marginFraction: 0 })).toMatchObject({ ok: true, roi: { w: 512 } });
    expect(planRoi({ x: 1000, y: 1000, w: 600, h: 400 }, DOC_4000, { marginFraction: 0 })).toMatchObject({
      ok: true,
      roi: { w: 600 },
    });
    expect(planRoi(probe, DOC_4000, { marginFraction: 3 })).toMatchObject({
      ok: true,
      roi: { w: 512 },
    });
    expect(planRoi(probe, DOC_4000, { minSide: 1 })).toMatchObject({ ok: true });
    // A huge minimum shrinks the crop to the short side, where it resolves no finer than the whole pass.
    expect(planRoi(probe, DOC_4000, { minSide: 1e6 })).toEqual({ ok: false, reason: 'no-gain' });
    expect(planRoi(probe, DOC_4000, { minSide: 1e6, minGain: 1 })).toMatchObject({
      ok: true,
      fit: 'shrunk',
      roi: { w: 3000 },
    });
    expect(planRoi(probe, DOC_4000, { triggerFraction: 1e-6 })).toEqual({ ok: false, reason: 'not-small' });
    expect(planRoi(probe, DOC_4000, { triggerFraction: 50 })).toMatchObject({ ok: true });
    expect(planRoi(probe, DOC_4000, { minGain: Number.MIN_VALUE })).toMatchObject({ ok: true });
    expect(planRoi(probe, DOC_4000, { minGain: 1e6 })).toEqual({ ok: false, reason: 'no-gain' });
  });

  it('control: omitted and undefined options mean the defaults, bit for bit', () => {
    const base = planRoi(probe, DOC_4000);
    expect(planRoi(probe, DOC_4000, {})).toEqual(base);
    expect(
      planRoi(probe, DOC_4000, {
        triggerFraction: undefined,
        marginFraction: undefined,
        minSide: undefined,
        minGain: undefined,
      })
    ).toEqual(base);
    expect(
      planRoi(probe, DOC_4000, {
        triggerFraction: ROI_TRIGGER_FRACTION,
        marginFraction: ROI_MARGIN_FRACTION,
        minSide: ROI_MIN_SIDE,
        minGain: ROI_MIN_GAIN,
      })
    ).toEqual(base);
  });

  it('control: every valid tuning gives exactly the old plan, over 4000 random objects, documents and options (clipping and edge shifting included)', () => {
    const next = rng(20261214);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
    let compared = 0;
    for (let i = 0; i < 4000; i++) {
      const doc: Size = { width: 200 + Math.floor(next() * 12000), height: 200 + Math.floor(next() * 9000) };
      const object: Rect = {
        x: Math.floor(next() * doc.width * 1.2) - doc.width * 0.1,
        y: Math.floor(next() * doc.height * 1.2) - doc.height * 0.1,
        w: 1 + next() * doc.width * pick([0.02, 0.1, 0.45, 0.9]),
        h: 1 + next() * doc.height * pick([0.02, 0.1, 0.45, 0.9]),
      };
      const options: Record<string, number> = {};
      if (next() < 0.5) options.triggerFraction = pick([0.05, 0.2, 0.42, 0.6, 1, 2.5]);
      if (next() < 0.5) options.marginFraction = pick([0, 0.1, 0.25, 0.5, 1.5]);
      if (next() < 0.5) options.minSide = pick([1, 64, 256, 512, 700, 1024, 5000]);
      if (next() < 0.5) options.minGain = pick([0.1, 1, 1.5, 3, 8]);
      const before = legacy(object, doc, options);
      const after = planRoi(object, doc, options);
      expect(after, JSON.stringify({ object, doc, options })).toEqual(before);
      compared++;
    }
    expect(compared).toBe(4000);
  });

  it('reads each option once: a getter cannot pass the check with one value and be used with another', () => {
    const reads = (sequence: number[]) => {
      let n = 0;
      return {
        get minSide() {
          return sequence[Math.min(n++, sequence.length - 1)];
        },
      } as never;
    };
    // First read bad, later reads good: the old double read validated the second and used the first (a 512.5 crop).
    expect(planRoi(probe, DOC_4000, reads([512.5, 512]))).toEqual(refusal);
    // First read good, later reads bad: the value used is the value checked, a whole-pixel crop.
    const good = planRoi(probe, DOC_4000, reads([512, 512.5]));
    expect(good).toMatchObject({ ok: true, roi: { w: 512, h: 512 } });
  });

  it('findReusable inherits the refusal: no crop is planned, so none is reused, whatever is cached', () => {
    const planned = plan(probe, DOC_4000);
    const cached = [{ revision: 1, model: 'm', roi: planned.roi }];
    expect(findReusable(cached, probe, DOC_4000, 1, 'm')).toBe(cached[0]);
    expect(findReusable(cached, probe, DOC_4000, 1, 'm', { marginFraction: Number.NaN })).toBeNull();
    expect(findReusable(cached, probe, DOC_4000, 1, 'm', { minSide: 512.5 })).toBeNull();
  });
});

describe('roiBand', () => {
  it('cuts at 512, 768 and 1024', () => {
    expect(roiBand(512)).toBe('up-to-512');
    expect(roiBand(513)).toBe('up-to-768');
    expect(roiBand(768)).toBe('up-to-768');
    expect(roiBand(769)).toBe('up-to-1024');
    expect(roiBand(1024)).toBe('up-to-1024');
    expect(roiBand(1025)).toBe('over-1024');
    expect(roiBand(100)).toBe('up-to-512');
  });
});

describe('warpLogits', () => {
  it('is the identity when the crop is the whole document', () => {
    const next = rng(3);
    const whole = Float32Array.from({ length: GRID * GRID }, () => next() * 12 - 6);
    const out = warpLogits(whole, { width: 1024, height: 768 }, { x: 0, y: 0, w: 1024, h: 768 });
    for (let i = 0; i < out.length; i++) expect(out[i]).toBeCloseTo(whole[i]!, 4);
  });
  it('reproduces a linear field exactly where it does not touch the edge of the grid (anisotropic document, offset crop)', () => {
    const a = 0.03;
    const b = -0.02;
    const c = 1.5;
    const whole = Float32Array.from({ length: GRID * GRID }, (_, k) => a * (k % GRID) + b * Math.floor(k / GRID) + c);
    const doc: Size = { width: 2048, height: 1024 };
    const roi: Rect = { x: 512, y: 128, w: 512, h: 512 };
    const out = warpLogits(whole, doc, roi);
    for (const [i, j] of [
      [0, 0],
      [255, 255],
      [10, 200],
      [128, 128],
      [37, 9],
    ] as const) {
      const gx = ((roi.x + ((i + 0.5) / GRID) * roi.w) / doc.width) * GRID - 0.5;
      const gy = ((roi.y + ((j + 0.5) / GRID) * roi.h) / doc.height) * GRID - 0.5;
      expect(out[j * GRID + i]).toBeCloseTo(a * gx + b * gy + c, 4);
    }
    // The x axis alone: texel 0 of the crop sits at document x = 512 + 1 = 513, whole texel 513 / 2048 * 256 - 0.5 = 63.625.
    expect(out[0]).toBeCloseTo(a * 63.625 + b * (((128 + 1) / 1024) * 256 - 0.5) + c, 4);
  });
  it('clamps at the edge of the grid instead of reading outside it', () => {
    const whole = Float32Array.from({ length: GRID * GRID }, (_, k) => k % GRID);
    const out = warpLogits(whole, { width: 256, height: 256 }, { x: 0, y: 0, w: 128, h: 128 });
    // Crop texel 0 centre is document x = 0.25, grid coordinate -0.25: clamped to column 0.
    expect(out[0]).toBeCloseTo(0, 6);
    const edge = warpLogits(whole, { width: 256, height: 256 }, { x: 128, y: 128, w: 128, h: 128 });
    // Crop texel 255 centre is document x = 255.75, grid coordinate 255.25: clamped to column 255.
    expect(edge[GRID - 1]).toBeCloseTo(255, 4);
    expect(edge[GRID * GRID - 1]).toBeCloseTo(255, 4);
  });
  it('is constant on a constant grid, and refuses a grid of the wrong size', () => {
    const out = warpLogits(
      new Float32Array(GRID * GRID).fill(2.5),
      { width: 3000, height: 2000 },
      { x: 900, y: 400, w: 700, h: 700 }
    );
    expect(out.every((v) => Math.abs(v - 2.5) < 1e-6)).toBe(true);
    expect(() => warpLogits(new Float32Array(100), { width: 10, height: 10 }, { x: 0, y: 0, w: 10, h: 10 })).toThrow(
      RangeError
    );
    expect(() =>
      warpLogits(new Float32Array(GRID * GRID + 1), { width: 10, height: 10 }, { x: 0, y: 0, w: 10, h: 10 })
    ).toThrow(RangeError);
  });
});

describe('the seam', () => {
  const doc: Size = { width: 4000, height: 3000 };
  const roi: Rect = { x: 1000, y: 800, w: 800, h: 800 };
  it('is 1/8 of the crop side wide', () => {
    expect(seamBand(roi)).toBe(100);
    expect(seamBand(roi, 0.25)).toBe(200);
    expect(seamBand({ x: 0, y: 0, w: 800, h: 640 })).toBe(80);
  });
  it('weighs the crop 0 outside it and rising linearly inside, from the pixel centre', () => {
    expect(seamWeight(999, 1000, roi, doc)).toBe(0);
    expect(seamWeight(1800, 1000, roi, doc)).toBe(0);
    expect(seamWeight(1200, 799, roi, doc)).toBe(0);
    expect(seamWeight(1200, 1600, roi, doc)).toBe(0);
    expect(seamWeight(1000, 1200, roi, doc)).toBeCloseTo(0.5 / 100, 12);
    expect(seamWeight(1049, 1200, roi, doc)).toBeCloseTo(49.5 / 100, 12);
    expect(seamWeight(1099, 1200, roi, doc)).toBeCloseTo(0.995, 12);
    expect(seamWeight(1100, 1200, roi, doc)).toBe(1);
    expect(seamWeight(1400, 1200, roi, doc)).toBe(1);
    expect(seamWeight(1799, 1200, roi, doc)).toBeCloseTo(0.5 / 100, 12);
    expect(seamWeight(1400, 800, roi, doc)).toBeCloseTo(0.5 / 100, 12);
    expect(seamWeight(1400, 1599, roi, doc)).toBeCloseTo(0.5 / 100, 12);
    // Near a corner the nearer side rules.
    expect(seamWeight(1010, 810, roi, doc)).toBeCloseTo(10.5 / 100, 12);
    expect(seamWeight(1040, 810, roi, doc)).toBeCloseTo(10.5 / 100, 12);
    expect(seamWeight(1010, 840, roi, doc)).toBeCloseTo(10.5 / 100, 12);
    expect(seamWeight(1040, 840, roi, doc)).toBeCloseTo(40.5 / 100, 12);
    expect(seamWeight(1400, 1200, roi, doc, 50)).toBe(1);
    expect(seamWeight(1020, 1200, roi, doc, 50)).toBeCloseTo(20.5 / 50, 12);
  });
  it('has no band on a crop side that lies on the border of the document', () => {
    const corner: Rect = { x: 0, y: 0, w: 800, h: 800 };
    expect(seamWeight(0, 400, corner, doc)).toBe(1);
    expect(seamWeight(400, 0, corner, doc)).toBe(1);
    expect(seamWeight(0, 0, corner, doc)).toBe(1);
    expect(seamWeight(799, 400, corner, doc)).toBeCloseTo(0.5 / 100, 12);
    expect(seamWeight(400, 799, corner, doc)).toBeCloseTo(0.5 / 100, 12);
    const far: Rect = { x: 3200, y: 2200, w: 800, h: 800 };
    expect(seamWeight(3999, 2600, far, doc)).toBe(1);
    expect(seamWeight(3600, 2999, far, doc)).toBe(1);
    expect(seamWeight(3200, 2600, far, doc)).toBeCloseTo(0.5 / 100, 12);
    expect(seamWeight(3600, 2200, far, doc)).toBeCloseTo(0.5 / 100, 12);
    const whole: Rect = { x: 0, y: 0, w: 4000, h: 3000 };
    expect(seamWeight(0, 0, whole, doc)).toBe(1);
    expect(seamWeight(3999, 2999, whole, doc)).toBe(1);
  });
  it('with no band is a hard switch', () => {
    expect(seamWeight(1000, 1200, roi, doc, 0)).toBe(1);
    expect(seamWeight(999, 1200, roi, doc, 0)).toBe(0);
    expect(seamWeight(1799, 1200, roi, doc, 0)).toBe(1);
    // A crop corner that is not a whole pixel can put a pixel centre exactly on a side: inside, so the crop's.
    expect(seamWeight(10, 50, { x: 10.5, y: 0, w: 100, h: 100 }, { width: 200, height: 200 }, 0)).toBe(1);
    expect(seamWeight(10, 50, { x: 10.5, y: 0, w: 100, h: 100 }, { width: 200, height: 200 })).toBe(0);
  });
  it('blends linearly', () => {
    expect(blendLogit(-4, 2, 0)).toBe(-4);
    expect(blendLogit(-4, 2, 1)).toBe(2);
    expect(blendLogit(-4, 2, 0.25)).toBe(-2.5);
  });
  it('leaves no visible step at the crop border where a hard switch leaves one (vertical seam fixture)', () => {
    // The object edge is near the crop's left border (x = 1000): the whole pass puts it 6 px to the right of the crop.
    const crop = (x: number): number => 6 * Math.max(-1, Math.min(1, (x - 1000) / 8));
    const whole = (x: number): number => 6 * Math.max(-1, Math.min(1, (x - 1006) / 8));
    let hardStep = 0;
    let featherStep = 0;
    let previousHard = whole(990);
    let previousFeather = whole(990);
    for (let x = 991; x < 1300; x++) {
      const hard = seamWeight(x, 1200, roi, doc, 0) > 0 ? crop(x + 0.5) : whole(x + 0.5);
      const feather = blendLogit(whole(x + 0.5), crop(x + 0.5), seamWeight(x, 1200, roi, doc));
      hardStep = Math.max(hardStep, Math.abs(hard - previousHard));
      featherStep = Math.max(featherStep, Math.abs(feather - previousFeather));
      previousHard = hard;
      previousFeather = feather;
    }
    expect(hardStep).toBeGreaterThan(3.5);
    expect(featherStep).toBeLessThan(1);
  });
});

describe('RoiEmbeddingCache', () => {
  const key = (revision: number, x = 0, model = 'm1', side = 512): RoiKey => ({
    revision,
    roi: { x, y: 0, w: side, h: side },
    model,
  });
  it('keeps the two most recently used embeddings and hands back what it drops', () => {
    const cache = new RoiEmbeddingCache<string>();
    expect(cache.capacity).toBe(2);
    expect(cache.put(key(1, 0), 'A')).toEqual({ stored: true, evicted: [] });
    expect(cache.put(key(1, 1000), 'B')).toEqual({ stored: true, evicted: [] });
    expect(cache.put(key(1, 2000), 'C')).toEqual({ stored: true, evicted: ['A'] });
    expect(cache.size).toBe(2);
    expect(cache.get(key(1, 0))).toBeUndefined();
    expect(cache.get(key(1, 1000))).toBe('B');
    expect(cache.get(key(1, 2000))).toBe('C');
  });
  it('promotes on get, so the entry just used is the last to go', () => {
    const cache = new RoiEmbeddingCache<string>();
    cache.put(key(1, 0), 'A');
    cache.put(key(1, 1000), 'B');
    expect(cache.get(key(1, 0))).toBe('A');
    expect(cache.keys().map((k) => k.roi.x)).toEqual([0, 1000]);
    expect(cache.put(key(1, 2000), 'C').evicted).toEqual(['B']);
    expect(cache.keys().map((k) => k.roi.x)).toEqual([2000, 0]);
  });
  it('treats revision, rectangle and model as the key', () => {
    const cache = new RoiEmbeddingCache<string>(8);
    cache.put(key(1, 0), 'base');
    expect(cache.get(key(2, 0))).toBeUndefined();
    expect(cache.get(key(1, 0, 'm2'))).toBeUndefined();
    expect(cache.get(key(1, 1))).toBeUndefined();
    expect(cache.get(key(1, 0, 'm1', 513))).toBeUndefined();
    expect(cache.get({ revision: 1, roi: { x: 0, y: 1, w: 512, h: 512 }, model: 'm1' })).toBeUndefined();
    expect(cache.get({ revision: 1, roi: { x: 0, y: 0, w: 513, h: 512 }, model: 'm1' })).toBeUndefined();
    expect(cache.get({ revision: 1, roi: { x: 0, y: 0, w: 512, h: 513 }, model: 'm1' })).toBeUndefined();
    expect(cache.get(key(1, 0))).toBe('base');
  });
  it('replaces the same key and hands back the old value, unless it is the very same value', () => {
    const cache = new RoiEmbeddingCache<{ id: number }>();
    const a = { id: 1 };
    const b = { id: 2 };
    cache.put(key(1), a);
    expect(cache.put(key(1), b)).toEqual({ stored: true, evicted: [a] });
    expect(cache.size).toBe(1);
    expect(cache.put(key(1), b)).toEqual({ stored: true, evicted: [] });
    expect(cache.get(key(1))).toBe(b);
  });
  it('refuses an oversized replacement without losing the entry it would replace', () => {
    const cache = new RoiEmbeddingCache<string>(2, 100);
    cache.put(key(1), 'A', 60);
    expect(cache.put(key(1), 'B', 120)).toEqual({ stored: false, evicted: ['B'] });
    expect(cache.get(key(1))).toBe('A');
    expect(cache.bytes).toBe(60);
    // The very same value, re-put too large, is handed back and so cannot stay.
    expect(cache.put(key(1), 'A', 120)).toEqual({ stored: false, evicted: ['A'] });
    expect(cache.size).toBe(0);
  });
  it('holds a byte budget: evicts oldest first, and refuses what cannot fit on its own', () => {
    const cache = new RoiEmbeddingCache<string>(5, 100);
    cache.put(key(1, 0), 'A', 60);
    expect(cache.bytes).toBe(60);
    expect(cache.put(key(1, 1000), 'B', 30)).toEqual({ stored: true, evicted: [] });
    expect(cache.bytes).toBe(90);
    expect(cache.put(key(1, 2000), 'C', 50)).toEqual({ stored: true, evicted: ['A'] });
    expect(cache.bytes).toBe(80);
    expect(cache.put(key(1, 3000), 'D', 101)).toEqual({ stored: false, evicted: ['D'] });
    expect(cache.size).toBe(2);
    expect(cache.put(key(1, 4000), 'E', 100)).toEqual({ stored: true, evicted: ['B', 'C'] });
    expect(cache.bytes).toBe(100);
    expect(cache.maxBytes).toBe(100);
  });
  it('drops what an edit overlaps and carries the rest to the new revision', () => {
    const cache = new RoiEmbeddingCache<string>(4);
    cache.put(key(1, 0), 'A'); // x 0..512
    cache.put(key(1, 1000), 'B'); // x 1000..1512
    cache.put(key(1, 2000), 'C'); // x 2000..2512
    const dropped = cache.advance(2, { x: 1400, y: 100, w: 50, h: 50 });
    expect(dropped).toEqual(['B']);
    expect(cache.get(key(1, 0))).toBeUndefined();
    expect(cache.get(key(2, 0))).toBe('A');
    expect(cache.get(key(2, 2000))).toBe('C');
    expect(cache.get(key(2, 1000))).toBeUndefined();
  });
  it('overlap is strict: an edit that only touches the crop border leaves it, one that enters by a pixel drops it', () => {
    const cache = new RoiEmbeddingCache<string>(4);
    cache.put(key(1, 1000), 'B');
    expect(cache.advance(2, { x: 1512, y: 0, w: 10, h: 10 })).toEqual([]);
    expect(cache.advance(3, { x: 990, y: 0, w: 10, h: 10 })).toEqual([]);
    expect(cache.advance(4, { x: 0, y: 512, w: 5000, h: 10 })).toEqual([]);
    expect(cache.advance(4, { x: 0, y: -10, w: 5000, h: 10 })).toEqual([]);
    expect(cache.advance(5, { x: 1511, y: 0, w: 10, h: 10 })).toEqual(['B']);
    cache.put(key(5, 1000), 'B2');
    expect(cache.advance(6, { x: 900, y: 511, w: 101, h: 10 })).toEqual(['B2']);
  });
  it('drops everything on an edit of unknown extent, and clear returns every value', () => {
    const cache = new RoiEmbeddingCache<string>(4);
    cache.put(key(1, 0), 'A');
    cache.put(key(1, 1000), 'B');
    expect(cache.advance(2, null).sort()).toEqual(['A', 'B']);
    expect(cache.size).toBe(0);
    cache.put(key(2, 0), 'C');
    cache.put(key(2, 1000), 'D');
    expect(cache.clear().sort()).toEqual(['C', 'D']);
    expect(cache.size).toBe(0);
  });
  it('refuses a capacity that is not a positive integer', () => {
    for (const n of [0, -1, 1.5, Number.NaN]) expect(() => new RoiEmbeddingCache(n)).toThrow(RangeError);
    expect(() => new RoiEmbeddingCache(1)).not.toThrow();
  });
});

describe('findReusable', () => {
  const object: Rect = { x: 4000, y: 3000, w: 400, h: 300 };
  const exactPlan = plan(object);
  const keyFor = (roi: Rect, revision = 5, model = 'm1'): RoiKey => ({ revision, roi, model });
  it('returns the exact crop the plan asks for', () => {
    const k = keyFor(exactPlan.roi);
    expect(findReusable([k], object, DOC, 5, 'm1')).toBe(k);
  });
  it('returns a cached crop that still holds a slightly moved object with half the margin, and not a different revision or model', () => {
    const k = keyFor(exactPlan.roi);
    const moved = { x: 4030, y: 3020, w: 390, h: 300 };
    expect(planRoi(moved, DOC)).toMatchObject({ ok: true });
    expect(findReusable([k], moved, DOC, 5, 'm1')).toBe(k);
    expect(findReusable([k], moved, DOC, 6, 'm1')).toBeNull();
    expect(findReusable([k], moved, DOC, 5, 'm2')).toBeNull();
    expect(findReusable([], moved, DOC, 5, 'm1')).toBeNull();
  });
  it('misses when the object is too close to the crop border, or the crop is much larger than a new one would be', () => {
    const k = keyFor(exactPlan.roi); // x 3900..4500, y 2850..3450; margin 100 each side, half is 50
    expect(findReusable([k], { x: 3940, y: 3000, w: 400, h: 300 }, DOC, 5, 'm1')).toBeNull(); // 40 px from the left border
    expect(findReusable([k], { x: 3950, y: 3000, w: 400, h: 300 }, DOC, 5, 'm1')).toBe(k); // exactly 50
    expect(findReusable([k], { x: 4000, y: 3000, w: 400, h: 400 }, DOC, 5, 'm1')).toBe(k); // 3450 - 3400 = 50, held
    expect(findReusable([k], { x: 4000, y: 3000, w: 400, h: 410 }, DOC, 5, 'm1')).toBeNull(); // margin now 51.25, 40 left
    const big = keyFor({ x: 3000, y: 2000, w: 2000, h: 2000 });
    expect(findReusable([big], object, DOC, 5, 'm1')).toBeNull();
    const nearlyBig = keyFor({ x: 3875, y: 2825, w: 750, h: 750 });
    expect(findReusable([nearlyBig], object, DOC, 5, 'm1')).toBe(nearlyBig);
    const tooBig = keyFor({ x: 3850, y: 2800, w: 751, h: 751 });
    expect(findReusable([tooBig], object, DOC, 5, 'm1')).toBeNull();
  });
  it('asks for no margin on a side where the crop lies on the border of the document', () => {
    const nearEdge: Rect = { x: 10, y: 3000, w: 100, h: 100 };
    const p = plan(nearEdge);
    expect(p.roi.x).toBe(0);
    const k = keyFor(p.roi);
    expect(findReusable([k], { x: 5, y: 3010, w: 100, h: 100 }, DOC, 5, 'm1')).toBe(k);
  });
  it('is null when no crop is planned for the object at all', () => {
    const k = keyFor(exactPlan.roi);
    expect(findReusable([k], { x: 0, y: 0, w: 5000, h: 5000 }, DOC, 5, 'm1')).toBeNull();
    expect(findReusable([k], { x: 0, y: 0, w: 0, h: 10 }, DOC, 5, 'm1')).toBeNull();
  });
  it('does not take a crop for the exact one unless corner and side all agree', () => {
    const sameXandSide = keyFor({
      x: exactPlan.roi.x,
      y: exactPlan.roi.y + 2000,
      w: exactPlan.roi.w,
      h: exactPlan.roi.w,
    });
    expect(findReusable([sameXandSide], object, DOC, 5, 'm1')).toBeNull();
    const sameCorner = keyFor({ x: exactPlan.roi.x, y: exactPlan.roi.y, w: 2000, h: 2000 });
    const wider = keyFor({ x: exactPlan.roi.x, y: exactPlan.roi.y, w: 2000, h: exactPlan.roi.w });
    expect(findReusable([wider], object, DOC, 5, 'm1')).toBeNull();
    const taller = keyFor({ x: exactPlan.roi.x, y: exactPlan.roi.y, w: exactPlan.roi.w, h: 1000 });
    expect(findReusable([taller], object, DOC, 5, 'm1')).toBeNull();
    const tallerButClose = keyFor({ x: exactPlan.roi.x, y: exactPlan.roi.y, w: exactPlan.roi.w, h: 800 });
    expect(findReusable([tallerButClose], object, DOC, 5, 'm1')).toBeNull();
    expect(findReusable([sameCorner], object, DOC, 5, 'm1')).toBeNull();
  });
  it('asks for no margin where the crop lies on the top, right or bottom border of the document either', () => {
    const top = keyFor({ x: 3794, y: 0, w: 512, h: 512 });
    expect(findReusable([top], { x: 4010, y: 10, w: 100, h: 100 }, DOC, 5, 'm1')).toBe(top);
    const right = keyFor({ x: 9504 - 512, y: 2800, w: 512, h: 512 });
    expect(findReusable([right], { x: 9400, y: 3000, w: 100, h: 100 }, DOC, 5, 'm1')).toBe(right);
    const bottom = keyFor({ x: 3000, y: 6336 - 512, w: 512, h: 512 });
    expect(findReusable([bottom], { x: 3200, y: 6230, w: 100, h: 100 }, DOC, 5, 'm1')).toBe(bottom);
    // Away from the border the same offsets are a miss.
    const inside = keyFor({ x: 3000, y: 2800, w: 512, h: 512 });
    expect(findReusable([inside], { x: 3200, y: 2810, w: 100, h: 100 }, DOC, 5, 'm1')).toBeNull();
    expect(findReusable([inside], { x: 3200, y: 3205, w: 100, h: 100 }, DOC, 5, 'm1')).toBeNull();
    expect(findReusable([inside], { x: 3402, y: 3000, w: 100, h: 100 }, DOC, 5, 'm1')).toBeNull();
  });
  it('prefers the exact crop over a looser one', () => {
    const loose = keyFor({ x: 3880, y: 2830, w: 640, h: 640 });
    const exact = keyFor(exactPlan.roi);
    expect(findReusable([loose, exact], object, DOC, 5, 'm1')).toBe(exact);
  });
});
