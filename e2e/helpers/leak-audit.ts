/**
 * The model, the pixel oracle and the leak arithmetic of the 200-stroke audit (PEWORK-213, pass 3).
 *
 * Everything here is pure and browser-free, so `npm run test:e2e:unit` pins it and the spec
 * (`e2e/gpu-harness-leak-audit.spec.ts`) only drives the real application and reads numbers back.
 * The expected values come from this file's own definitions (a history model and a geometric stroke
 * layout), never from reading the application's output.
 *
 * WHAT "LEAK" MEANS HERE, AND ITS LIMITS. The audit measures what a page can see about itself:
 *  - the JS heap after a forced garbage collection (`Runtime.getHeapUsage`);
 *  - live DOM nodes and event listeners (`Memory.getDOMCounters`);
 *  - `<canvas>` elements in the document, and live `HTMLCanvasElement`, `OffscreenCanvas` and
 *    `ImageBitmap` objects (`Runtime.queryObjects`, which collects garbage first).
 * A leak is a number that keeps rising when the document state that justifies it does not: the
 * canvases of layers that are no longer visible, the objects left behind by an undo and a redo that
 * return to the same state, heap growing faster than the layers that were added. It does NOT see GPU
 * memory, textures, backing stores of canvases the page no longer references but the browser has not
 * freed, or anything in another process. Resident memory of the browser process tree is sampled from
 * outside (`ProcessTreeSampler`) and reported as ADVISORY only: it moves with the allocator and the
 * operating system, so it can neither prove nor rule out a leak.
 *
 * WHAT A HISTORY LEGITIMATELY RETAINS. The application keeps every history state, including the ones
 * that were undone and are still redoable, so heap, DOM nodes and listeners rise with the number of
 * layers by design. The audit therefore never asks for a flat line. It asks for (a) growth no faster
 * than the per-layer cost measured early in the same run, with stated headroom, and (b) exact equality
 * for the quantities the model fixes: one thumbnail canvas per visible layer, no detached canvas, a
 * history length and cursor the model predicts, and undo/redo over already visited states changing
 * nothing.
 */

/** A 4 megapixel document: 2400 x 1700 = 4.08 million pixels. */
import type { CssBox } from './screenshot-scale';

export const AUDIT_DOCUMENT = { width: 2400, height: 1700 } as const;

/** The draw tool's Size is set to this (the default is 10) so each line is 4 px thick. */
export const AUDIT_STROKE_WIDTH = 4;

/** The round cap's radius, in document pixels. */
const CAP_RADIUS = AUDIT_STROKE_WIDTH / 2;

/**
 * Where stroke `index` goes. 200 cells, 10 across and 20 down, each 240 x 85 document pixels; the line
 * runs 160 px from `x0` along a row `y` whose coordinate is an integer, so for a 4 px line both long
 * edges sit on the pixel grid (rows y-2 to y+1 are covered) and no two strokes are within 60 px of each other.
 */
export const AUDIT_GRID = {
  columns: 10,
  rows: 20,
  cellWidth: 240,
  cellHeight: 85,
  marginX: 40,
  lineLength: 160,
  firstRowY: 42,
} as const;

export const AUDIT_STROKE_COUNT = AUDIT_GRID.columns * AUDIT_GRID.rows;

export type AuditStroke = { index: number; x0: number; x1: number; y: number };

export function auditStroke(index: number): AuditStroke {
  if (!Number.isInteger(index) || index < 0 || index >= AUDIT_STROKE_COUNT) {
    throw new RangeError(`stroke index ${index} is outside 0..${AUDIT_STROKE_COUNT - 1}`);
  }
  const column = index % AUDIT_GRID.columns;
  const row = Math.floor(index / AUDIT_GRID.columns);
  const x0 = column * AUDIT_GRID.cellWidth + AUDIT_GRID.marginX;
  return { index, x0, x1: x0 + AUDIT_GRID.lineLength, y: row * AUDIT_GRID.cellHeight + AUDIT_GRID.firstRowY };
}

/** Ten strokes, five undos, three redos, repeated. Net: 8 more visible layers per block, 2 left in the redo tail. */
export const AUDIT_BLOCK = { strokes: 10, undos: 5, redos: 3 } as const;
export const AUDIT_BLOCK_COUNT = 20;

export type AuditStep = { kind: 'stroke'; index: number } | { kind: 'undo' } | { kind: 'redo' };

/** The steps of block `block` (0-based), in order. Stroke indices continue where the previous block stopped. */
export function blockSteps(block: number): AuditStep[] {
  if (!Number.isInteger(block) || block < 0 || block >= AUDIT_BLOCK_COUNT) {
    throw new RangeError(`block ${block} is outside 0..${AUDIT_BLOCK_COUNT - 1}`);
  }
  const steps: AuditStep[] = [];
  for (let i = 0; i < AUDIT_BLOCK.strokes; i++) steps.push({ kind: 'stroke', index: block * AUDIT_BLOCK.strokes + i });
  for (let i = 0; i < AUDIT_BLOCK.undos; i++) steps.push({ kind: 'undo' });
  for (let i = 0; i < AUDIT_BLOCK.redos; i++) steps.push({ kind: 'redo' });
  return steps;
}

