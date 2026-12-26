import { describe, expect, it } from 'vitest';

import { linearToSrgb8, pathBlur, spinBlur, srgb8ToLinear, type BlurImage } from '../blur-gallery.ts';

/**
 * Qualification of the Spin Blur and Path Blur trajectories in `blur-gallery.ts` (PEWORK-1400).
 *
 * The oracles below are test-only dense integrators: they average the bilinear-interpolated source over
 * thousands of taps along an exact trajectory (a circular arc, or a straight line), using the module's own
 * sRGB helpers and its alpha rule. They pick no kernels and ship nothing; they measure how far the module's
 * few-tap kernels sit from the geometry they approximate. Photoshop's algorithm is not published, so nothing
 * here compares against Photoshop.
 *
 * Tests named `limit:` pin a known limitation of the reference implementation. If one fails because the
 * limitation was fixed, update that test, and `docs/BLUR-GALLERY.md` where it lists the limitation (today that is
 * the tap cap and the straight-per-pixel path; the one-step switch-on, the few-tap regime and the bend seam are
 * only pinned here).
 *
 * Not covered, because the module has no such control: Path Blur speed, taper, end-point speeds and shape, curved
 * or multiple paths; Spin Blur ellipse and feather; strobe flashes, strength and duration; overlapping effects;
 * selection masks (the functions are pure and unmasked, so callers must mask). Path Blur `influence` is a module
 * extension with no counterpart in Adobe's documentation.
 */

type Rgba = readonly [number, number, number, number];

