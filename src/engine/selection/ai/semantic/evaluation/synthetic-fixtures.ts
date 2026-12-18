/**
 * PEWORK-158 (ADR 0010): SYNTHETIC annotated fixtures for the selection-evaluation harness.
 *
 * Every fixture here is generated from geometric shapes (ellipses and rectangles) with a 4 x 4 supersampled soft edge.
 * None is a photograph, none depicts a real person, product or animal: the category names only say which kind of
 * real-photo bucket the shape layout stands in for. No quality claim about any model follows from these fixtures.
 *
 * The split is frozen: per category, the first two seeds are `tuning`, the last two `held-out`. The harness reports the
 * held-out split by default; a fixture never changes split.
 */

export const EVALUATION_CATEGORIES = Object.freeze(['portrait', 'product', 'animal', 'group', 'low-contrast'] as const);
export type EvaluationCategory = (typeof EVALUATION_CATEGORIES)[number];
export type FixtureSplit = 'tuning' | 'held-out';

export type SyntheticFixture = Readonly<{
  id: string;
  category: EvaluationCategory;
  split: FixtureSplit;
  synthetic: true;
  width: number;
  height: number;
  /** Straight RGBA, opaque. */
  rgba: Uint8Array;
  /** Annotated foreground coverage (0..255, soft edges). The true background is 255 - this. */
  truthForeground: Uint8Array;
}>;

type Shape = (x: number, y: number) => boolean;
const ellipse =
  (cx: number, cy: number, rx: number, ry: number): Shape =>
  (x, y) =>
    ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
const rect =
  (x0: number, y0: number, x1: number, y1: number): Shape =>
  (x, y) =>
    x >= x0 && x < x1 && y >= y0 && y < y1;
const union =
  (...shapes: Shape[]): Shape =>
  (x, y) =>
    shapes.some((shape) => shape(x, y));

const WIDTH = 48;
const HEIGHT = 40;
const SUPERSAMPLE = 4;

const SEED_JITTER: readonly number[] = Object.freeze([-1, 0, 1, 2]);

function layout(category: EvaluationCategory, seed: number): Shape {
  const j = SEED_JITTER[seed]!; // a distinct jitter per seed: no held-out fixture repeats a tuning one
  switch (category) {
    case 'portrait':
      return union(ellipse(24 + j, 14, 7, 9), ellipse(24 + j, 38, 16, 12));
    case 'product':
      return rect(14.5 + j, 10.25, 33.5 + j, 31.75); // fractional edges give soft annotated coverage
    case 'animal':
      return union(
        ellipse(22 + j, 20, 12, 7),
        ellipse(36 + j, 14, 5, 5),
        rect(13 + j, 24, 16 + j, 33),
        rect(28 + j, 24, 31 + j, 33)
      );
    case 'group':
      return union(ellipse(10 + j, 22, 5, 12), ellipse(24 + j, 20, 5, 13), ellipse(38 + j, 22, 5, 12));
    case 'low-contrast':
      return ellipse(24 + j, 20, 11 + j, 9);
  }
}

const COLOURS: Readonly<Record<EvaluationCategory, readonly [readonly number[], readonly number[]]>> = Object.freeze({
  portrait: [
    [40, 90, 160],
    [220, 180, 150],
  ],
  product: [
    [235, 235, 235],
    [200, 30, 30],
  ],
  animal: [
    [70, 140, 60],
    [150, 100, 50],
  ],
  group: [
    [120, 120, 130],
    [230, 210, 120],
  ],
  'low-contrast': [
    [128, 128, 128],
    [134, 131, 126],
  ],
});

function makeFixture(category: EvaluationCategory, seed: number): SyntheticFixture {
  const shape = layout(category, seed);
  const truth = new Uint8Array(WIDTH * HEIGHT);
  const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
  const [bg, fg] = COLOURS[category];
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      let inside = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          if (shape(x + (sx + 0.5) / SUPERSAMPLE, y + (sy + 0.5) / SUPERSAMPLE)) inside += 1;
        }
      }
      const i = y * WIDTH + x;
      truth[i] = Math.round((inside * 255) / samples);
      const a = inside / samples;
      for (let c = 0; c < 3; c += 1) rgba[i * 4 + c] = Math.round(bg[c]! * (1 - a) + fg[c]! * a);
      rgba[i * 4 + 3] = 255;
    }
  }
  return Object.freeze({
    id: `synthetic-${category}-${seed}`,
    category,
    split: seed < 2 ? ('tuning' as const) : ('held-out' as const),
    synthetic: true as const,
    width: WIDTH,
    height: HEIGHT,
    rgba,
    truthForeground: truth,
  });
}

/** All synthetic fixtures, 4 per category (2 tuning, 2 held-out), deterministic. */
export function syntheticFixtures(): readonly SyntheticFixture[] {
  const out: SyntheticFixture[] = [];
  for (const category of EVALUATION_CATEGORIES)
    for (let seed = 0; seed < 4; seed += 1) out.push(makeFixture(category, seed));
  return Object.freeze(out);
}