/**
 * The history the application is expected to keep. `entries[0]` is the opening state of the document;
 * every stroke appends one entry and DISCARDS the redo tail first (a stroke after an undo starts a new
 * branch); undo and redo only move the cursor, and are no-ops at the ends (the buttons are disabled there).
 */
export class HistoryModel {
  private readonly entries: Array<number | null> = [null];
  private position = 0;

  apply(step: AuditStep): void {
    if (step.kind === 'stroke') {
      this.entries.length = this.position + 1;
      this.entries.push(step.index);
      this.position += 1;
    } else if (step.kind === 'undo') {
      if (this.position > 0) this.position -= 1;
    } else if (this.position < this.entries.length - 1) {
      this.position += 1;
    }
  }

  /** Entries in the history, the opening state included, undone ones included. */
  get length(): number {
    return this.entries.length;
  }

  /** Index of the current state, 0 being the opening state. */
  get cursor(): number {
    return this.position;
  }

  /** Where the "Current state" marker sits in the panel, counted from the newest entry, which the panel lists last. */
  get currentFromNewest(): number {
    return this.entries.length - 1 - this.position;
  }

  /** Indices of the strokes whose ink is on the canvas now, oldest first. */
  visible(): number[] {
    return this.entries.slice(1, this.position + 1) as number[];
  }

  /** Indices of the strokes that were undone and can still be redone. */
  tail(): number[] {
    return this.entries.slice(this.position + 1) as number[];
  }
}

export type AuditPrediction = {
  length: number;
  cursor: number;
  currentFromNewest: number;
  visible: number[];
  tail: number[];
};

/** The model's state after `blocks` complete blocks. */
export function predictAfterBlocks(blocks: number): AuditPrediction {
  const model = new HistoryModel();
  for (let block = 0; block < blocks; block++) for (const step of blockSteps(block)) model.apply(step);
  return {
    length: model.length,
    cursor: model.cursor,
    currentFromNewest: model.currentFromNewest,
    visible: model.visible(),
    tail: model.tail(),
  };
}

/**
 * Pixels that MUST be full ink: the two middle rows of the line (y-1 and y), from x0 to x1. With a
 * 4 px line centred on an integer row, rows y-2..y+1 are covered; a 0.1 px error in where the pointer
 * landed (the measured transport error is about 0.05 px) cannot reach the middle two rows, and the
 * round caps only add ink beyond x0 and x1.
 */
export function inkRect(stroke: AuditStroke): CssBox {
  return { x: stroke.x0, y: stroke.y - 1, width: stroke.x1 - stroke.x0, height: 2 };
}

/**
 * Pixels that MAY be anything between paper and ink (anti-aliasing and the caps): the ideal capsule
 * widened by one pixel on every side. Outside this rectangle, and outside every other stroke's, a
 * pixel must be exactly paper.
 */
export function bandRect(stroke: AuditStroke): CssBox {
  const margin = Math.ceil(CAP_RADIUS) + 1;
  return {
    x: stroke.x0 - margin,
    y: stroke.y - margin,
    width: stroke.x1 - stroke.x0 + 2 * margin,
    height: 2 * margin,
  };
}

export type ExpectedRegions = { ink: CssBox[]; band: CssBox[] };

export function expectedRegions(visible: readonly number[]): ExpectedRegions {
  const strokes = visible.map(auditStroke);
  return { ink: strokes.map(inkRect), band: strokes.map(bandRect) };
}

export type RasterOffender = { x: number; y: number; rgba: [number, number, number, number]; expected: string };

export type RasterVerdict = {
  /** Pixels that had to be paper (255,255,255,255) and were not. */
  paperViolations: number;
  /** Pixels that had to be full ink (255,0,0,255) and were not. */
  inkViolations: number;
  /** Pixels in an anti-aliasing band that were not a blend of paper and ink (255,v,v,255). */
  blendViolations: number;
  /** Pixels that were exactly ink. A raster with strokes must have some, one without must have none. */
  inkPixels: number;
  /** The first few offending pixels, to name in a failure. */
  offenders: RasterOffender[];
};

/**
 * Classifies a whole RGBA raster against the regions. SELF-CONTAINED ON PURPOSE (no import, no closure):
 * the spec sends this function's source into the page and runs it on the canvas's own `ImageData`, so
 * the 16 MB raster never crosses the process boundary, and a unit test runs the very same code in Node.
 *
 * Classes, in order of precedence: a pixel inside an `ink` rect must be exactly (255,0,0,255); a pixel
 * inside a `band` rect must be (255,v,v,255) for some v, which is every blend of red ink over white
 * paper at some coverage; any other pixel must be exactly (255,255,255,255).
 */
