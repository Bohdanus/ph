/**
 * Hover candidate atlas (PEWORK-156, PH-27-S02): from the logits of a grid of point prompts to a small set of object
 * candidates and a hit map, so the Object Selection tool can highlight the object under the cursor without running
 * the model on pointermove. Pure functions, one small state machine, no model: nothing imports it yet. See
 * docs/briefs/hover-atlas.md.
 *
 * THE PIPELINE, in the order the data flows.
 * 1. `gridPoints`: a fixed grid of prompts at cell centres, row-major (the order of the reference automatic mask
 *    generator, so a result is comparable to it).
 * 2. `analyse`, per proposal (one of up to three masks the decoder gives for a point): the predicted-IoU filter
 *    (strictly above the threshold), the stability filter (at least the threshold) and a minimum area. The stability
 *    score is the reference one: the share of the mask at logit > threshold + offset in the mask at logit >
 *    threshold - offset, both counted on the 256 by 256 grid. What survives is packed to a `packSide` square bitmask
 *    (64 by 64 is 512 bytes) and the logits are dropped at once, so a batch never keeps more than its own logits.
 * 3. `assemble`: greedy suppression by overlap of the bitmasks (best predicted IoU first, ties by point and mask index,
 *    so the result does not depend on the order batches arrived in), a cap on the count, the parent links by
 *    containment, and the hit map.
 * 4. `hitAt`: a document point to the smallest and the next larger candidate under it, by one array read.
 *
 * DETERMINISM. Every ordering has an explicit tie-break on integers and every comparison is an integer count or one
 * correctly-rounded division, so the same proposals give the same atlas on every run and in any arrival order.
 *
 * WHAT IT IS NOT. A bitmask of 64 by 64 cells is a hint for a highlight and a hit test, never an object boundary: the
 * click commit reruns the decoder for the candidate's point and mask index and takes the full logits (the candidate
 * carries both), never the hit map. The parent link is geometric containment, not part-of-object semantics.
 *
 * COORDINATES. The model resizes the whole document to a square without padding, so grid cell `i` of any of the
 * square grids here covers `[i, i + 1) / side` of the document in each axis separately: on a 9504 by 6336 document one
 * 512 hit texel is 18.56 by 12.375 document pixels.
 */

/** The square a SAM 2 style model resizes every image to. */
export const MODEL_INPUT = 1024;
/** Side of the decoder's logit grid. */
export const LOGIT_GRID = 256;
/** Prompts per side (the spec's 12 by 12 to 16 by 16, to be calibrated; the reference default is 32). */
export const GRID_SIDE = 12;
/** Prompts per decoder micro-batch. */
export const BATCH_SIZE = 32;
/** Masks the decoder returns per point with multimask output. */
export const MASKS_PER_POINT = 3;
/** Keep a proposal when its predicted IoU is strictly above this (the reference default is 0.8). */
export const IOU_THRESHOLD = 0.8;
/** Keep a proposal when its stability score is at least this (the spec's 0.88; the reference default is 0.95). */
export const STABILITY_THRESHOLD = 0.88;
/** Logit offset of the stability score. */
export const STABILITY_OFFSET = 1;
/** Logit above which a texel belongs to the mask. */
export const MASK_THRESHOLD = 0;
/** A candidate is dropped when its overlap with a better kept one is strictly above this. */
export const SUPPRESS_IOU = 0.72;
/** A candidate's parent holds at least this share of it. */
export const PARENT_CONTAINMENT = 0.85;
/** Side of a candidate's bitmask. */
export const PACK_SIDE = 64;
/** Side of the hit map. */
export const HIT_SIDE = 512;
/** Candidates kept (ids are 16 bit, 0 is none). */
export const MAX_CANDIDATES = 64;
/** A candidate covers at least this many bitmask cells. */
export const MIN_CELLS = 1;

const PACK_SIDES: readonly number[] = [32, 64, 128, 256];

export type Point = Readonly<{ x: number; y: number }>;
export type Size = Readonly<{ width: number; height: number }>;

/** One mask the decoder returned: which prompt, which of its masks, its predicted IoU, and its 256 by 256 logits. */
export type Proposal = Readonly<{ point: number; mask: number; iou: number; logits: Float32Array }>;

export type AtlasOptions = Readonly<{
  gridSide?: number;
  batchSize?: number;
  iouThreshold?: number;
  stabilityThreshold?: number;
  stabilityOffset?: number;
  maskThreshold?: number;
  suppressIou?: number;
  parentContainment?: number;
  packSide?: number;
  hitSide?: number;
  maxCandidates?: number;
  minCells?: number;
}>;

