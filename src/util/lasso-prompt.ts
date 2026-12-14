/**
 * Lasso to model prompts (PEWORK-155, PH-27-S01): a freehand or concave lasso compiled into what a SAM-class
 * segmenter takes, as pure CPU functions. Nothing imports it yet and it touches no model, GPU or DOM. See
 * docs/briefs/lasso-prompt.md.
 *
 * THE SPACE. Everything is computed in the model's own space, the way SAM 2 sees an image: the document is
 * resized to a square 1024 by 1024 with no letterbox (x / W * 1024, y / H * 1024, so anisotropic), and the mask
 * prior lives on a 256 by 256 grid, a quarter of that. A lasso vertex is a continuous document coordinate; prior
 * pixel `k` covers `[k, k + 1)` and its centre is `k + 1/2`.
 *
 * WHAT A LASSO IS. The vertices in order, closed implicitly. Inside is decided by a fill rule (non-zero winding by
 * default, so a loop that crosses itself selects both lobes; even-odd is available), sampled at pixel centres.
 * Consecutive duplicates and a repeated closing vertex are dropped. A lasso that covers no pixel centre, covers
 * almost none, lies outside the image, or covers all of it is REFUSED with a reason; nothing here ever returns a
 * silent whole-image mask.
 *
 * WHAT IT COMPILES TO.
 *  - one POSITIVE point, the pole of inaccessibility: the inside pixel farthest from the contour (exact Euclidean
 *    distance, `signedDistanceField` of ./trimap.ts). The centroid of a U, a C or a spiral lies outside the shape;
 *    this point cannot. Ties (a U has two equal poles) go to the one nearest the first vertex of the stroke, then
 *    the smaller x, then the smaller y.
 *  - up to four NEGATIVE points, one in each large pocket of the convex hull that the lasso leaves out, deepest
 *    point of the pocket (farthest from the contour; ties nearest the positive point, then x, then y). "Large" is a
 *    share of the lasso's bounding box (4 percent by default, the spec's figure). The spec measures pockets as
 *    bounding box minus polygon; that finds four false pockets in the corners of a disk. Hull deficiency finds none
 *    and the same pocket in a U, so it is the rule here; both are exported so the tests can show it.
 *  - a soft MASK PRIOR on the 256 grid: +L inside, -L outside, linear across `rampPx` pixels either side of the
 *    contour (L = 6 logits by default; 0 turns it off). Whether the prior should be soft or a hard clip is a
 *    question for a corpus run with a model; `applyExteriorGuard` is the hard clip, off unless a distance is given.
 *  - the lasso's own BOX in model space, and `packPrompts` to lay points and box out the way SAM 2's prompt
 *    encoder takes them (labels 0 negative, 1 positive, 2 and 3 box corners, -1 pad; the pad is one point and only
 *    when there is no box, or every free slot for a static-shape export).
 *
 * WHAT IT CANNOT SAY. How well a model segments with these prompts, whether a static prompt tensor padded with -1
 * agrees with the official path, which prior strength is best: all of that needs a model and a corpus.
 */
import { signedDistanceField } from './trimap.ts';

export type Point = Readonly<{ x: number; y: number }>;

/** The square a SAM 2 style model resizes every image to, with no padding. */
export const MODEL_INPUT = 1024;
/** The mask prior grid: a quarter of the model input. */
export const PRIOR_SIZE = 256;
/** Prompt slots of a static export. */
export const PROMPT_SLOTS = 16;
/** Prior strength in logits. */
export const PRIOR_LOGIT = 6;
/** Pixels over which the prior ramps from +L to -L, half on each side of the contour. */
export const PRIOR_RAMP_PX = 2;
/** At most this many negative points. */
export const MAX_NEGATIVES = 4;
/** A pocket counts when it covers this share of the lasso's bounding box. */
export const POCKET_FRACTION = 0.04;
/** A lasso covering fewer prior pixels than this is refused as too small. */
export const MIN_LASSO_PIXELS = 16;
/** A lasso covering this share of the grid or more is refused as the whole image. */
export const WHOLE_IMAGE_FRACTION = 0.999;