export function classifyRaster(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  regions: { ink: CssBox[]; band: CssBox[] }
): RasterVerdict {
  const classes = new Uint8Array(width * height);
  const fill = (rect: CssBox, value: number) => {
    const xEnd = Math.min(width, rect.x + rect.width);
    const yEnd = Math.min(height, rect.y + rect.height);
    for (let y = Math.max(0, rect.y); y < yEnd; y++) {
      classes.fill(value, y * width + Math.max(0, rect.x), y * width + xEnd);
    }
  };
  for (const rect of regions.band) fill(rect, 2);
  for (const rect of regions.ink) fill(rect, 1);

  let paperViolations = 0;
  let inkViolations = 0;
  let blendViolations = 0;
  let inkPixels = 0;
  const offenders: RasterOffender[] = [];
  const note = (index: number, expected: string) => {
    if (offenders.length >= 5) return;
    const o = index * 4;
    offenders.push({
      x: index % width,
      y: Math.floor(index / width),
      rgba: [data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!],
      expected,
    });
  };
  for (let index = 0; index < classes.length; index++) {
    const o = index * 4;
    const r = data[o]!;
    const g = data[o + 1]!;
    const b = data[o + 2]!;
    const a = data[o + 3]!;
    if (r === 255 && g === 0 && b === 0 && a === 255) inkPixels++;
    const kind = classes[index];
    if (kind === 1) {
      if (!(r === 255 && g === 0 && b === 0 && a === 255)) {
        inkViolations++;
        note(index, 'ink (255,0,0,255)');
      }
    } else if (kind === 2) {
      if (!(r === 255 && a === 255 && g === b)) {
        blendViolations++;
        note(index, 'a blend (255,v,v,255)');
      }
    } else if (!(r === 255 && g === 255 && b === 255 && a === 255)) {
      paperViolations++;
      note(index, 'paper (255,255,255,255)');
    }
  }
  return { paperViolations, inkViolations, blendViolations, inkPixels, offenders };
}

/** True when a verdict has no violation of any kind. */
export function rasterMatches(verdict: RasterVerdict): boolean {
  return verdict.paperViolations === 0 && verdict.inkViolations === 0 && verdict.blendViolations === 0;
}

/** One reading of the page at a checkpoint, after a forced garbage collection and once the page stopped changing. */
export type AuditSnapshot = {
  /** `Runtime.getHeapUsage().usedSize`, bytes. */
  heapUsedBytes: number;
  /** `Memory.getDOMCounters().nodes`. */
  domNodes: number;
  /** `Memory.getDOMCounters().jsEventListeners`. */
  listeners: number;
  /** `document.querySelectorAll('canvas').length`. */
  domCanvases: number;
  /** Live `HTMLCanvasElement` objects, attached or not. */
  liveHtmlCanvas: number;
  /** Live `OffscreenCanvas` objects. */
  liveOffscreenCanvas: number;
  /** Live `ImageBitmap` objects. */
  liveImageBitmap: number;
  /** Rows in the history panel. */
  historyRows: number;
  /** Index, counted from the newest row, of the row marked "Current state"; -1 when none is. */
  currentFromNewest: number;
};

/** A reading with the layers the model says are visible at that moment. */
export type AuditCheckpoint = { label: string; visibleLayers: number; snapshot: AuditSnapshot };

/** A scalar that is compared across two snapshots to decide stability. */
export function snapshotKey(snapshot: AuditSnapshot): string {
  // Everything but the heap size: that one moves a few kilobytes between two quiet readings.
  const { heapUsedBytes: _heap, ...stable } = snapshot;
  void _heap;
  return JSON.stringify(stable);
}

/**
 * Ordinary least squares slope of y on x. Used on the first checkpoints of the run to learn what one
 * more visible layer costs in this browser, so the bound moves with the machine and the Chrome build
 * instead of being a constant that is right on one of them.
 */
export function fitSlope(points: ReadonlyArray<{ x: number; y: number }>): number {
  if (points.length < 2) throw new RangeError('a slope needs at least two points');
  const n = points.length;
  const meanX = points.reduce((sum, p) => sum + p.x, 0) / n;
  const meanY = points.reduce((sum, p) => sum + p.y, 0) / n;
  let numerator = 0;
  let denominator = 0;
  for (const p of points) {
    numerator += (p.x - meanX) * (p.y - meanY);
    denominator += (p.x - meanX) ** 2;
  }
  if (denominator === 0) throw new RangeError('a slope needs at least two distinct x values');
  return numerator / denominator;
}