function make(width: number, height: number, fn: (x: number, y: number) => Rgba): BlurImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(fn(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const at = (img: BlurImage, x: number, y: number, channel = 0): number => img.data[(y * img.width + x) * 4 + channel]!;

interface Mean {
  /** Alpha-weighted colour (scene-linear, first channel) or null where no tap was opaque. */
  readonly colour: number | null;
  /** Plain mean of alpha, 0..255. */
  readonly alpha: number;
}

/** The module's contract at the dense-sampling limit: bilinear taps, alpha-weighted colour, plain alpha mean, taps off the image dropped. */
function oracle(img: BlurImage, trajectory: (u: number) => readonly [number, number], samples = 4096): Mean {
  let sW = 0;
  let sC = 0;
  let sA = 0;
  let taps = 0;
  const add = (x: number, y: number, k: number): void => {
    const a8 = at(img, x, y, 3);
    sA += k * a8;
    if (a8 === 0) return;
    const w = (a8 / 255) * k;
    sW += w;
    sC += w * srgb8ToLinear(at(img, x, y));
  };
  for (let s = 0; s < samples; s++) {
    const [x, y] = trajectory((s + 0.5) / samples);
    if (!(x >= 0 && y >= 0 && x <= img.width - 1 && y <= img.height - 1)) continue;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    taps++;
    add(x0, y0, (1 - fx) * (1 - fy));
    if (fx > 0) add(x0 + 1, y0, fx * (1 - fy));
    if (fy > 0) add(x0, y0 + 1, (1 - fx) * fy);
    if (fx > 0 && fy > 0) add(x0 + 1, y0 + 1, fx * fy);
  }
  return { colour: sW > 0 ? sC / sW : null, alpha: taps > 0 ? sA / taps : 0 };
}

/** Exact average along the circle through (x, y) around (cx, cy), `angle` radians in total, centred on the pixel. */
const arcMean = (img: BlurImage, cx: number, cy: number, x: number, y: number, angle: number): Mean => {
  const rho = Math.hypot(x - cx, y - cy);
  const phi = Math.atan2(y - cy, x - cx);
  return oracle(img, (u) => [
    cx + rho * Math.cos(phi + angle * (u - 0.5)),
    cy + rho * Math.sin(phi + angle * (u - 0.5)),
  ]);
};

/** Exact average along the straight line through (x, y) with unit tangent (tx, ty), `length` px in total. */
const lineMean = (img: BlurImage, x: number, y: number, tx: number, ty: number, length: number): Mean =>
  oracle(img, (u) => [x + tx * length * (u - 0.5), y + ty * length * (u - 0.5)]);

// --------------------------------------------------------------------------- Spin Blur

const WHEEL = 129;
const HUB = 64;
/**
 * Twelve hard 1 px spokes from radius 1.5 to 62: a high-contrast pattern that exposes undersampling of an arc. How
 * badly depends on how the 128 taps of a capped circle alias against the spoke spacing, so `phase` (the angle of
 * the first spoke) is a parameter and the limit tests sweep it instead of trusting one fixture.
 */
const wheel = (spoke: Rgba, ground: Rgba, phaseDeg = 7): BlurImage =>
  make(WHEEL, WHEEL, (x, y) => {
    const rho = Math.hypot(x - HUB, y - HUB);
    if (rho < 1.5 || rho > 62) return ground;
    const phi = Math.atan2(y - HUB, x - HUB);
    for (let k = 0; k < 12; k++) {
      let d = Math.abs(phi - ((phaseDeg + 30 * k) * Math.PI) / 180) % (2 * Math.PI);
      if (d > Math.PI) d = 2 * Math.PI - d;
      if (rho * d < 0.5) return spoke;
    }
    return ground;
  });

const ringPixels = (radius: number): [number, number][] => {
  const out: [number, number][] = [];
  for (let y = 0; y < WHEEL; y++) {
    for (let x = 0; x < WHEEL; x++) if (Math.abs(Math.hypot(x - HUB, y - HUB) - radius) < 0.5) out.push([x, y]);
  }
  return out;
};

/** Max and mean error, in sRGB levels, of the module against the exact arc average over the pixels at `radius`. */
function spinError(
  image: BlurImage,
  angleDeg: number,
  radius: number,
  /** Pass the blurred image when measuring several radii of the same sweep. */
  out: BlurImage = spinBlur(image, { cx: HUB, cy: HUB, angleDeg })
): { max: number; mean: number } {
  let max = 0;
  let sum = 0;
  const pixels = ringPixels(radius);
  for (const [x, y] of pixels) {
    const want = arcMean(image, HUB, HUB, x, y, (angleDeg * Math.PI) / 180).colour ?? 0;
    const error = Math.abs(linearToSrgb8(want) - at(out, x, y));
    max = Math.max(max, error);
    sum += error;
  }
  return { max, mean: sum / pixels.length };
}

describe('Spin Blur on a wheel of 1 px spokes', () => {
  const opaque = wheel([255, 255, 255, 255], [0, 0, 0, 255]);

  // First-spoke angles that cover the pattern: it repeats every 30 degrees and mirrors about 15.
  const PHASES = [0, 3, 7, 11, 15];

  it('matches the exact arc average of a full circle to within a few levels up to radius 20, at every spoke phase', () => {
    // A double-counted antipodal tap reaches 8 levels at radius 4 (and is also caught by blur-gallery.test.ts).
    for (const phase of PHASES) {
      const image = wheel([255, 255, 255, 255], [0, 0, 0, 255], phase);
      const blurred = spinBlur(image, { cx: HUB, cy: HUB, angleDeg: 360 });
      for (const radius of [4, 10, 20])
        expect(spinError(image, 360, radius, blurred).max, `phase ${phase}, radius ${radius}`).toBeLessThanOrEqual(6);
    }
  });

  it('limit: a full circle is undersampled once the 129 tap cap spaces taps more than a pixel apart', () => {
    // 2m = 128 taps cover 2 pi r px, so the spacing passes 1 px at r = 128 / 2 pi = 20.4 and grows linearly.
    // How large the error is depends on the spoke phase (mean 2.6 to 9.1 levels at radius 60), so every phase is
    // checked against its own radius 20 baseline rather than against one absolute figure.
    for (const phase of PHASES) {
      const image = wheel([255, 255, 255, 255], [0, 0, 0, 255], phase);
      const blurred = spinBlur(image, { cx: HUB, cy: HUB, angleDeg: 360 });
      const near = spinError(image, 360, 20, blurred);
      const far = spinError(image, 360, 60, blurred);
      expect(near.mean, `phase ${phase}`).toBeLessThan(1.5);
      expect(far.mean, `phase ${phase}`).toBeGreaterThan(2);
      expect(far.mean, `phase ${phase}`).toBeGreaterThan(4 * near.mean);
    }
  });

  it('limit: a short sweep over a small radius has one tap per side and is undersampled well below the tap cap', () => {
    // m = floor(rho * angle / 2) is 1 for a half arc of 1 to 2 px, so taps sit up to 2 px apart even though the
    // 129 tap cap is nowhere near. Radius 4, 30 to 55 degrees: half arc 1.05 to 1.92 px, mean error 28 to 40 levels.
    for (const angleDeg of [30, 45, 55])
      expect(spinError(opaque, angleDeg, 4).mean, `${angleDeg} degrees`).toBeGreaterThan(15);
    // The same radius settles once the arc carries three taps a side (90 degrees), and as a full circle.
    expect(spinError(opaque, 90, 4).mean).toBeLessThan(6);
    expect(spinError(opaque, 360, 4).mean).toBeLessThan(4);
  });

  it('keeps shorter sweeps close to the exact arc where taps stay about a pixel apart (radius 40)', () => {
    expect(spinError(opaque, 60, 40).mean).toBeLessThan(2.5);
    expect(spinError(opaque, 15, 40).mean).toBeLessThan(6);
  });

  it('limit: blur switches on in one step when the half arc reaches 1 px', () => {
    // Spoke pixel (68, 64) is 4 px from the hub. Half arc = 4 * angle / 2: 0.98 px at 28 degrees, 1.01 px at 29.
    expect(at(opaque, HUB + 4, HUB)).toBe(255);
    expect(at(spinBlur(opaque, { cx: HUB, cy: HUB, angleDeg: 28 }), HUB + 4, HUB)).toBe(255);
    const tapped = at(spinBlur(opaque, { cx: HUB, cy: HUB, angleDeg: 29 }), HUB + 4, HUB);
    expect(tapped).toBeLessThan(200);
    // The exact average over a 2 px arc changes smoothly with the sweep; the module jumps by more than 50 levels.
    expect(255 - tapped).toBeGreaterThan(50);
  });

  it('keeps colour alpha-weighted and averages alpha like the exact arc (red spokes on transparent)', () => {
    const red = wheel([255, 0, 0, 255], [0, 0, 0, 0]);
    const out = spinBlur(red, { cx: HUB, cy: HUB, angleDeg: 360 });
    let covered = 0;
    for (const radius of [10, 20]) {
      for (const [x, y] of ringPixels(radius)) {
        const want = arcMean(red, HUB, HUB, x, y, 2 * Math.PI);
        expect(Math.abs(want.alpha - at(out, x, y, 3)), `alpha at ${x},${y}`).toBeLessThanOrEqual(5);
        if (at(out, x, y, 3) > 0) {
          // Transparent taps carry no colour, so there is no dark fringe and no green or blue leaks in.
          expect(at(out, x, y, 0)).toBe(255);
          expect(at(out, x, y, 1)).toBe(0);
          covered++;
        }
      }
    }
    expect(covered).toBeGreaterThan(50);
  });

  it('weights colour by coverage: red spokes over translucent blue stay close to the exact arc average', () => {
    // Ground alpha is 64/255, so a tap on the ground counts a quarter as much as a tap on a spoke.
    const mixed = wheel([255, 0, 0, 255], [0, 0, 255, 64]);
    const out = spinBlur(mixed, { cx: HUB, cy: HUB, angleDeg: 360 });
    let worst = 0;
    for (const radius of [10, 20]) {
      for (const [x, y] of ringPixels(radius)) {
        const want = arcMean(mixed, HUB, HUB, x, y, 2 * Math.PI).colour ?? 0;
        worst = Math.max(worst, Math.abs(linearToSrgb8(want) - at(out, x, y)));
      }
    }
    // Without the coverage weights the spokes would count a quarter of what they should and the result would
    // sit far below this bound.
    expect(worst).toBeLessThanOrEqual(8);
  });

  it('drops taps beyond the image edge instead of darkening: a constant image stays constant with the hub off-image', () => {
    const flat = make(32, 32, () => [17, 250, 3, 128]);
    for (const angleDeg of [30, 90, 360]) {
      const out = spinBlur(flat, { cx: -40, cy: 20, angleDeg });
      expect(Array.from(out.data)).toEqual(Array.from(flat.data));
    }
  });

  it('averages only the taps that fall on the image when the hub sits in a corner (a ramp image tells dropping from clamping)', () => {
    // Colour and alpha both ramp down the rows, so a tap above the top edge would read very differently if it were
    // clamped to row 0: clamping puts these pixels 8 to 12 levels (colour) and 11 to 17 levels (alpha) lower.
    const ramp = make(64, 64, (_x, y) => [8 + 3 * y, 0, 0, 60 + 3 * y]);
    const out = spinBlur(ramp, { cx: 0, cy: 0, angleDeg: 90 });
    for (const [x, y] of [
      [20, 0],
      [20, 2],
      [14, 0],
    ] as const) {
      const want = arcMean(ramp, 0, 0, x, y, Math.PI / 2);
      expect(Math.abs(linearToSrgb8(want.colour ?? 0) - at(out, x, y)), `colour at ${x},${y}`).toBeLessThanOrEqual(2);
      expect(Math.abs(want.alpha - at(out, x, y, 3)), `alpha at ${x},${y}`).toBeLessThanOrEqual(2);
    }
  });
});

// --------------------------------------------------------------------------- Path Blur

/**
 * A 1 px ring of radius R on black, and a 256-gon through the same ring as the path. `spin` is a Spin Blur over
 * the same arc length (angle L / R), the curve-following kernel the straight Path Blur kernel is measured against.
 */
function ringCase(radius: number, length: number) {
  const size = 2 * radius + 25;
  const c = (size - 1) / 2;
  const ring = make(size, size, (x, y) =>
    Math.abs(Math.hypot(x - c, y - c) - radius) < 0.5 ? [255, 255, 255, 255] : [0, 0, 0, 255]
  );
  const points = Array.from({ length: 257 }, (_, i) => ({
    x: c + radius * Math.cos((2 * Math.PI * i) / 256),
    y: c + radius * Math.sin((2 * Math.PI * i) / 256),
  }));
  const path = pathBlur(ring, { points, length });
  const spin = spinBlur(ring, { cx: c, cy: c, angleDeg: ((length / radius) * 180) / Math.PI });
  let input = 0;
  let viaPath = 0;
  let curved = 0;
  let straight = 0;
  let spun = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rho = Math.hypot(x - c, y - c);
      if (Math.abs(rho - radius) >= 0.5) continue;
      const phi = Math.atan2(y - c, x - c);
      input += srgb8ToLinear(at(ring, x, y));
      viaPath += srgb8ToLinear(at(path, x, y));
      spun += srgb8ToLinear(at(spin, x, y));
      curved += arcMean(ring, c, c, x, y, length / rho).colour ?? 0;
      straight += lineMean(ring, x, y, -Math.sin(phi), Math.cos(phi), length).colour ?? 0;
    }
  }
  return {
    path: viaPath / input,
    curved: curved / input,
    straight: straight / input,
    spin: spun / input,
  };
}