export type ResolvedOptions = Readonly<Required<AtlasOptions>>;

export type CellBox = Readonly<{ x0: number; y0: number; x1: number; y1: number }>;

/** A proposal that passed the filters, reduced to what the rest needs. */
export type Analysed = Readonly<{
  point: number;
  mask: number;
  iou: number;
  stability: number;
  /** Cells set in `bits`. */
  area: number;
  /** Cell bounds, `x1` and `y1` exclusive. */
  box: CellBox;
  bits: Uint32Array;
}>;

/** Why proposals were dropped, for calibration. */
export type Rejected = Readonly<{
  iou: number;
  stability: number;
  area: number;
  suppressed: number;
  capped: number;
}>;

export type Candidate = Readonly<{
  /** 1-based, in the order of suppression (best first); 0 means none in the hit map. */
  id: number;
  point: number;
  mask: number;
  iou: number;
  stability: number;
  area: number;
  box: CellBox;
  bits: Uint32Array;
  /** The smallest larger candidate that holds at least `parentContainment` of this one, or 0. */
  parent: number;
}>;

export type Atlas = Readonly<{
  options: ResolvedOptions;
  candidates: readonly Candidate[];
  /** Interleaved per texel, row-major: the smallest candidate covering it, then the next larger one (ids, 0 none). */
  hit: Uint16Array;
  hitSide: number;
  packSide: number;
  rejected: Rejected;
}>;

// ---------------------------------------------------------------------------------------------
// Options

function resolve(options: AtlasOptions = {}): ResolvedOptions {
  const o: ResolvedOptions = {
    gridSide: options.gridSide ?? GRID_SIDE,
    batchSize: options.batchSize ?? BATCH_SIZE,
    iouThreshold: options.iouThreshold ?? IOU_THRESHOLD,
    stabilityThreshold: options.stabilityThreshold ?? STABILITY_THRESHOLD,
    stabilityOffset: options.stabilityOffset ?? STABILITY_OFFSET,
    maskThreshold: options.maskThreshold ?? MASK_THRESHOLD,
    suppressIou: options.suppressIou ?? SUPPRESS_IOU,
    parentContainment: options.parentContainment ?? PARENT_CONTAINMENT,
    packSide: options.packSide ?? PACK_SIDE,
    hitSide: options.hitSide ?? HIT_SIDE,
    maxCandidates: options.maxCandidates ?? MAX_CANDIDATES,
    minCells: options.minCells ?? MIN_CELLS,
  };
  const integer = (name: string, v: number, lo: number, hi: number): void => {
    if (!Number.isInteger(v) || v < lo || v > hi) throw new RangeError(`${name} must be an integer in [${lo}, ${hi}]`);
  };
  const finite = (name: string, v: number): void => {
    if (!Number.isFinite(v)) throw new RangeError(`${name} must be finite`);
  };
  integer('gridSide', o.gridSide, 1, 64);
  integer('batchSize', o.batchSize, 1, 4096);
  integer('maxCandidates', o.maxCandidates, 1, 65535);
  integer('minCells', o.minCells, 1, 1 << 20);
  if (!PACK_SIDES.includes(o.packSide)) throw new RangeError(`packSide must be one of ${PACK_SIDES.join(', ')}`);
  integer('hitSide', o.hitSide, 1, 4096);
  if (o.hitSide % o.packSide !== 0) throw new RangeError('hitSide must be a multiple of packSide');
  for (const name of ['iouThreshold', 'stabilityThreshold', 'suppressIou', 'parentContainment'] as const) {
    finite(name, o[name]);
  }
  finite('stabilityOffset', o.stabilityOffset);
  finite('maskThreshold', o.maskThreshold);
  return o;
}

// ---------------------------------------------------------------------------------------------
// Grid

/** The prompt points in model space, at cell centres, row-major (`x` fastest), as the reference generator does. */
export function gridPoints(side: number = GRID_SIDE): Point[] {
  if (!Number.isInteger(side) || side < 1) throw new RangeError('side must be a positive integer');
  const out: Point[] = [];
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++)
      out.push({ x: ((i + 0.5) / side) * MODEL_INPUT, y: ((j + 0.5) / side) * MODEL_INPUT });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// One proposal