/**
 * The tolerances of the audit, with what each was derived from. The numbers were measured on macOS arm64, Chrome
 * 158.0.8127.108, headless, over the very run this file audits (seven runs; see the harness document):
 *  - heap: 11.1 to 11.3 MB at the empty document, 20.3 to 20.6 MB at 160 visible layers (stroke 200). The least-squares
 *    slope over the first ten checkpoints (8..80 layers) was 33.3 to 45.0 KB per layer. TWO tests use it.
 *    (1) The slope must not exceed an ABSOLUTE ceiling of 80 KB per layer (1.8 times the largest measured, 45.0). This is what sees a
 *    leak that happens on every stroke: such a leak is present from the first checkpoint, so it raises the fitted slope
 *    itself and a bound built only from the slope would absorb it. Ten strokes make eight layers, so the ceiling is a
 *    leak of about 30 to 40 KB per stroke on top of the run's own clean slope (33 to 45 KB per layer). (2) From stroke 20 on, every checkpoint must stay
 *    under the fitted value at stroke 20 plus 1.5 x the slope x the layers added since, plus 2 MiB. This is what sees
 *    growth that STARTS LATER or accelerates, from about 45 to 60 KB per stroke. Smaller leaks are NOT detected: a
 *    collected heap of this application moves by about a megabyte between quiet readings.
 *    A collected heap also shows a transient state about 3.7 MB high (seen at one checkpoint of 20 in two of the four
 *    runs, and as a churn reading in two) that the neighbouring readings do not share. A leak does not go away, so a
 *    checkpoint over its bound is a finding only if the NEXT checkpoint is over its own bound too; the newest one is
 *    confirmed by further readings of the same state taken in the churn phase.
 *  - nodes and listeners rise exactly linearly with layers (20 and 6 per layer). The bound is the early per-layer rate
 *    times 1.05 plus 25 of slack for a transient element such as a tooltip, and, for the same reason as the heap, the
 *    fitted rate has absolute ceilings (25 nodes and 8 listeners per layer, 1.25 and 1.33 times the measured) so that a
 *    leak on every stroke is not absorbed into it: about 4 nodes or 2 listeners per stroke are seen.
 *  - after the document is discarded (File > New at the same size) the canvases, listeners and history return to the
 *    empty-document baseline exactly; what is left in the heap, in live OffscreenCanvas objects and in live
 *    ImageBitmap objects is held to `DISCARD_CEILINGS`. Most of it is React's development-only `_debugStack`, not an
 *    application cache (the harness document, "App finding B").
 */
export const LEAK_TOLERANCE = {
  /** Checkpoints (block numbers, 1-based) whose heap values fit the per-layer slope. */
  calibrationBlocks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  /** The checkpoint growth is measured from: stroke 20, after two blocks. */
  anchorBlock: 2,
  heapHeadroomFactor: 1.5,
  heapNoiseSlackBytes: 2 * 1024 * 1024,
  heapPerLayerCeilingBytes: 80_000,
  countHeadroomFactor: 1.05,
  countSlack: 25,
  /** Absolute ceilings on the fitted DOM nodes and listeners per visible layer (measured: exactly 20 and 6). */
  nodesPerLayerCeiling: 25,
  listenersPerLayerCeiling: 8,
  /**
   * Extra DOM nodes and listeners allowed after the document is discarded, over the empty-document baseline. Measured in
   * four runs: exactly 8 nodes (the same in all four) and 0 listeners; the slack is twice the nodes and two listeners.
   */
  discardNodesSlack: 16,
  discardListenersSlack: 2,
} as const;

export type LinearBound = { slopePerLayer: number; anchorLayers: number; anchorValue: number };

/** The slope and anchor of one series, learned from the calibration checkpoints. */
export function calibrate(
  checkpoints: readonly AuditCheckpoint[],
  pick: (snapshot: AuditSnapshot) => number,
  calibrationBlocks: readonly number[] = LEAK_TOLERANCE.calibrationBlocks,
  anchorBlock: number = LEAK_TOLERANCE.anchorBlock
): LinearBound {
  const byBlock = (block: number) => {
    const checkpoint = checkpoints[block - 1];
    if (!checkpoint) throw new RangeError(`there is no checkpoint for block ${block}`);
    return checkpoint;
  };
  const slopePerLayer = fitSlope(
    calibrationBlocks.map((block) => ({ x: byBlock(block).visibleLayers, y: pick(byBlock(block).snapshot) }))
  );
  // The anchor is the value the fitted line takes at the anchor block, not that one reading: a single reading of a
  // collected heap is off by up to a megabyte either way, and the whole bound would inherit the error.
  const points = calibrationBlocks.map((block) => ({
    x: byBlock(block).visibleLayers,
    y: pick(byBlock(block).snapshot),
  }));
  const meanX = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  const anchorLayers = byBlock(anchorBlock).visibleLayers;
  return { slopePerLayer, anchorLayers, anchorValue: meanY + slopePerLayer * (anchorLayers - meanX) };
}

/** The largest value a series may reach at `layers` visible layers: the anchor plus the calibrated growth, with headroom. */
export function boundAt(bound: LinearBound, layers: number, headroomFactor: number, slack: number): number {
  return bound.anchorValue + headroomFactor * Math.max(0, bound.slopePerLayer) * (layers - bound.anchorLayers) + slack;
}

export type AuditJudgement = { passed: boolean; findings: string[]; measured: Record<string, number> };

/** The model's own prediction for one checkpoint, supplied by the caller from `predictAfterBlocks`. */
export type CheckpointExpectation = { blocks: number; prediction: AuditPrediction };