export type FillRule = 'nonzero' | 'evenodd';

/**
 * Why a compile was refused. `invalid-option` is the caller's fault, not the lasso's: an option (so far only
 * `priorLogit`) that cannot produce a finite prior. It is checked first, at entry.
 */
export type Refusal =
  'non-finite' | 'too-few-points' | 'outside-image' | 'degenerate' | 'tiny' | 'whole-image' | 'invalid-option';

/** A document coordinate in the model's space (anisotropic, no letterbox). */
export const toModelSpace = (p: Point, width: number, height: number, size = MODEL_INPUT): Point => ({
  x: (p.x / width) * size,
  y: (p.y / height) * size,
});

/** What the spec's isotropic letterbox would give: kept only so a test can show that it differs. */
export const toLetterboxSpace = (p: Point, width: number, height: number, size = MODEL_INPUT): Point => {
  const scale = size / Math.max(width, height);
  return { x: p.x * scale, y: p.y * scale };
};

// ---------------------------------------------------------------------------------------------
// The polygon

export type Cleaned = Readonly<{ ok: true; polygon: Point[] }> | Readonly<{ ok: false; reason: Refusal }>;

/** Drop consecutive duplicates and a closing vertex equal to the first; refuse what cannot be a polygon. */
export function cleanLasso(points: readonly Point[]): Cleaned {
  for (const p of points)
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { ok: false, reason: 'non-finite' };
  const polygon: Point[] = [];
  for (const p of points) {
    const last = polygon[polygon.length - 1];
    if (last === undefined || last.x !== p.x || last.y !== p.y) polygon.push(p);
  }
  const first = polygon[0];
  const end = polygon[polygon.length - 1];
  if (polygon.length > 1 && first !== undefined && end !== undefined && first.x === end.x && first.y === end.y) {
    polygon.pop();
  }
  return polygon.length < 3 ? { ok: false, reason: 'too-few-points' } : { ok: true, polygon };
}

/**
 * Fill a polygon on a `width` by `height` grid: a pixel is inside when its centre is. The polygon is closed
 * implicitly. Edges count for a scanline when `min(y) <= yc < max(y)`: a vertex the outline passes through is counted
 * once, and a peak or a valley twice or not at all, which keeps the parity of the crossings right.
 */
export function fillPolygon(
  polygon: readonly Point[],
  width: number,
  height: number,
  rule: FillRule = 'nonzero'
): Uint8Array {
  const out = new Uint8Array(width * height);
  const n = polygon.length;
  if (n < 3) return out;
  const crossings: { x: number; direction: number }[] = [];
  for (let row = 0; row < height; row++) {
    const yc = row + 0.5;
    crossings.length = 0;
    for (let i = 0; i < n; i++) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % n]!;
      if (a.y === b.y) continue;
      const lo = Math.min(a.y, b.y);
      const hi = Math.max(a.y, b.y);
      if (yc < lo || yc >= hi) continue;
      crossings.push({ x: a.x + ((yc - a.y) * (b.x - a.x)) / (b.y - a.y), direction: b.y > a.y ? 1 : -1 });
    }
    if (crossings.length < 2) continue;
    crossings.sort((p, q) => p.x - q.x);
    let winding = 0;
    for (let c = 0; c < crossings.length - 1; c++) {
      // For even-odd only the parity counts, and the parity of a sum of +1 and -1 is the parity of their number.
      winding += crossings[c]!.direction;
      const inside = rule === 'nonzero' ? winding !== 0 : winding % 2 !== 0;
      if (!inside) continue;
      const from = Math.max(0, Math.ceil(crossings[c]!.x - 0.5));
      const to = Math.min(width, Math.ceil(crossings[c + 1]!.x - 0.5));
      for (let col = from; col < to; col++) out[row * width + col] = 1;
    }
  }
  return out;
}