/**
 * The reference stability score: texels above `threshold + offset` over texels above `threshold - offset`. The counts
 * are returned too, because they are integers. A mask with nothing above the lower cut scores 0.
 */
export function stabilityScore(
  logits: Float32Array,
  threshold: number = MASK_THRESHOLD,
  offset: number = STABILITY_OFFSET
): { inner: number; outer: number; score: number } {
  const hi = threshold + offset;
  const lo = threshold - offset;
  let inner = 0;
  let outer = 0;
  for (let i = 0; i < logits.length; i++) {
    const v = logits[i]!;
    if (v > lo) {
      outer++;
      if (v > hi) inner++;
    }
  }
  return { inner, outer, score: outer === 0 ? 0 : inner / outer };
}

/**
 * The logits as a `packSide` square bitmask, row-major, 32 cells per word (bit `i` of word `w` is cell `32 w + i` of
 * its row-major order). A cell is set when MORE than half of the texels it covers are above the threshold, so a
 * tie is unset. `packSide` must divide 256 and be a multiple of 32.
 */
export function packMask(
  logits: Float32Array,
  packSide: number = PACK_SIDE,
  threshold: number = MASK_THRESHOLD
): Uint32Array {
  if (!PACK_SIDES.includes(packSide)) throw new RangeError(`packSide must be one of ${PACK_SIDES.join(', ')}`);
  if (logits.length !== LOGIT_GRID * LOGIT_GRID) throw new RangeError('logits must be 256 by 256');
  const f = LOGIT_GRID / packSide;
  const need = (f * f) >> 1;
  const bits = new Uint32Array((packSide * packSide) >> 5);
  for (let cy = 0; cy < packSide; cy++) {
    for (let cx = 0; cx < packSide; cx++) {
      let count = 0;
      for (let dy = 0; dy < f; dy++) {
        const row = (cy * f + dy) * LOGIT_GRID + cx * f;
        for (let dx = 0; dx < f; dx++) if (logits[row + dx]! > threshold) count++;
      }
      if (count > need) {
        const cell = cy * packSide + cx;
        bits[cell >> 5] = (bits[cell >> 5]! | (1 << (cell & 31))) >>> 0;
      }
    }
  }
  return bits;
}