export type AuditBaseline = { domCanvases: number; historyRows: number };

/**
 * What must be exactly right at ONE checkpoint, whatever the run did before: the layer count, the canvas elements (the
 * baseline plus one thumbnail per visible layer), no detached canvas still referenced, and the history panel's rows and
 * marker. The spec calls it after every block, so a run that is wrong stops at the first bad block instead of
 * finishing three minutes of work first; `judgeCheckpoints` calls it again for the full verdict.
 */
export function judgeExactCheckpoint(
  checkpoint: AuditCheckpoint,
  expectation: CheckpointExpectation,
  baseline: AuditBaseline
): string[] {
  const findings: string[] = [];
  const { snapshot, visibleLayers, label } = checkpoint;
  const { prediction } = expectation;
  if (visibleLayers !== prediction.visible.length) {
    findings.push(`${label}: the run reports ${visibleLayers} visible layers, the model ${prediction.visible.length}`);
  }
  const wantedCanvases = baseline.domCanvases + prediction.visible.length;
  if (snapshot.domCanvases !== wantedCanvases) {
    findings.push(
      `${label}: ${snapshot.domCanvases} canvas elements, expected ${wantedCanvases} (${baseline.domCanvases} at baseline plus one thumbnail per visible layer)`
    );
  }
  if (snapshot.liveHtmlCanvas !== snapshot.domCanvases) {
    findings.push(
      `${label}: ${snapshot.liveHtmlCanvas} live HTMLCanvasElement objects but ${snapshot.domCanvases} in the document: ${snapshot.liveHtmlCanvas - snapshot.domCanvases} detached canvases are still referenced`
    );
  }
  const wantedRows = baseline.historyRows + prediction.length - 1;
  if (snapshot.historyRows !== wantedRows) {
    findings.push(`${label}: ${snapshot.historyRows} history rows, the model predicts ${wantedRows}`);
  }
  if (snapshot.currentFromNewest !== prediction.currentFromNewest) {
    findings.push(
      `${label}: the current-state marker is ${snapshot.currentFromNewest} rows from the newest, the model predicts ${prediction.currentFromNewest}`
    );
  }
  return findings;
}

/**
 * Judges the checkpoints of the interleaved run. The exact findings of EVERY checkpoint are returned together, so a failing
 * run names all that is wrong at once; the bounded checks (heap, nodes, listeners) run only when the exact ones pass, because
 * they calibrate on the checkpoints and a run that already miscounts its layers has nothing sound to calibrate on.
 *
 * Exact: `domCanvases` is the baseline plus one per visible layer; no live canvas is detached; the
 * history panel has the model's rows and the marker where the model puts it.
 * Bounded: heap, DOM nodes and listeners from the anchor on, against the early per-layer rate.
 */