describe('Path Blur on a ring followed by its own polyline', () => {
  it('is a straight tangent kernel per pixel: the ring keeps what a straight line through each pixel would keep', () => {
    for (const [radius, length] of [
      [20, 32],
      [40, 32],
      [40, 64],
    ] as const) {
      const r = ringCase(radius, length);
      expect(Math.abs(r.path - r.straight), `R${radius} L${length}`).toBeLessThan(0.03);
    }
  });

  it('limit: does not follow curvature, so a ring loses most of its intensity that a curve-following kernel keeps', () => {
    // The straight kernel's ends sit sqrt(R^2 + L^2 / 4) - R, about L^2 / 8R, off the ring: 3.1 px at R = 40, L = 32;
    // 5.6 px at R = 20.
    const a = ringCase(20, 32);
    const b = ringCase(40, 32);
    const c = ringCase(40, 64);
    expect(a.path / a.curved).toBeLessThan(0.45);
    expect(b.path / b.curved).toBeLessThan(0.6);
    expect(c.path / c.curved).toBeLessThan(0.3);
    // The curve-following reference is the exact arc through each pixel; Spin Blur over the same arc length
    // (angle L / R) reaches it to within 0.006, so the shortfall is the straight kernel and not the oracle.
    for (const r of [a, b, c]) expect(Math.abs(r.spin - r.curved)).toBeLessThan(0.02);
  });

  it('is close to the curve-following result when the end drift is about half a pixel (R = 60, L = 16)', () => {
    // Measured 0.92. The drift rule is not a guarantee: R = 40, L = 16 drifts 0.8 px and keeps only 0.84.
    const r = ringCase(60, 16);
    expect(r.path / r.curved).toBeGreaterThan(0.8);
  });
});