/** Set bits of a 32-bit pattern, given as an unsigned or a signed number (the arithmetic is the same modulo 2^32). */
export function popcount32(v: number): number {
  let x = v;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

export function cellCount(bits: Uint32Array): number {
  let n = 0;
  for (let i = 0; i < bits.length; i++) n += popcount32(bits[i]!);
  return n;
}

/** Cells set in both masks. They must be the same size. */
export function intersectionCount(a: Uint32Array, b: Uint32Array): number {
  if (a.length !== b.length) throw new RangeError('masks of different sizes');
  let n = 0;
  for (let i = 0; i < a.length; i++) n += popcount32(a[i]! & b[i]!);
  return n;
}

export function bitAt(bits: Uint32Array, packSide: number, x: number, y: number): boolean {
  const cell = y * packSide + x;
  return ((bits[cell >> 5]! >>> (cell & 31)) & 1) === 1;
}

/** Cell bounds of a mask that has at least one cell set (an empty one gives the empty box at the far corner). */
function boxOf(bits: Uint32Array, packSide: number): CellBox {
  let x0 = packSide;
  let y0 = packSide;
  let x1 = 0;
  let y1 = 0;
  const wordsPerRow = packSide >> 5;
  for (let y = 0; y < packSide; y++) {
    for (let w = 0; w < wordsPerRow; w++) {
      const v = bits[y * wordsPerRow + w]!;
      if (v === 0) continue;
      const lo = w * 32 + (31 - Math.clz32(v & -v));
      const hi = w * 32 + (31 - Math.clz32(v)) + 1;
      if (lo < x0) x0 = lo;
      if (hi > x1) x1 = hi;
      if (y < y0) y0 = y;
      y1 = y + 1;
    }
  }
  return { x0, y0, x1, y1 };
}

function checkProposal(p: Proposal, o: ResolvedOptions): void {
  if (!Number.isInteger(p.point) || p.point < 0 || p.point >= o.gridSide * o.gridSide) {
    throw new RangeError('proposal point is not a prompt of the grid');
  }
  if (!Number.isInteger(p.mask) || p.mask < 0 || p.mask >= MASKS_PER_POINT) throw new RangeError('proposal mask index');
  if (!Number.isFinite(p.iou)) throw new RangeError('proposal iou must be finite');
  if (p.logits.length !== LOGIT_GRID * LOGIT_GRID) throw new RangeError('logits must be 256 by 256');
}

/**
 * Filters one proposal and reduces it. Returns the reason when it is dropped. The order of the checks is the
 * reference one (IoU, then stability), then the area.
 */
export function analyse(
  proposal: Proposal,
  options?: AtlasOptions
): { ok: true; value: Analysed } | { ok: false; reason: 'iou' | 'stability' | 'area' } {
  const o = resolve(options);
  checkProposal(proposal, o);
  if (!(proposal.iou > o.iouThreshold)) return { ok: false, reason: 'iou' };
  const s = stabilityScore(proposal.logits, o.maskThreshold, o.stabilityOffset);
  if (!(s.score >= o.stabilityThreshold)) return { ok: false, reason: 'stability' };
  const bits = packMask(proposal.logits, o.packSide, o.maskThreshold);
  const area = cellCount(bits);
  if (area < o.minCells) return { ok: false, reason: 'area' };
  const box = boxOf(bits, o.packSide);
  return {
    ok: true,
    value: { point: proposal.point, mask: proposal.mask, iou: proposal.iou, stability: s.score, area, box, bits },
  };
}

// ---------------------------------------------------------------------------------------------
// The atlas

const EMPTY: Rejected = { iou: 0, stability: 0, area: 0, suppressed: 0, capped: 0 };

/** The overlap rule by counting every word: IoU of the two bitmasks strictly above the threshold. */
export function overlapsTooMuchExact(a: Analysed, b: Analysed, threshold: number): boolean {
  const inter = intersectionCount(a.bits, b.bits);
  return inter / (a.area + b.area - inter) > threshold;
}

/**
 * The same answer, usually without counting. Exact, not approximate: the IoU is 0 for disjoint boxes and at most
 * min(area) / max(area) otherwise, and a correctly rounded division keeps that order, so neither skip can change a
 * result.
 */
export function overlapsTooMuch(a: Analysed, b: Analysed, threshold: number): boolean {
  if (a.box.x1 <= b.box.x0 || b.box.x1 <= a.box.x0 || a.box.y1 <= b.box.y0 || b.box.y1 <= a.box.y0) return false;
  if (Math.min(a.area, b.area) / Math.max(a.area, b.area) <= threshold) return false;
  return overlapsTooMuchExact(a, b, threshold);
}

/** The canonical order: best predicted IoU first, then the lower point, then the lower mask index. */
function canonical(a: Analysed, b: Analysed): number {
  return b.iou - a.iou || a.point - b.point || a.mask - b.mask;
}

/**
 * Suppression, parents and the hit map, from the analysed survivors of every batch. The input order does not matter.
 * `rejected` is what the analysis already dropped; suppression and the cap are added to it.
 */
export function assemble(analysed: readonly Analysed[], rejected: Rejected = EMPTY, options?: AtlasOptions): Atlas {
  const o = resolve(options);
  const sorted = [...analysed].sort(canonical);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.point === sorted[i - 1]!.point && sorted[i]!.mask === sorted[i - 1]!.mask) {
      throw new RangeError('two proposals for the same point and mask');
    }
  }
  const kept: Analysed[] = [];
  let suppressed = 0;
  let capped = 0;
  for (const a of sorted) {
    if (kept.some((k) => overlapsTooMuch(a, k, o.suppressIou))) suppressed++;
    else if (kept.length >= o.maxCandidates) capped++;
    else kept.push(a);
  }

  const candidates: Candidate[] = kept.map((a, i) => ({ ...a, id: i + 1, parent: 0 }));
  const withParents = candidates.map((c) => {
    let parent = 0;
    let parentArea = Infinity;
    for (const b of candidates) {
      if (b.area <= c.area || b.area >= parentArea) continue;
      // Containment: the share of this candidate that the other holds. Up to 15 percent may stick out, so the boxes
      // need not nest and only the count decides.
      if (intersectionCount(c.bits, b.bits) / c.area >= o.parentContainment) {
        parent = b.id;
        parentArea = b.area;
      }
    }
    return { ...c, parent };
  });

  return {
    options: o,
    candidates: withParents,
    hit: buildHitMap(withParents, o),
    hitSide: o.hitSide,
    packSide: o.packSide,
    rejected: { ...rejected, suppressed: rejected.suppressed + suppressed, capped: rejected.capped + capped },
  };
}