export function judgeCheckpoints(
  checkpoints: readonly AuditCheckpoint[],
  expectations: readonly CheckpointExpectation[],
  baseline: AuditBaseline,
  finalHeapReadings: readonly number[] = []
): AuditJudgement {
  const findings: string[] = [];
  const measured: Record<string, number> = {};
  if (checkpoints.length !== expectations.length) {
    findings.push(`${checkpoints.length} checkpoints against ${expectations.length} expectations`);
    return { passed: false, findings, measured };
  }
  checkpoints.forEach((checkpoint, i) => {
    findings.push(...judgeExactCheckpoint(checkpoint, expectations[i]!, baseline));
  });
  if (findings.length > 0) return { passed: false, findings, measured };

  const heap = calibrate(checkpoints, (s) => s.heapUsedBytes);
  const nodes = calibrate(checkpoints, (s) => s.domNodes);
  const listeners = calibrate(checkpoints, (s) => s.listeners);
  measured.heapSlopeBytesPerLayer = heap.slopePerLayer;
  if (heap.slopePerLayer > LEAK_TOLERANCE.heapPerLayerCeilingBytes) {
    findings.push(
      `the early JS heap cost is ${Math.round(heap.slopePerLayer)} bytes per visible layer, above the ceiling of ${LEAK_TOLERANCE.heapPerLayerCeilingBytes}: something is retained on every stroke`
    );
  }
  measured.nodesPerLayer = nodes.slopePerLayer;
  measured.listenersPerLayer = listeners.slopePerLayer;
  // The same reason as the heap ceiling: a node or listener left behind on every stroke is present from the first checkpoint
  // and would raise the fitted rate itself.
  if (nodes.slopePerLayer > LEAK_TOLERANCE.nodesPerLayerCeiling) {
    findings.push(
      `the DOM grows by ${nodes.slopePerLayer.toFixed(2)} nodes per visible layer, above the ceiling of ${LEAK_TOLERANCE.nodesPerLayerCeiling}: something is retained on every stroke`
    );
  }
  if (listeners.slopePerLayer > LEAK_TOLERANCE.listenersPerLayerCeiling) {
    findings.push(
      `${listeners.slopePerLayer.toFixed(2)} event listeners are added per visible layer, above the ceiling of ${LEAK_TOLERANCE.listenersPerLayerCeiling}: something is retained on every stroke`
    );
  }
  const anchor = LEAK_TOLERANCE.anchorBlock;
  let worstHeapGrowth = 0;
  const heapBoundAt = (layers: number) =>
    boundAt(heap, layers, LEAK_TOLERANCE.heapHeadroomFactor, LEAK_TOLERANCE.heapNoiseSlackBytes);
  // A collected heap has transient states a few megabytes high that the next checkpoint does not share (seen at 3.7 MB, once at
  // checkpoint 17 of 20). A leak is not transient: it is still there at the next checkpoint. So a checkpoint is a finding only when
  // the NEXT one is over its own bound as well; the last one is confirmed by `finalHeapReadings` (further readings of the same
  // state: all must be over the bound), and stands alone when none are given.
  const overBound = (i: number): boolean =>
    checkpoints[i]!.snapshot.heapUsedBytes > heapBoundAt(checkpoints[i]!.visibleLayers);
  const confirmed = (i: number): boolean => {
    if (i + 1 < checkpoints.length) return overBound(i + 1);
    const bound = heapBoundAt(checkpoints[i]!.visibleLayers);
    return finalHeapReadings.every((reading) => reading > bound);
  };
  checkpoints.forEach((checkpoint, i) => {
    if (i + 1 <= anchor) return;
    const layers = checkpoint.visibleLayers;
    const heapBound = heapBoundAt(layers);
    worstHeapGrowth = Math.max(worstHeapGrowth, checkpoint.snapshot.heapUsedBytes - heap.anchorValue);
    if (overBound(i) && confirmed(i)) {
      findings.push(
        `${checkpoint.label}: JS heap ${checkpoint.snapshot.heapUsedBytes} bytes exceeds the bound ${Math.round(heapBound)} (growth ${Math.round(checkpoint.snapshot.heapUsedBytes - heap.anchorValue)} from ${heap.anchorLayers} to ${layers} layers, early rate ${Math.round(heap.slopePerLayer)} bytes per layer)`
      );
    }
    for (const [name, series, value] of [
      ['DOM nodes', nodes, checkpoint.snapshot.domNodes],
      ['event listeners', listeners, checkpoint.snapshot.listeners],
    ] as const) {
      const limit = boundAt(series, layers, LEAK_TOLERANCE.countHeadroomFactor, LEAK_TOLERANCE.countSlack);
      if (value > limit) {
        findings.push(
          `${checkpoint.label}: ${value} ${name} exceeds the bound ${Math.round(limit)} (early rate ${series.slopePerLayer.toFixed(2)} per layer)`
        );
      }
    }
  });
  measured.worstHeapGrowthBytes = worstHeapGrowth;
  const last = checkpoints[checkpoints.length - 1]!;
  measured.heapBoundAtEndBytes = heapBoundAt(last.visibleLayers);
  return { passed: findings.length === 0, findings, measured };
}

/**
 * What undo and redo over states the run has ALREADY visited may and may not do, in numbers. Measured over four full runs
 * (Chrome 158.0.8127.108, macOS arm64, 160 visible layers): once a few settled rounds have been replayed a reading is
 * stable, and batches of ten rapid rounds (five undos, five redos each) read, against that reference, 0, 157, 159 or 315
 * more OffscreenCanvas objects (zero, one or two sets of one per visible layer, depending on where the batch ended),
 * ImageBitmap objects unchanged, and between 0.15 and 0.34 MB or, in two readings, 3.76 MB more heap (the transient
 * described at `LEAK_TOLERANCE`). In a fourth run all three batches read 3.3 to 3.8 MB above a reference that sat in the
 * lower state, so the heap sits in one of two levels about 3.5 MB apart and a test cannot tell which a reading is in. That
 * is bounded and does not climb. The OffscreenCanvas count has the same kind of toggle, so it has a per-reading limit and
 * no floor test; what catches objects that accumulate is the exact convergence of the replay rounds (see the spec). An
 * integer count with no such behaviour (nodes, listeners, canvas elements, history) must not move at all.
 */
export const CHURN_TOLERANCE = {
  /** OffscreenCanvas objects allowed above the reference on top of `offscreenSetsAllowed` per visible layer (0, 157, 159 and 315 were seen). */
  offscreenSlack: 25,
  offscreenSetsAllowed: 2,
  /** ImageBitmap objects above the reference allowed in any reading (always 0 in the measured runs). */
  imageBitmapSlack: 10,
  /**
   * Heap above the reference allowed in any single reading: per visible layer, what the transient set of objects holds,
   * plus collection noise. Measured above the reference: 0.15 to 0.34 MB, and 3.76 MB twice, at 160 layers (up to 24 KB per
   * layer); 40 KB per layer is 1.7 times the larger.
   */
  heapTogglePerLayerBytes: 40_000,
  heapReadingNoiseBytes: 1.5 * 1024 * 1024,
  /**
   * Heap above the reference allowed for the LOWEST reading. Measured: 0.15 to 0.53 MB in most runs, 3.3 MB in one
   * (the reference sat in the lower of two heap levels and all three batches in the higher, 3.3 to 3.8 MB apart) and as low
   * as -3.4 MB in another (the other way round), so anything below 4 MB is a false failure waiting; 5 MiB is that plus 1 MB of collection noise. This is a coarse net: a
   * leak has to lift EVERY reading by more than 5 MiB, that is more than about 175 KB per round, to be seen here. The sensitive
   * checks of this phase are the exact counts.
   */
  heapFloorSlackBytes: 5 * 1024 * 1024,
} as const;

