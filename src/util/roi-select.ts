/**
 * ROI re-encode geometry (PEWORK-157, PH-27-S03): where to crop, how coordinates and logits move between the
 * document, the whole-image pass and the crop, how the crop's mask is put back, and which crop embeddings to keep.
 * Pure functions and one small cache; nothing imports it yet and it runs no model. See docs/briefs/roi-select.md.
 *
 * WHY. The whole-image pass sees the document as a 1024 by 1024 square and answers on a 256 by 256 logit grid, so on a
 * 9504 by 6336 photo one logit texel is 37.1 by 24.75 document pixels and a small object gets tens of texels. A crop
 * around the object, resized to the same 1024 square, answers on the same grid over a much smaller area.
 *
 * THE CROP IS A SQUARE, because the model resizes anything to a square with no padding: a non-square crop would be
 * stretched. It is centred on the object and shifted inside the document when it would stick out; when the document is
 * smaller than the crop the crop shrinks to the short side (and the plan says so). Its corner and side are integers,
 * so the crop lies on the document's pixel grid: a round trip document to crop to document is exact, and a tiled
 * comparison has no half-pixel to disagree about.
 *
 * COORDINATES. A rectangle `r` of the document (the document itself is `{0, 0, W, H}`) maps to model space by
 * `x' = (x - r.x) / r.w * 1024`, `y' = (y - r.y) / r.h * 1024`. A logit texel `(i, j)` of a grid over `r` covers
 * `[i, i + 1) / 256 * r.w + r.x` and its centre is at `i + 1/2`.
 *
 * THE SEAM. The crop's mask is composited back only inside the crop, with the whole-image mask outside. A hard switch
 * would leave a step wherever the two disagree at the border, so the crop's weight rises smoothly over a band inside
 * the border. A crop side that lies ON the document border is not a seam (the whole-image pass has nothing beyond it)
 * and gets no band there.
 *
 * WHAT IT CANNOT SAY. Whether the crop is worth its extra encoder run, what the real boundary gain is, how big an
 * embedding is: the +18 percent and 1.2 px numbers of the spec are hypotheses, and every threshold below that is not
 * the spec's own is a choice that a corpus run must confirm.
 */

/** The square a SAM 2 style model resizes every image to. */
export const MODEL_INPUT = 1024;
/** Side of the logit grid (a quarter of the model input). */
export const GRID = 256;
/** The crop is tried when the object's long side is under this share of the document's long side. */
export const ROI_TRIGGER_FRACTION = 0.42;
/** Context kept around the object, per side, as a share of the object's long side. */
export const ROI_MARGIN_FRACTION = 0.25;
/** No crop is smaller than this many document pixels. */
export const ROI_MIN_SIDE = 512;
/** The crop must resolve at least this many times finer than the whole-image pass on both axes. */
export const ROI_MIN_GAIN = 1.5;
/** Embeddings kept. */
export const ROI_CACHE_ENTRIES = 2;
/** The seam band is this share of the crop side. */
export const SEAM_BAND_FRACTION = 1 / 8;

export type Point = Readonly<{ x: number; y: number }>;
export type Size = Readonly<{ width: number; height: number }>;
export type Rect = Readonly<{ x: number; y: number; w: number; h: number }>;

const isPositive = (n: number): boolean => Number.isFinite(n) && n > 0;
const validRect = (r: Rect): boolean =>
  Number.isFinite(r.x) && Number.isFinite(r.y) && isPositive(r.w) && isPositive(r.h);
const validSize = (s: Size): boolean => isPositive(s.width) && isPositive(s.height);

// ---------------------------------------------------------------------------------------------
// Coordinates

/** A document point to the model space of `rect` (the document is `{0, 0, W, H}`). */
export function toModel(p: Point, rect: Rect): Point {
  return { x: ((p.x - rect.x) / rect.w) * MODEL_INPUT, y: ((p.y - rect.y) / rect.h) * MODEL_INPUT };
}