describe('Path Blur at the image edge', () => {
  it('averages only the taps that fall on the image, at both ends of a vertical path (a ramp tells dropping from clamping)', () => {
    const ramp = make(64, 64, (_x, y) => [8 + 3 * y, 0, 0, 60 + 3 * y]);
    const out = pathBlur(ramp, {
      points: [
        { x: 5, y: 0 },
        { x: 5, y: 60 },
      ],
      length: 16,
    });
    // Rows 0 and 2 lose 8 and 6 of their 16 px to the top edge; row 63 sits past the path end and loses the rows below 63.
    for (const y of [0, 2, 63]) {
      const want = lineMean(ramp, 5, y, 0, 1, 16);
      expect(Math.abs(linearToSrgb8(want.colour ?? 0) - at(out, 5, y)), `colour at row ${y}`).toBeLessThanOrEqual(2);
      expect(Math.abs(want.alpha - at(out, 5, y, 3)), `alpha at row ${y}`).toBeLessThanOrEqual(2);
    }
  });
});

describe('Path Blur at an L-shaped bend', () => {
  const columns = make(80, 80, (x) => (x % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const corner = { x: 60, y: 10 };
  const lShape = [{ x: 10, y: 10 }, corner, { x: 60, y: 60 }];
  const length = 16;

  it('limit: the tangent field is piecewise constant, so the bend is a hard seam on the corner bisector', () => {
    const both = pathBlur(columns, { points: lShape, length });
    const horizontalOnly = pathBlur(columns, { points: lShape.slice(0, 2), length });
    const verticalOnly = pathBlur(columns, { points: lShape.slice(1), length });
    let smeared = 0;
    let untouched = 0;
    for (let y = 12; y <= 40; y++) {
      for (let x = 30; x <= 58; x++) {
        // Inside the corner: y - 10 is the distance to the horizontal arm and 60 - x to the vertical arm.
        const nearHorizontal = y - 10 <= 60 - x; // ties go to the lower index, the horizontal arm
        const source = nearHorizontal ? horizontalOnly : verticalOnly;
        const index = (y * 80 + x) * 4;
        expect(Array.from(both.data.subarray(index, index + 4)), `pixel ${x},${y}`).toEqual(
          Array.from(source.data.subarray(index, index + 4))
        );
        if (nearHorizontal) smeared += at(both, x, y) === at(columns, x, y) ? 0 : 1;
        else untouched += at(both, x, y) === at(columns, x, y) ? 1 : 0;
      }
    }
    // Not vacuous: the horizontal arm smears the one pixel columns, the vertical arm leaves them bit-exact.
    expect(smeared).toBeGreaterThan(100);
    expect(untouched).toBeGreaterThan(100);
  });

  it('limit: an impulse next to the bend streaks only along the arm each pixel is nearest to, so the streak is cut off at the seam', () => {
    // Impulse at (54, 14): 4 px from the horizontal arm and 6 px from the vertical one. With length 16 a centred
    // kernel reaches 8 px each way, but a pixel only sees the impulse along its own nearest arm.
    const impulse = make(80, 80, (x, y) => (x === 54 && y === 14 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const out = pathBlur(impulse, { points: lShape, length });
    const lit = (x: number, y: number): boolean => at(out, x, y) > 0;
    // Left of the impulse the horizontal arm is nearest, as far as the seam at x = 56 (a tie goes to the horizontal arm).
    for (let x = 46; x <= 56; x++) expect(lit(x, 14), `row 14, x ${x}`).toBe(true);
    // Right of the seam the vertical arm is nearest: those pixels average down their own column and never see it.
    for (let x = 57; x <= 62; x++) expect(lit(x, 14), `row 14, x ${x}`).toBe(false);
    // Below the impulse the vertical arm is nearest from y = 17; above it, and at y 15 and 16, the horizontal arm is.
    for (let y = 17; y <= 22; y++) expect(lit(54, y), `column 54, y ${y}`).toBe(true);
    for (const y of [6, 8, 10, 12, 13, 15, 16]) expect(lit(54, y), `column 54, y ${y}`).toBe(false);
  });
});
