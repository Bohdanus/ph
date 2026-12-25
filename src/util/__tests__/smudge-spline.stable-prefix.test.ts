// Goes to: src/util/__tests__/smudge-spline.stable-prefix.test.ts
// Registration: none (a src/ test; no REVIEWED / BUDGETED / Windows skip-map entry is needed).
// Kills: P01 P02 P03 P04 (P04, a single point claiming two dabs, is clamped away inside the session, so only this
// test sees it), and any variant that ignores the last spline segment's look-ahead.
// Runtime: well under 1 s. Longer run: SMUDGE_REVIEW_TRIALS=4000 npx vitest run src/util/__tests__/smudge-spline.stable-prefix.test.ts
import { describe, expect, it } from 'vitest';

import { SMUDGE_DEFAULT_SPACING, emitResumableStrokeDabs, emitStrokeDabs, type Dab } from '../smudge-spline.ts';

/**
 * PEWORK-1403: `stableCount` is a hint for where to checkpoint. The oracle here is not the planner's own marker but
 * the dab function itself: the dabs of `points` that every extension of `points` still produces, exactly.
 */
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const commonPrefix = (a: readonly Dab[], b: readonly Dab[]): number => {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index].x === b[index].x && a[index].y === b[index].y && a[index].step === b[index].step) {
    index += 1;
  }
  return index;
};

type P = { x: number; y: number };

/** Appended points that stress the end condition: duplicates, hairpins, straight continuations, far jumps. */
const appendCandidates = (points: readonly P[], random: () => number): P[] => {
  const last = points[points.length - 1];
  const before = points[points.length - 2] ?? last;
  const candidates: P[] = [
    { ...last },
    { x: last.x + 1e-7, y: last.y },
    { x: last.x + 2e-6, y: last.y },
    { x: 2 * last.x - before.x, y: 2 * last.y - before.y },
    { x: before.x, y: before.y },
    { x: last.x + 0.3, y: last.y - 0.2 },
  ];
  for (let i = 0; i < 12; i++)
    candidates.push({ x: last.x + (random() - 0.5) * 80, y: last.y + (random() - 0.5) * 80 });
  for (let i = 0; i < 3; i++) candidates.push({ x: (random() - 0.5) * 4000, y: (random() - 0.5) * 4000 });
  return candidates;
};

const TRIALS = Number(process.env.SMUDGE_REVIEW_TRIALS ?? 120);

describe('emitResumableStrokeDabs: the stable prefix against the dab function itself', () => {
  it('never claims more than every extension keeps, and claims all of it while the step is not widened', () => {
    const random = mulberry32(140377);
    const int = (n: number) => Math.floor(random() * n);
    let tight = 0;
    for (let trial = 0; trial < TRIALS; trial++) {
      const options = { diameter: [1, 2, 5, 12, 30][int(5)], spacing: SMUDGE_DEFAULT_SPACING };
      const points: P[] = [{ x: random() * 100, y: random() * 100 }];
      const count = 1 + int(8);
      while (points.length < count) {
        const last = points[points.length - 1];
        const kind = trial % 3;
        if (kind === 1 && random() < 0.4) points.push({ ...last });
        else if (kind === 2 && points.length > 2) {
          points.push({ x: last.x + (random() - 0.5) * 3, y: last.y + (random() - 0.5) * 3 });
        } else points.push({ x: last.x + (random() - 0.5) * 60, y: last.y + (random() - 0.5) * 60 });
      }
      const { dabs, stableCount } = emitResumableStrokeDabs(points, options);
      expect(dabs).toEqual(emitStrokeDabs(points, options));
      let kept = dabs.length;
      for (const next of appendCandidates(points, random)) {
        kept = Math.min(kept, commonPrefix(dabs, emitStrokeDabs([...points, next], options)));
      }
      // Too large would hand a caller dabs that the next point changes; too small only costs speed.
      expect(stableCount, `trial ${trial}`).toBeLessThanOrEqual(kept);
      if (stableCount === kept) tight += 1;
    }
    // Without a binding cap the hint is exactly the empirical prefix, not merely a safe under-estimate.
    expect(tight).toBe(TRIALS);
  });

  it('claims exactly the first dab for one point and for two', () => {
    const options = { diameter: 5 };
    expect(emitResumableStrokeDabs([{ x: 3, y: 4 }], options).stableCount).toBe(1);
    expect(
      emitResumableStrokeDabs(
        [
          { x: 3, y: 4 },
          { x: 30, y: 4 },
        ],
        options
      ).stableCount
    ).toBe(1);
  });

  it('claims nothing once the planner widened the step, and keeps nothing it cannot keep', () => {
    const options = { diameter: 1, maxDabs: 30 };
    const wide = [
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 80, y: 0 },
    ];
    const result = emitResumableStrokeDabs(wide, options);
    expect(result.stableCount).toBe(0);
    // Appending one more point moves the earliest dabs: this is why a caller must compare, not trust.
    const longer = emitStrokeDabs([...wide, { x: 120, y: 0 }], options);
    expect(commonPrefix(result.dabs, longer)).toBeLessThan(2);
  });
});