/**
 * Candidates are painted largest first, so the last one to cover a texel is the smallest (channel 0) and the one
 * before it the next larger (channel 1). Equal areas: the lower id is painted last, so it is the smaller.
 */
function buildHitMap(candidates: readonly Candidate[], o: ResolvedOptions): Uint16Array {
  const side = o.hitSide;
  const f = side / o.packSide;
  const hit = new Uint16Array(side * side * 2);
  const order = [...candidates].sort((a, b) => b.area - a.area || b.id - a.id);
  for (const c of order) {
    for (let cy = c.box.y0; cy < c.box.y1; cy++) {
      for (let cx = c.box.x0; cx < c.box.x1; cx++) {
        if (!bitAt(c.bits, o.packSide, cx, cy)) continue;
        for (let dy = 0; dy < f; dy++) {
          let at = ((cy * f + dy) * side + cx * f) * 2;
          for (let dx = 0; dx < f; dx++) {
            hit[at + 1] = hit[at]!;
            hit[at] = c.id;
            at += 2;
          }
        }
      }
    }
  }
  return hit;
}

/** Everything in one call: analyse every proposal, then assemble. */
export function buildAtlas(proposals: readonly Proposal[], options?: AtlasOptions): Atlas {
  const o = resolve(options);
  const analysed: Analysed[] = [];
  const rejected = { iou: 0, stability: 0, area: 0, suppressed: 0, capped: 0 };
  for (const p of proposals) {
    const r = analyse(p, o);
    if (r.ok) analysed.push(r.value);
    else rejected[r.reason]++;
  }
  return assemble(analysed, rejected, o);
}

// ---------------------------------------------------------------------------------------------
// Lookup

/** Size in document pixels of one hit texel. */
export function texelSize(doc: Size, hitSide: number = HIT_SIDE): Size {
  return { width: doc.width / hitSide, height: doc.height / hitSide };
}

/**
 * The candidates under a document point: `smallest` and the `larger` one, as ids (0 is none). A point outside the
 * document, or a document that is not a size, finds nothing.
 */
export function hitAt(atlas: Atlas, x: number, y: number, doc: Size): { smallest: number; larger: number } {
  const none = { smallest: 0, larger: 0 };
  if (!Number.isFinite(doc.width) || !Number.isFinite(doc.height)) return none;
  // These also reject a document without area and a NaN anywhere: every comparison with NaN is false.
  if (!(x >= 0 && y >= 0 && x < doc.width && y < doc.height)) return none;
  const side = atlas.hitSide;
  // No clamp is needed: for x < width the quotient is below 1 by at least half a unit in the last place, and so is the
  // product with `side` below `side`, so the index stays inside the map (a test pins the largest x under the width).
  const tx = Math.floor((x / doc.width) * side);
  const ty = Math.floor((y / doc.height) * side);
  const at = (ty * side + tx) * 2;
  return { smallest: atlas.hit[at]!, larger: atlas.hit[at + 1]! };
}

/** The candidate with this id, or null. */
export function candidateOf(atlas: Atlas, id: number): Candidate | null {
  return id >= 1 && id <= atlas.candidates.length ? atlas.candidates[id - 1]! : null;
}