const cross = (o: Point, a: Point, b: Point): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/**
 * Convex hull by the monotone chain, counter-clockwise, without collinear points. Fewer than three distinct points are
 * returned as they are, sorted by x then y.
 */
export function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const unique = sorted.filter((p, i) => i === 0 || p.x !== sorted[i - 1]!.x || p.y !== sorted[i - 1]!.y);
  if (unique.length < 3) return unique;
  const lower: Point[] = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const p = unique[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// ---------------------------------------------------------------------------------------------
// Poles and pockets

const centreOf = (index: number, width: number): Point => ({
  x: (index % width) + 0.5,
  y: Math.floor(index / width) + 0.5,
});

const squaredDistance = (a: Point, b: Point): number => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;

/**
 * The candidate with the highest `score`. Equal scores go to the one nearest `anchor`, then the smaller x, then the
 * smaller y. The scores come from an exact distance transform, so equal distances are exactly equal.
 */
function best(candidates: Iterable<number>, score: (index: number) => number, anchor: Point, width: number): number {
  let winner = -1;
  let winnerScore = Number.NEGATIVE_INFINITY;
  let winnerDistance = Infinity;
  let winnerAt: Point = anchor;
  for (const index of candidates) {
    const s = score(index);
    const at = centreOf(index, width);
    const d = squaredDistance(at, anchor);
    // Positive when this candidate beats the winner: higher score, then nearer the anchor, then smaller x, then
    // smaller y. Two candidates are never equal in all four (they are different pixels).
    const lead = s - winnerScore || winnerDistance - d || winnerAt.x - at.x || winnerAt.y - at.y;
    if (lead > 0) {
      winner = index;
      winnerScore = s;
      winnerDistance = d;
      winnerAt = at;
    }
  }
  return winner;
}

/** The inside pixel farthest from the contour, or -1 when nothing is inside. */
export function poleOfInaccessibility(mask: Uint8Array, phi: Float32Array, width: number, anchor: Point): number {
  const inside: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) inside.push(i);
  return best(inside, (i) => -phi[i]!, anchor, width);
}

export type Pocket = Readonly<{
  /** Pixels of the pocket, row-major indices. */
  area: number;
  /** Share of the lasso's bounding box. */
  fraction: number;
  /** The deepest pixel of the pocket, as a row-major index. */
  pole: number;
}>;

