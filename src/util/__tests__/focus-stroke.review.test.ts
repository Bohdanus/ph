// PROPOSED (rev-944). Goes to: src/util/__tests__/focus-stroke.review.test.ts (or append to focus-stroke.test.ts).
// Passes at HEAD ae0018a1e. Kills the surviving mutants B07 (straight blend: `!(weight > 0)` -> `weight < 0`)
// and F08 (focusStrokeCoverage: `spacing: FOCUS_SPACING` -> a literal other than 25), and adds an exact
// integer reference for both blends so a rounding or weighting change cannot hide behind the golden bytes.
import { describe, expect, it } from 'vitest';

import { blendThroughCoverage, blendThroughCoveragePremultiplied, focusStrokeCoverage } from '../focus-stroke.ts';
import { brushDabCenters, tipAlphaAt } from '../brush-engine.ts';

describe('coverage that is not a positive number never reaches the blend', () => {
  const source = new Uint8ClampedArray([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  const filtered = new Uint8ClampedArray([200, 210, 220, 230, 1, 2, 3, 4, 255, 255, 255, 255]);

  it.each([
    ['NaN', Number.NaN],
    ['negative', -0.5],
    ['negative zero', -0],
  ])('the straight blend leaves a pixel with %s coverage byte for byte', (_label, value) => {
    const out = blendThroughCoverage(source, filtered, new Float32Array([value, value, value]), 100);
    expect(Array.from(out)).toEqual(Array.from(source));
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -0.5],
    ['negative zero', -0],
  ])('the premultiplied blend leaves a pixel with %s coverage byte for byte', (_label, value) => {
    const out = blendThroughCoveragePremultiplied(source, filtered, new Float32Array([value, value, value]), 100);
    expect(Array.from(out)).toEqual(Array.from(source));
  });
});

describe('blend rounding against an exact integer reference', () => {
  // Weights k / 64 are exact in binary, so the production double arithmetic equals exact rational
  // arithmetic and a tie is a real tie. Strength 100 makes the weight the coverage itself.
  const weights = [1, 7, 16, 31, 32, 33, 48, 63, 64];

  it('straight blend is floor((64 * from + (to - from) * k + 32) / 64) for every from and to byte', () => {
    for (const k of weights) {
      const coverage = new Float32Array([k / 64]);
      for (let from = 0; from < 256; from += 5) {
        for (let to = 0; to < 256; to += 3) {
          const out = blendThroughCoverage(
            new Uint8ClampedArray([from, 0, 0, 0]),
            new Uint8ClampedArray([to, 0, 0, 0]),
            coverage,
            100
          );
          expect(out[0], `from ${from} to ${to} k ${k}`).toBe(Math.floor((64 * from + (to - from) * k + 32) / 64));
        }
      }
    }
  });

  it('premultiplied blend is the exact half-up rounding of the alpha-weighted mean, colour 0 when alpha rounds to 0', () => {
    for (const k of weights) {
      const coverage = new Float32Array([k / 64]);
      for (let sourceAlpha = 0; sourceAlpha < 256; sourceAlpha += 17) {
        for (let filteredAlpha = 0; filteredAlpha < 256; filteredAlpha += 19) {
          for (const [sourceColour, filteredColour] of [
            [0, 255],
            [255, 0],
            [200, 90],
            [13, 14],
          ] as const) {
            const out = blendThroughCoveragePremultiplied(
              new Uint8ClampedArray([sourceColour, 0, 0, sourceAlpha]),
              new Uint8ClampedArray([filteredColour, 0, 0, filteredAlpha]),
              coverage,
              100
            );
            const alphaTimes64 = sourceAlpha * 64 + (filteredAlpha - sourceAlpha) * k;
            const alpha = Math.floor((2 * alphaTimes64 + 64) / 128);
            expect(out[3], `alpha ${sourceAlpha}->${filteredAlpha} k ${k}`).toBe(alpha);
            if (alpha === 0) {
              expect(out[0]).toBe(0);
              continue;
            }
            const numerator =
              sourceColour * sourceAlpha * 64 + (filteredColour * filteredAlpha - sourceColour * sourceAlpha) * k;
            expect(out[0], `colour ${sourceColour}@${sourceAlpha} -> ${filteredColour}@${filteredAlpha} k ${k}`).toBe(
              Math.floor((2 * numerator + alphaTimes64) / (2 * alphaTimes64))
            );
          }
        }
      }
    }
  });
});

describe('focusStrokeCoverage lays dabs 25 percent of the diameter apart', () => {
  it('equals the union of soft dabs placed by the engine at a literal 25 percent spacing', () => {
    // A soft tip makes the spacing visible: with a 16 px tip the dab centres are 4 px apart at 25 percent
    // and 8 px apart at 50, so the coverage at x = 12 is 1 against 0.5. The reference is built from the engine's own centres and tip, with the
    // spacing written as a literal so a retuned FOCUS_SPACING cannot take the test with it.
    const size = { width: 64, height: 24 };
    const points = [
      { x: 8, y: 12 },
      { x: 56, y: 12 },
    ];
    const brush = { size: 16, hardness: 0 };
    const coverage = focusStrokeCoverage(size, points, brush)!;
    const centres = brushDabCenters(points, brush.size, 25);
    const radius = brush.size / 2;

    let covered = 0;
    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        let expected = 0;
        for (const centre of centres) {
          const distance = Math.sqrt((x - centre.x) ** 2 + (y - centre.y) ** 2);
          expected = Math.max(expected, Math.fround(tipAlphaAt(distance, radius, brush.hardness)));
        }
        expect(coverage[y * size.width + x], `pixel ${x},${y}`).toBe(expected);
        if (expected > 0) covered++;
      }
    }
    expect(covered).toBeGreaterThan(500);
    // A dab centre at x = 12 exists only at 25 percent (centres every 4 px); at 50 percent the nearest are 8 and 16.
    expect(coverage[12 * size.width + 12]).toBe(1);
  });
});