/** The inverse of `toModel`. */
export function fromModel(p: Point, rect: Rect): Point {
  return { x: rect.x + (p.x / MODEL_INPUT) * rect.w, y: rect.y + (p.y / MODEL_INPUT) * rect.h };
}

export type Labelled = Readonly<{ x: number; y: number; label: number }>;

/**
 * Prompts given in the model space of the whole document, moved to the model space of the crop. A prompt outside the
 * crop (a negative point in a far corner) cannot be given to the crop's encoder and is dropped and counted; a prompt
 * on the crop's border is kept.
 */
export function promptsToRoi(
  prompts: readonly Labelled[],
  doc: Size,
  roi: Rect
): { kept: Labelled[]; dropped: number } {
  const whole: Rect = { x: 0, y: 0, w: doc.width, h: doc.height };
  const kept: Labelled[] = [];
  for (const p of prompts) {
    const d = fromModel(p, whole);
    const q = toModel(d, roi);
    if (q.x >= 0 && q.x <= MODEL_INPUT && q.y >= 0 && q.y <= MODEL_INPUT) kept.push({ x: q.x, y: q.y, label: p.label });
  }
  return { kept, dropped: prompts.length - kept.length };
}

// ---------------------------------------------------------------------------------------------
// The crop

export type RoiRefusal =
  'invalid-object' | 'invalid-document' | 'invalid-options' | 'not-small' | 'too-large' | 'no-gain';

export type RoiPlan =
  | Readonly<{
      ok: true;
      /** A square of whole document pixels, inside the document. */
      roi: Rect;
      /** `none`, moved to stay inside the document (`shifted`), or made smaller than wanted (`shrunk`). */
      fit: 'none' | 'shifted' | 'shrunk';
      /** Document pixels per logit texel, whole pass and crop, per axis, and the ratio (the smaller of the two axes). */
      texel: Readonly<{ whole: Point; roi: number }>;
      gain: number;
    }>
  | Readonly<{ ok: false; reason: RoiRefusal }>;

/**
 * Tuning of `planRoi`. An omitted or `undefined` value means the default; anything else must be in its domain, or the
 * plan is refused as `invalid-options` (a NaN used to slip through every comparison and come out as a crop of NaN, a
 * fractional size or a plan the default refuses).
 */
export type RoiOptions = Readonly<{
  /** Finite and above 0: the share of the document's long side under which an object is small. */
  triggerFraction?: number;
  /** Finite and at least 0 (0 is a crop with no context): the margin per side, as a share of the object's long side. */
  marginFraction?: number;
  /** A whole number of pixels, at least 1: no crop is smaller. */
  minSide?: number;
  /** Finite and above 0: the least finer resolution the crop must give on both axes. */
  minGain?: number;
}>;

// Judged after the defaults are applied, so `undefined` (the default) never gets here. `Number.isFinite` and
// `Number.isInteger` do not coerce, so a string, null, boolean or bigint fails them too.
const validOptions = (o: Required<RoiOptions>): boolean =>
  isPositive(o.triggerFraction) &&
  Number.isFinite(o.marginFraction) &&
  o.marginFraction >= 0 &&
  Number.isInteger(o.minSide) &&
  o.minSide >= 1 &&
  isPositive(o.minGain);