/**
 * Judges readings taken after batches of undo and redo that return to a state the run has already visited and
 * replayed until its reading stopped changing (`reference`).
 *
 * Exact for every reading: DOM nodes, listeners, canvas elements, live HTMLCanvasElement objects, the history rows
 * and the marker. Bounded per reading for the objects the application holds as a per-layer set (OffscreenCanvas,
 * ImageBitmap) and for the heap: no reading may exceed the reference by more than `offscreenSetsAllowed` sets of
 * `visibleLayers` plus slack (for the heap: `heapTogglePerLayerBytes` per layer plus noise). Only the heap also has a floor
 * test, on the LOWEST reading over all batches (`heapFloorSlackBytes`): a leak that accumulates lifts every reading.
 */
export function judgeChurn(
  reference: AuditSnapshot,
  readings: readonly AuditSnapshot[],
  visibleLayers: number
): AuditJudgement {
  const findings: string[] = [];
  if (readings.length === 0) return { passed: false, findings: ['no churn reading was taken'], measured: {} };
  const exact: ReadonlyArray<keyof AuditSnapshot> = [
    'domNodes',
    'listeners',
    'domCanvases',
    'liveHtmlCanvas',
    'historyRows',
    'currentFromNewest',
  ];
  readings.forEach((reading, index) => {
    for (const key of exact) {
      if (reading[key] !== reference[key])
        findings.push(`reading ${index + 1}: ${key} changed from ${reference[key]} to ${reading[key]}`);
    }
    const offscreen = reading.liveOffscreenCanvas - reference.liveOffscreenCanvas;
    if (offscreen > visibleLayers * CHURN_TOLERANCE.offscreenSetsAllowed + CHURN_TOLERANCE.offscreenSlack) {
      findings.push(
        `reading ${index + 1}: ${offscreen} more OffscreenCanvas objects than the reference, more than ${CHURN_TOLERANCE.offscreenSetsAllowed} per visible layer (${visibleLayers}) plus ${CHURN_TOLERANCE.offscreenSlack}`
      );
    }
    const bitmaps = reading.liveImageBitmap - reference.liveImageBitmap;
    if (bitmaps > CHURN_TOLERANCE.imageBitmapSlack) {
      findings.push(`reading ${index + 1}: ${bitmaps} more ImageBitmap objects than the reference`);
    }
    const heap = reading.heapUsedBytes - reference.heapUsedBytes;
    const heapLimit = visibleLayers * CHURN_TOLERANCE.heapTogglePerLayerBytes + CHURN_TOLERANCE.heapReadingNoiseBytes;
    if (heap > heapLimit) {
      findings.push(`reading ${index + 1}: JS heap ${heap} bytes above the reference, more than ${heapLimit}`);
    }
  });
  // Only the heap has a floor test. A count of live OffscreenCanvas objects is not a state with one value: after a batch it was
  // 0, 157, 159 or 315 above the reference, and in one run ALL THREE batches were at 157 or more, so "the lowest reading is
  // still above the reference" is a toggle, not an accumulation. What catches objects that accumulate is the convergence of
  // the replay rounds (see the spec: two consecutive readings must agree on every count, exactly), and the per-reading limit.
  const heapFloor = Math.min(...readings.map((r) => r.heapUsedBytes)) - reference.heapUsedBytes;
  if (heapFloor > CHURN_TOLERANCE.heapFloorSlackBytes) {
    findings.push(`even the lowest reading has ${heapFloor} more bytes of JS heap than the reference: it accumulates`);
  }
  return {
    passed: findings.length === 0,
    findings,
    measured: {
      offscreenLow: Math.min(...readings.map((r) => r.liveOffscreenCanvas)) - reference.liveOffscreenCanvas,
      offscreenHigh: Math.max(...readings.map((r) => r.liveOffscreenCanvas)) - reference.liveOffscreenCanvas,
      imageBitmapHigh: Math.max(...readings.map((r) => r.liveImageBitmap)) - reference.liveImageBitmap,
      heapFloorBytes: heapFloor,
      heapHighBytes: Math.max(...readings.map((r) => r.heapUsedBytes)) - reference.heapUsedBytes,
    },
  };
}