/** Connected components (four neighbours) of `region`, in scan order of their first pixel. */
function components(region: Uint8Array, width: number, height: number): number[][] {
  const seen = new Uint8Array(region.length);
  const out: number[][] = [];
  const stack: number[] = [];
  for (let start = 0; start < region.length; start++) {
    if (!region[start] || seen[start]) continue;
    const pixels: number[] = [];
    seen[start] = 1;
    stack.push(start);
    while (stack.length > 0) {
      const at = stack.pop()!;
      pixels.push(at);
      const x = at % width;
      const y = Math.floor(at / width);
      const next = [
        x > 0 ? at - 1 : -1,
        x < width - 1 ? at + 1 : -1,
        y > 0 ? at - width : -1,
        y < height - 1 ? at + width : -1,
      ];
      for (const n of next) {
        if (n >= 0 && region[n] && !seen[n]) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    out.push(pixels);
  }
  return out;
}

const bboxOf = (polygon: readonly Point[]): { x0: number; y0: number; x1: number; y1: number } => {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of polygon) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return { x0, y0, x1, y1 };
};

/** Pockets of `region` that the lasso mask leaves out and that are at least `fraction` of the bounding box. */
function pocketsOf(
  region: Uint8Array,
  mask: Uint8Array,
  phi: Float32Array,
  polygon: readonly Point[],
  width: number,
  height: number,
  fraction: number,
  anchor: Point
): Pocket[] {
  const outside = new Uint8Array(region.length);
  for (let i = 0; i < region.length; i++) outside[i] = region[i] && !mask[i] ? 1 : 0;
  const box = bboxOf(polygon);
  const boxArea =
    Math.max(0, Math.min(box.x1, width) - Math.max(box.x0, 0)) *
    Math.max(0, Math.min(box.y1, height) - Math.max(box.y0, 0));
  const pockets: Pocket[] = [];
  for (const pixels of components(outside, width, height)) {
    if (boxArea === 0 || pixels.length / boxArea < fraction) continue;
    pockets.push({
      area: pixels.length,
      fraction: pixels.length / boxArea,
      pole: best(pixels, (i) => phi[i]!, anchor, width),
    });
  }
  return pockets.sort((a, b) => b.area - a.area || a.pole - b.pole);
}

/** Pockets by hull deficiency: what the convex hull of the lasso holds and the lasso does not. */
export function pocketsByHull(
  polygon: readonly Point[],
  mask: Uint8Array,
  phi: Float32Array,
  width: number,
  height: number,
  fraction = POCKET_FRACTION,
  anchor: Point = { x: 0, y: 0 }
): Pocket[] {
  const hull = fillPolygon(convexHull(polygon), width, height, 'nonzero');
  return pocketsOf(hull, mask, phi, polygon, width, height, fraction, anchor);
}

/** Pockets by the spec's rule: the lasso's bounding box minus the lasso. */
export function pocketsByBox(
  polygon: readonly Point[],
  mask: Uint8Array,
  phi: Float32Array,
  width: number,
  height: number,
  fraction = POCKET_FRACTION,
  anchor: Point = { x: 0, y: 0 }
): Pocket[] {
  const b = bboxOf(polygon);
  const box = fillPolygon(
    [
      { x: b.x0, y: b.y0 },
      { x: b.x1, y: b.y0 },
      { x: b.x1, y: b.y1 },
      { x: b.x0, y: b.y1 },
    ],
    width,
    height,
    'nonzero'
  );
  return pocketsOf(box, mask, phi, polygon, width, height, fraction, anchor);
}

// ---------------------------------------------------------------------------------------------
// The prior and the guard

/** The mask prior in logits: `+level` inside, `-level` outside, linear across `rampPx` either side of the contour. */
export function maskPrior(phi: Float32Array, level = PRIOR_LOGIT, rampPx = PRIOR_RAMP_PX): Float32Array {
  const out = new Float32Array(phi.length);
  if (level === 0) return out;
  for (let i = 0; i < phi.length; i++) {
    const t = rampPx > 0 ? Math.max(-1, Math.min(1, phi[i]! / rampPx)) : phi[i]! < 0 ? -1 : 1;
    out[i] = -level * t;
  }
  return out;
}

/** The hard clip: values farther than `guardPx` outside the lasso become `fill`. A guard of Infinity changes nothing. */
export function applyExteriorGuard(values: Float32Array, phi: Float32Array, guardPx: number, fill = 0): Float32Array {
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = phi[i]! > guardPx ? fill : values[i]!;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Compiling

/**
 * The distance field is computed on the grid plus a margin of `FIELD_PAD` pixels on every side, then cropped. Without
 * the margin the image border would count as "no contour": a lasso edge lying on the border (a U that touches the
 * edge) would make the corner pixel look deep, and a pole would land on it. The margin is the grid's diagonal, so
 * the nearest contour of any pixel of the grid is inside the field whenever the grid holds both inside and outside
 * pixels, which the refusals before the transform guarantee: the distances are exact, not clamped.
 */
export const FIELD_PAD = Math.ceil(Math.SQRT2 * PRIOR_SIZE);
const FIELD_SIZE = PRIOR_SIZE + 2 * FIELD_PAD;

function cropField<T extends Uint8Array | Float32Array>(field: T): T {
  const out = new (field.constructor as new (n: number) => T)(PRIOR_SIZE * PRIOR_SIZE);
  for (let y = 0; y < PRIOR_SIZE; y++) {
    const from = (y + FIELD_PAD) * FIELD_SIZE + FIELD_PAD;
    out.set(field.subarray(from, from + PRIOR_SIZE), y * PRIOR_SIZE);
  }
  return out;
}

/** A prior strength the Float32Array prior can hold: a number, and finite as a float32. No coercion. */
const isFiniteLogit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(Math.fround(value));

export type LassoOptions = Readonly<{
  rule?: FillRule;
  priorLogit?: number;
  rampPx?: number;
  pocketFraction?: number;
  maxNegatives?: number;
  minPixels?: number;
}>;

export type PromptPoint = Readonly<{ x: number; y: number; label: 0 | 1 }>;

export type Compiled = Readonly<{
  ok: true;
  /** The lasso in prior-grid coordinates. */
  polygon: Point[];
  /** Inside pixels of the prior grid. */
  mask: Uint8Array;
  /** Exact signed distance to the contour on the prior grid (negative inside). */
  phi: Float32Array;
  prior: Float32Array;
  /** Positive first, then the negatives by pocket size. In model space, at pixel centres. */
  points: PromptPoint[];
  /** The lasso's bounding box in model space. */
  box: Readonly<{ x0: number; y0: number; x1: number; y1: number }>;
  pockets: Pocket[];
  insidePixels: number;
}>;

export type CompileResult = Compiled | Readonly<{ ok: false; reason: Refusal }>;

/**
 * Compile a lasso drawn on a `width` by `height` document into prompts. Vertices are document coordinates and may
 * lie outside the image; the grid clips them.
 *
 * `priorLogit` must be a number whose float32 value is finite (the prior is a Float32Array, so 1e39 would become
 * Infinity there). Anything else (NaN, an infinity, null, a string, a bigint, an object) is refused with
 * `invalid-option` before the points are read, never compiled into a prior of NaN or infinite logits. Zero still
 * switches the prior off, and a finite negative value still inverts it, as before. `maskPrior` itself trusts its
 * `level`; this is the entry check.
 */
export function compileLasso(
  points: readonly Point[],
  width: number,
  height: number,
  options: LassoOptions = {}
): CompileResult {
  const {
    rule = 'nonzero',
    priorLogit = PRIOR_LOGIT,
    rampPx = PRIOR_RAMP_PX,
    pocketFraction = POCKET_FRACTION,
  } = options;
  const { maxNegatives = MAX_NEGATIVES, minPixels = MIN_LASSO_PIXELS } = options;
  if (!isFiniteLogit(priorLogit)) return { ok: false, reason: 'invalid-option' };
  const cleaned = cleanLasso(points);
  if (!cleaned.ok) return cleaned;
  const polygon = cleaned.polygon.map((p) => toModelSpace(p, width, height, PRIOR_SIZE));
  const box = bboxOf(polygon);
  if (box.x1 <= 0 || box.y1 <= 0 || box.x0 >= PRIOR_SIZE || box.y0 >= PRIOR_SIZE)
    return { ok: false, reason: 'outside-image' };
  const field = fillPolygon(
    polygon.map((p) => ({ x: p.x + FIELD_PAD, y: p.y + FIELD_PAD })),
    FIELD_SIZE,
    FIELD_SIZE,
    rule
  );
  const mask = cropField(field);
  let inside = 0;
  for (const m of mask) inside += m;
  if (inside === 0) return { ok: false, reason: 'degenerate' };
  if (inside < minPixels) return { ok: false, reason: 'tiny' };
  if (inside >= WHOLE_IMAGE_FRACTION * PRIOR_SIZE * PRIOR_SIZE) return { ok: false, reason: 'whole-image' };

  const phi = cropField(signedDistanceField(field, FIELD_SIZE, FIELD_SIZE, 0.5));
  const start = polygon[0]!;
  const pole = poleOfInaccessibility(mask, phi, PRIOR_SIZE, start);
  const pockets = pocketsByHull(polygon, mask, phi, PRIOR_SIZE, PRIOR_SIZE, pocketFraction, centreOf(pole, PRIOR_SIZE));
  const scale = MODEL_INPUT / PRIOR_SIZE;
  const toPrompt = (index: number, label: 0 | 1): PromptPoint => {
    const c = centreOf(index, PRIOR_SIZE);
    return { x: c.x * scale, y: c.y * scale, label };
  };
  const prompts: PromptPoint[] = [toPrompt(pole, 1)];
  for (const pocket of pockets.slice(0, maxNegatives)) prompts.push(toPrompt(pocket.pole, 0));
  return {
    ok: true,
    polygon,
    mask,
    phi,
    prior: maskPrior(phi, priorLogit, rampPx),
    points: prompts,
    box: {
      x0: Math.max(0, box.x0) * scale,
      y0: Math.max(0, box.y0) * scale,
      x1: Math.min(PRIOR_SIZE, box.x1) * scale,
      y1: Math.min(PRIOR_SIZE, box.y1) * scale,
    },
    pockets,
    insidePixels: inside,
  };
}

// ---------------------------------------------------------------------------------------------
// Laying the prompts out

export type Packed = Readonly<{
  /** `[x0, y0, x1, y1, ...]`, two values per slot. */
  coords: Float32Array;
  /** One label per slot: 0 negative, 1 positive, 2 and 3 the box corners, -1 pad. */
  labels: Int32Array;
  /** Slots that carry a prompt (the pad is not counted). */
  used: number;
  /** Prompts dropped because the slots ran out; the message to show the user, or null. */
  message: string | null;
}>;

export type PackOptions = Readonly<{
  slots?: number;
  /**
   * `official`: exactly the prompts, plus one pad point when there is no box (so the arrays can be one longer than
   * `slots`: the slots limit the prompts, not the pad). `static`: every slot, padded; the arrays are `slots` long.
   */
  mode?: 'official' | 'static';
}>;

/**
 * SAM 2's prompt layout. The box becomes two corner points, labels 2 and 3, and then no pad point is added. Without
 * a box the reference path appends exactly one pad point (label -1); a static-shape export pads every remaining
 * slot instead, which is the risk the brief names. The positive points are placed first (the order inside each label
 * is kept), so when the slots run out it is the last negatives that are dropped, with a message.
 */
export function packPrompts(
  points: readonly PromptPoint[],
  box: Compiled['box'] | null,
  options: PackOptions = {}
): Packed {
  const { slots = PROMPT_SLOTS, mode = 'official' } = options;
  if (!Number.isInteger(slots) || slots < 3)
    throw new RangeError('lasso-prompt: slots must be an integer of at least 3');
  const boxSlots = box ? 2 : 0;
  const kept = [...points].sort((a, b) => b.label - a.label).slice(0, Math.max(0, slots - boxSlots));
  const used = kept.length + boxSlots;
  const length = mode === 'static' ? slots : used + (box ? 0 : 1);
  const coords = new Float32Array(length * 2);
  const labels = new Int32Array(length).fill(-1);
  let at = 0;
  for (const p of kept) {
    coords[at * 2] = p.x;
    coords[at * 2 + 1] = p.y;
    labels[at++] = p.label;
  }
  if (box) {
    coords.set([box.x0, box.y0], at * 2);
    labels[at++] = 2;
    coords.set([box.x1, box.y1], at * 2);
    labels[at] = 3;
  }
  const wanted = points.length + boxSlots;
  const message =
    wanted > slots ? `${wanted - slots} of ${wanted} prompts did not fit in ${slots} slots and were dropped` : null;
  return { coords, labels, used, message };
}