/** The object's box clipped to the document, or null when nothing of it is inside. */
function clipToDocument(object: Rect, doc: Size): Rect | null {
  const x0 = Math.max(0, object.x);
  const y0 = Math.max(0, object.y);
  const x1 = Math.min(doc.width, object.x + object.w);
  const y1 = Math.min(doc.height, object.y + object.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** True when the object is small enough, against the document's long side, for a crop to be tried. */
export function isSmallObject(object: Rect, doc: Size, triggerFraction = ROI_TRIGGER_FRACTION): boolean {
  if (!validSize(doc)) return false;
  // The same box `planRoi` measures: the part of the object that is on the document. A box that is not finite or has
  // no area clips to nothing (every comparison with NaN is false), so it needs no check of its own.
  const box = clipToDocument(object, doc);
  if (box === null) return false;
  return Math.max(box.w, box.h) < triggerFraction * Math.max(doc.width, doc.height);
}

/**
 * The crop for an object box. Side: the object's long side plus the margin on both sides, at least `minSide`, at most
 * the document's short side, rounded up to a whole pixel. Centre: the object's, rounded, then shifted inside the
 * document. Refused when the object or the document is not valid, when a tuning value is outside its domain (see
 * `RoiOptions`; +Infinity is refused like NaN, use a large finite number), when the object is not small, does not fit
 * in the crop, or the crop would resolve too little finer than the whole pass.
 */
export function planRoi(object: Rect, doc: Size, options: RoiOptions = {}): RoiPlan {
  const {
    triggerFraction = ROI_TRIGGER_FRACTION,
    marginFraction = ROI_MARGIN_FRACTION,
    minSide = ROI_MIN_SIDE,
    minGain = ROI_MIN_GAIN,
  } = options;
  if (!validRect(object)) return { ok: false, reason: 'invalid-object' };
  if (!validSize(doc)) return { ok: false, reason: 'invalid-document' };
  const box = clipToDocument(object, doc);
  if (box === null) return { ok: false, reason: 'invalid-object' };
  // After the object and the document, so a refusal that already existed for them keeps its reason, and before any
  // value is derived from the tuning.
  // The values read above, not `options` again: a getter must not pass the check with one value and be used with another.
  if (!validOptions({ triggerFraction, marginFraction, minSide, minGain }))
    return { ok: false, reason: 'invalid-options' };
  const long = Math.max(box.w, box.h);
  if (!(long < triggerFraction * Math.max(doc.width, doc.height))) return { ok: false, reason: 'not-small' };

  const wanted = Math.max(minSide, Math.ceil(long * (1 + 2 * marginFraction)));
  const shortSide = Math.floor(Math.min(doc.width, doc.height));
  const side = Math.min(wanted, shortSide);
  if (side < long) return { ok: false, reason: 'too-large' };
  const centreX = box.x + box.w / 2;
  const centreY = box.y + box.h / 2;
  const x = Math.min(Math.max(0, Math.round(centreX - side / 2)), Math.floor(doc.width) - side);
  const y = Math.min(Math.max(0, Math.round(centreY - side / 2)), Math.floor(doc.height) - side);
  const roi: Rect = { x, y, w: side, h: side };
  const moved = x !== Math.round(centreX - side / 2) || y !== Math.round(centreY - side / 2);
  const fit = side < wanted ? 'shrunk' : moved ? 'shifted' : 'none';
  const whole = { x: doc.width / GRID, y: doc.height / GRID };
  const texel = side / GRID;
  const gain = Math.min(whole.x / texel, whole.y / texel);
  if (gain < minGain) return { ok: false, reason: 'no-gain' };
  return { ok: true, roi, fit, texel: { whole, roi: texel }, gain };
}

/** The resolution band of a crop, because admission is judged per crop size, not for crops in general. */
export function roiBand(side: number): 'up-to-512' | 'up-to-768' | 'up-to-1024' | 'over-1024' {
  if (side <= 512) return 'up-to-512';
  if (side <= 768) return 'up-to-768';
  if (side <= 1024) return 'up-to-1024';
  return 'over-1024';
}

// ---------------------------------------------------------------------------------------------
// Logits

/**
 * The whole-image logit grid (`GRID` by `GRID`, covering the document) resampled onto a grid over the crop: the
 * `mask_input` of the crop pass. Bilinear between texel centres, clamped at the edge of the grid.
 */
export function warpLogits(whole: ArrayLike<number>, doc: Size, roi: Rect): Float32Array {
  if (whole.length !== GRID * GRID) throw new RangeError(`roi-select: the whole-image grid must be ${GRID} by ${GRID}`);
  const out = new Float32Array(GRID * GRID);
  const at = (i: number, j: number): number =>
    whole[Math.min(GRID - 1, Math.max(0, j)) * GRID + Math.min(GRID - 1, Math.max(0, i))]!;
  for (let j = 0; j < GRID; j++) {
    const gy = ((roi.y + ((j + 0.5) / GRID) * roi.h) / doc.height) * GRID - 0.5;
    const j0 = Math.floor(gy);
    const fy = gy - j0;
    for (let i = 0; i < GRID; i++) {
      const gx = ((roi.x + ((i + 0.5) / GRID) * roi.w) / doc.width) * GRID - 0.5;
      const i0 = Math.floor(gx);
      const fx = gx - i0;
      const top = at(i0, j0) * (1 - fx) + at(i0 + 1, j0) * fx;
      const bottom = at(i0, j0 + 1) * (1 - fx) + at(i0 + 1, j0 + 1) * fx;
      out[j * GRID + i] = top * (1 - fy) + bottom * fy;
    }
  }
  return out;
}

/** The band, in document pixels, over which the crop fades in. */
export function seamBand(roi: Rect, fraction = SEAM_BAND_FRACTION): number {
  return Math.min(roi.w, roi.h) * fraction;
}

/**
 * The crop's weight at the centre of document pixel `(x, y)`: 0 outside the crop and on a seam, rising linearly to 1
 * over `band` pixels inside it, measured from each crop side that is not on the document's border; 1 everywhere when
 * all four sides are on the border. Smooth in `x` and `y`, so a blend of two masks has no step.
 */
export function seamWeight(x: number, y: number, roi: Rect, doc: Size, band: number = seamBand(roi)): number {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const left = cx - roi.x;
  const right = roi.x + roi.w - cx;
  const top = cy - roi.y;
  const bottom = roi.y + roi.h - cy;
  if (left < 0 || right < 0 || top < 0 || bottom < 0) return 0;
  const edges: number[] = [];
  if (roi.x > 0) edges.push(left);
  if (roi.x + roi.w < doc.width) edges.push(right);
  if (roi.y > 0) edges.push(top);
  if (roi.y + roi.h < doc.height) edges.push(bottom);
  // No side that is not on the border: Math.min of nothing is Infinity, a weight of 1. A band of 0 is the hard switch
  // (a pixel whose centre lies exactly on a crop side, possible when the crop corner is not a whole pixel, is inside).
  const d = Math.min(...edges);
  return band > 0 ? Math.min(1, d / band) : 1;
}

/** `whole * (1 - weight) + crop * weight`. */
export const blendLogit = (whole: number, crop: number, weight: number): number => whole * (1 - weight) + crop * weight;

// ---------------------------------------------------------------------------------------------
// Embeddings

export type RoiKey = Readonly<{ revision: number; roi: Rect; model: string }>;

const keyText = (k: RoiKey): string => `${k.model}|${k.revision}|${k.roi.x},${k.roi.y},${k.roi.w},${k.roi.h}`;

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The last `capacity` crop embeddings, least recently used out first, with an optional byte budget. The cache never
 * disposes anything itself: what it evicts or drops is handed back so the owner can free it (a GPU buffer is not
 * garbage collected).
 *
 * KEY. Composite revision, crop rectangle and model hash. An edit makes a new revision; `advance` carries the entries
 * the edit did not touch over to it and drops those it overlaps, so an edit elsewhere in the document does not cost
 * the embeddings. An edit of unknown extent (`null`) drops everything.
 */
export class RoiEmbeddingCache<T> {
  readonly capacity: number;
  readonly maxBytes: number;
  private entries: { key: RoiKey; value: T; bytes: number }[] = [];

  constructor(capacity = ROI_CACHE_ENTRIES, maxBytes = Infinity) {
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new RangeError('roi-select: capacity must be a positive integer');
    this.capacity = capacity;
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.entries.length;
  }

  get bytes(): number {
    return this.entries.reduce((sum, e) => sum + e.bytes, 0);
  }

  /** Keys, most recently used first. */
  keys(): RoiKey[] {
    return this.entries.map((e) => e.key);
  }

  /** The value for a key, which becomes the most recently used; undefined when absent. */
  get(key: RoiKey): T | undefined {
    const text = keyText(key);
    const at = this.entries.findIndex((e) => keyText(e.key) === text);
    if (at < 0) return undefined;
    const [entry] = this.entries.splice(at, 1);
    this.entries.unshift(entry!);
    return entry!.value;
  }

  /**
   * Store a value (replacing the same key). Returns what had to leave to make room, oldest last, and whether the new
   * entry is kept: an entry larger than the byte budget on its own is refused and returned in `evicted`.
   */
  put(key: RoiKey, value: T, bytes = 0): { stored: boolean; evicted: T[] } {
    const evicted: T[] = [];
    const text = keyText(key);
    const same = this.entries.findIndex((e) => keyText(e.key) === text);
    if (bytes > this.maxBytes) {
      // Refused: the cache stays as it was, except that an entry holding this very value goes, because the value is
      // handed back to be freed.
      if (same >= 0 && this.entries[same]!.value === value) this.entries.splice(same, 1);
      return { stored: false, evicted: [value] };
    }
    if (same >= 0) {
      const old = this.entries.splice(same, 1)[0]!.value;
      if (old !== value) evicted.push(old);
    }
    this.entries.unshift({ key, value, bytes });
    while (this.entries.length > this.capacity || this.bytes > this.maxBytes) evicted.push(this.entries.pop()!.value);
    return { stored: true, evicted };
  }

  /** A new composite revision after an edit of `edited` (null: unknown extent). Returns the dropped values. */
  advance(revision: number, edited: Rect | null): T[] {
    const dropped: T[] = [];
    const kept: typeof this.entries = [];
    for (const e of this.entries) {
      if (edited === null || overlaps(e.key.roi, edited)) dropped.push(e.value);
      else kept.push({ ...e, key: { ...e.key, revision } });
    }
    this.entries = kept;
    return dropped;
  }

  /** Empty the cache, returning every value. */
  clear(): T[] {
    const all = this.entries.map((e) => e.value);
    this.entries = [];
    return all;
  }
}

/**
 * A cached crop that can serve `object` without a new encoder run: the exact crop the plan asks for, or any cached crop
 * (same revision and model) that holds the object with at least half the planned margin all round and is not more than
 * a quarter larger than the planned side. Clicks inside one object move its mask box a little between passes, and the
 * exact rectangle would then miss every time.
 */
export function findReusable(
  cached: readonly RoiKey[],
  object: Rect,
  doc: Size,
  revision: number,
  model: string,
  options: RoiOptions = {}
): RoiKey | null {
  const plan = planRoi(object, doc, options);
  const box = clipToDocument(object, doc);
  if (!plan.ok || box === null) return null;
  const marginFraction = options.marginFraction ?? ROI_MARGIN_FRACTION;
  const long = Math.max(box.w, box.h);
  const need = (marginFraction * long) / 2;
  const current = cached.filter((k) => k.revision === revision && k.model === model);
  const exact = current.find(
    (k) => k.roi.x === plan.roi.x && k.roi.y === plan.roi.y && k.roi.w === plan.roi.w && k.roi.h === plan.roi.h
  );
  if (exact) return exact;
  for (const k of current) {
    const r = k.roi;
    // A side of the crop on the document's border has nothing beyond it to ask for.
    const holds =
      (r.x === 0 || box.x - need >= r.x) &&
      (r.y === 0 || box.y - need >= r.y) &&
      (r.x + r.w >= doc.width || box.x + box.w + need <= r.x + r.w) &&
      (r.y + r.h >= doc.height || box.y + box.h + need <= r.y + r.h);
    if (holds && Math.max(r.w, r.h) <= plan.roi.w * 1.25) return k;
  }
  return null;
}