/** The ids from a candidate to its outermost ancestor, the candidate first. Parent links only ever go to a larger area. */
export function ancestry(atlas: Atlas, id: number): number[] {
  const out: number[] = [];
  for (let c = candidateOf(atlas, id); c !== null; c = candidateOf(atlas, c.parent)) out.push(c.id);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Memory

/**
 * Bytes to reserve up front: the hit map, the bitmasks of every proposal that could survive the filters, and the kept
 * candidates (a subset of those, so they are not added again). Logits are not held: a batch's 256 KB per proposal
 * live only while it is analysed.
 */
export function atlasBytes(options?: AtlasOptions): {
  hit: number;
  bitmasks: number;
  peakBatchLogits: number;
  total: number;
} {
  const o = resolve(options);
  const hit = o.hitSide * o.hitSide * 2 * 2;
  const bitmasks = o.gridSide * o.gridSide * MASKS_PER_POINT * ((o.packSide * o.packSide) >> 3);
  const peakBatchLogits = o.batchSize * MASKS_PER_POINT * LOGIT_GRID * LOGIT_GRID * 4;
  return { hit, bitmasks, peakBatchLogits, total: hit + bitmasks + peakBatchLogits };
}

// ---------------------------------------------------------------------------------------------
// Discovery state

/** What a batch of results was computed for. A late batch is rejected by equality, never by timing. */
export type AtlasKey = Readonly<{ composite: number; selection: number; model: string }>;

export function sameKey(a: AtlasKey, b: AtlasKey): boolean {
  return a.composite === b.composite && a.selection === b.selection && a.model === b.model;
}

export type SubmitResult =
  | { accepted: true }
  | { accepted: false; reason: 'cancelled' | 'stale-key' | 'unknown-batch' | 'duplicate-batch' | 'invalid-batch' };

/**
 * The bookkeeping of idle discovery, without the scheduler: which prompts belong to which batch, which batches have
 * arrived, and a build only when all have and the key is still the live one. Each submitted batch is reduced to its
 * survivors at once, so the builder holds bitmasks, never logits.
 */
export class AtlasBuilder {
  readonly key: AtlasKey;
  readonly options: ResolvedOptions;
  private readonly arrived = new Map<number, Analysed[]>();
  private rejected = { iou: 0, stability: 0, area: 0, suppressed: 0, capped: 0 };
  private stopped = false;

  constructor(key: AtlasKey, options?: AtlasOptions) {
    this.key = key;
    this.options = resolve(options);
  }

  /** Number of batches. */
  get batches(): number {
    return Math.ceil((this.options.gridSide * this.options.gridSide) / this.options.batchSize);
  }

  get received(): number {
    return this.arrived.size;
  }

  get cancelled(): boolean {
    return this.stopped;
  }

  get complete(): boolean {
    return this.arrived.size === this.batches;
  }

  /** The prompt indices of a batch, in grid order. */
  batchPoints(batch: number): number[] {
    if (!Number.isInteger(batch) || batch < 0 || batch >= this.batches) throw new RangeError('no such batch');
    const total = this.options.gridSide * this.options.gridSide;
    const start = batch * this.options.batchSize;
    const out: number[] = [];
    for (let i = start; i < Math.min(total, start + this.options.batchSize); i++) out.push(i);
    return out;
  }

  /** Stops accepting: a tool switch, an edit, a pan. */
  cancel(): void {
    this.stopped = true;
    this.arrived.clear();
  }

  /**
   * Takes a batch tagged with the key it was computed for. A whole batch is rejected, never part of one, when any
   * proposal is not one of the batch's prompts or two share a point and mask.
   */
  submit(key: AtlasKey, batch: number, proposals: readonly Proposal[]): SubmitResult {
    if (this.stopped) return { accepted: false, reason: 'cancelled' };
    if (!sameKey(key, this.key)) return { accepted: false, reason: 'stale-key' };
    if (!Number.isInteger(batch) || batch < 0 || batch >= this.batches)
      return { accepted: false, reason: 'unknown-batch' };
    if (this.arrived.has(batch)) return { accepted: false, reason: 'duplicate-batch' };
    // Results come from a worker, so what arrives is checked, not trusted to be a list.
    if (!Array.isArray(proposals)) return { accepted: false, reason: 'invalid-batch' };
    const first = batch * this.options.batchSize;
    const last = first + this.options.batchSize;
    const seen = new Set<number>();
    for (const p of proposals) {
      try {
        checkProposal(p, this.options);
      } catch {
        return { accepted: false, reason: 'invalid-batch' };
      }
      if (p.point < first || p.point >= last) return { accepted: false, reason: 'invalid-batch' };
      const id = p.point * MASKS_PER_POINT + p.mask;
      if (seen.has(id)) return { accepted: false, reason: 'invalid-batch' };
      seen.add(id);
    }
    const survivors: Analysed[] = [];
    const rejected = { ...this.rejected };
    for (const p of proposals) {
      const r = analyse(p, this.options);
      if (r.ok) survivors.push(r.value);
      else rejected[r.reason]++;
    }
    this.rejected = rejected;
    this.arrived.set(batch, survivors);
    return { accepted: true };
  }

  /**
   * The atlas, or null: not every batch has arrived (a cancelled builder has none left), or `live` is no longer the key
   * it was made for (an edit, a layer change or a model change happened meanwhile).
   */
  build(live: AtlasKey): (Atlas & { key: AtlasKey }) | null {
    if (!this.complete || !sameKey(live, this.key)) return null;
    const all: Analysed[] = [];
    for (const survivors of this.arrived.values()) all.push(...survivors);
    return { ...assemble(all, this.rejected, this.options), key: this.key };
  }
}