/** What the application is left holding after the document is discarded, as the audit measured it. */
export type DiscardRetention = {
  /** JS heap above the empty-document baseline, bytes. */
  heapBytes: number;
  /** Live OffscreenCanvas objects above the baseline. */
  offscreenCanvas: number;
  /** Live ImageBitmap objects above the baseline. */
  imageBitmap: number;
};

/** The ceilings the retention is held to: the measured figures with headroom. Set from the run, see the harness document. */
export type DiscardCeilings = { heapBytes: number; offscreenCanvas: number; imageBitmap: number };

/**
 * What the application is left holding after the 4 MP, 200-stroke document of this audit is replaced by an empty one, as
 * ceilings. Measured in four runs (Chrome 158.0.8127.108, macOS arm64): 5.37, 5.50, 5.60 and 5.37 MB of JS heap, 1769, 1768,
 * 1767 and 1771 live OffscreenCanvas objects, 56, 51, 51 and 59 live ImageBitmap objects, all above the empty document. The
 * count ceilings are about 1.4 times the largest; the heap ceiling is 10 MiB: the largest measured plus the 3.7 MB transient
 * state a collected heap can be in (see `LEAK_TOLERANCE`), which a reading after the discard can land in. They are a
 * ratchet over the Vite development server this audit runs against, not a statement about the application: the harness
 * document ("App finding B") shows that React's development-only `_debugStack` holds about 90 percent of these objects and
 * that a production build keeps 163 OffscreenCanvas objects after the discard, so an application fix would not lower
 * these numbers, only a production-build pass could.
 */
export const DISCARD_CEILINGS: DiscardCeilings = {
  heapBytes: 10 * 1024 * 1024,
  offscreenCanvas: 2400,
  imageBitmap: 80,
};

/**
 * Judges the state after the document was replaced by an empty one of the same size.
 *
 * EXACT: canvas elements back to the baseline, no detached canvas, history back to its single opening row with the
 * marker on it. NEARLY EXACT: listeners and DOM nodes within `discardListenersSlack` and `discardNodesSlack` of the
 * baseline (measured: 0 listeners, 8 nodes).
 * CEILING (retention the application has today, which this audit records rather than fixes, so a document that is gone does
 * NOT have to leave nothing behind): heap, live OffscreenCanvas and live ImageBitmap objects above the baseline must not
 * exceed `ceilings`. They are
 * REPORTED in `measured` either way.
 */
export function judgeDiscard(
  baseline: AuditSnapshot,
  after: AuditSnapshot,
  ceilings: DiscardCeilings
): AuditJudgement & { retention: DiscardRetention } {
  const findings: string[] = [];
  if (after.domCanvases !== baseline.domCanvases) {
    findings.push(
      `${after.domCanvases} canvas elements after the discard, the empty document had ${baseline.domCanvases}`
    );
  }
  if (after.liveHtmlCanvas !== after.domCanvases) {
    findings.push(
      `${after.liveHtmlCanvas} live HTMLCanvasElement objects after the discard but ${after.domCanvases} in the document`
    );
  }
  if (after.historyRows !== baseline.historyRows || after.currentFromNewest !== baseline.currentFromNewest) {
    findings.push(
      `history shows ${after.historyRows} rows with the marker ${after.currentFromNewest} from the newest after the discard, the empty document showed ${baseline.historyRows} and ${baseline.currentFromNewest}`
    );
  }
  if (after.listeners > baseline.listeners + LEAK_TOLERANCE.discardListenersSlack) {
    findings.push(`${after.listeners} event listeners after the discard, the empty document had ${baseline.listeners}`);
  }
  if (after.domNodes > baseline.domNodes + LEAK_TOLERANCE.discardNodesSlack) {
    findings.push(`${after.domNodes} DOM nodes after the discard, the empty document had ${baseline.domNodes}`);
  }
  const retention: DiscardRetention = {
    heapBytes: after.heapUsedBytes - baseline.heapUsedBytes,
    offscreenCanvas: after.liveOffscreenCanvas - baseline.liveOffscreenCanvas,
    imageBitmap: after.liveImageBitmap - baseline.liveImageBitmap,
  };
  if (retention.heapBytes > ceilings.heapBytes) {
    findings.push(
      `${retention.heapBytes} bytes of JS heap retained after the discard, above the ceiling ${ceilings.heapBytes}`
    );
  }
  if (retention.offscreenCanvas > ceilings.offscreenCanvas) {
    findings.push(
      `${retention.offscreenCanvas} OffscreenCanvas objects retained after the discard, above the ceiling ${ceilings.offscreenCanvas}`
    );
  }
  if (retention.imageBitmap > ceilings.imageBitmap) {
    findings.push(
      `${retention.imageBitmap} ImageBitmap objects retained after the discard, above the ceiling ${ceilings.imageBitmap}`
    );
  }
  return {
    passed: findings.length === 0,
    findings,
    measured: {
      retainedHeapBytes: retention.heapBytes,
      retainedOffscreenCanvas: retention.offscreenCanvas,
      retainedImageBitmap: retention.imageBitmap,
    },
    retention,
  };
}
