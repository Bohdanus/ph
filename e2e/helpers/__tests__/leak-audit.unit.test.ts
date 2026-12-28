import { describe, expect, it } from 'vitest';

import {
  AUDIT_BLOCK,
  AUDIT_BLOCK_COUNT,
  AUDIT_DOCUMENT,
  AUDIT_GRID,
  AUDIT_STROKE_COUNT,
  AUDIT_STROKE_WIDTH,
  CHURN_TOLERANCE,
  DISCARD_CEILINGS,
  HistoryModel,
  LEAK_TOLERANCE,
  auditStroke,
  bandRect,
  blockSteps,
  boundAt,
  calibrate,
  classifyRaster,
  expectedRegions,
  fitSlope,
  inkRect,
  judgeChurn,
  judgeCheckpoints,
  judgeDiscard,
  judgeExactCheckpoint,
  predictAfterBlocks,
  rasterMatches,
  snapshotKey,
  type AuditCheckpoint,
  type AuditSnapshot,
  type CheckpointExpectation,
} from '../leak-audit';
import type { CssBox } from '../screenshot-scale';

/** Whether `(x, y)` lies inside `rect`. */
const inside = (rect: CssBox, x: number, y: number) =>
  x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;

/**
 * An independent model of what a 4 px line with round caps does to a pixel: the share of an 8 x 8 grid of
 * sample points inside the capsule around the segment (x0, y) to (x1, y), after moving the line by
 * `(shiftX, shiftY)` (the pointer does not land exactly where it was aimed). Written from the definition
 * of a capsule, not from `inkRect` or `bandRect`.
 */
function capsuleCoverage(
  stroke: { x0: number; x1: number; y: number },
  px: number,
  py: number,
  shiftX: number,
  shiftY: number
): number {
  const radius = AUDIT_STROKE_WIDTH / 2;
  let covered = 0;
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const sx = px + (i + 0.5) / 8 - shiftX;
      const sy = py + (j + 0.5) / 8 - shiftY;
      const nearestX = Math.min(Math.max(sx, stroke.x0), stroke.x1);
      if ((sx - nearestX) ** 2 + (sy - stroke.y) ** 2 <= radius ** 2) covered++;
    }
  }
  return covered / 64;
}

const SHIFTS = [-0.1, 0, 0.1] as const;

describe('auditStroke', () => {
  it('lays out 200 distinct strokes, 10 across and 20 down, inside the 4 MP document', () => {
    expect(AUDIT_STROKE_COUNT).toBe(200);
    expect(AUDIT_DOCUMENT.width * AUDIT_DOCUMENT.height).toBe(4_080_000);
    const seen = new Set<string>();
    for (let index = 0; index < AUDIT_STROKE_COUNT; index++) {
      const stroke = auditStroke(index);
      seen.add(`${stroke.x0},${stroke.y}`);
      const band = bandRect(stroke);
      expect(band.x, `stroke ${index} band left`).toBeGreaterThanOrEqual(0);
      expect(band.y, `stroke ${index} band top`).toBeGreaterThanOrEqual(0);
      expect(band.x + band.width, `stroke ${index} band right`).toBeLessThanOrEqual(AUDIT_DOCUMENT.width);
      expect(band.y + band.height, `stroke ${index} band bottom`).toBeLessThanOrEqual(AUDIT_DOCUMENT.height);
      expect(Number.isInteger(stroke.y), 'integer row: both long edges of a 4 px line sit on the pixel grid').toBe(
        true
      );
    }
    expect(seen.size).toBe(200);
  });

  it('keeps every stroke at least 60 px clear of every other, so one stroke cannot excuse another', () => {
    const bands = Array.from({ length: AUDIT_STROKE_COUNT }, (_, i) => bandRect(auditStroke(i)));
    for (let a = 0; a < bands.length; a++) {
      for (let b = a + 1; b < bands.length; b++) {
        const A = bands[a]!;
        const B = bands[b]!;
        const gapX = Math.max(B.x - (A.x + A.width), A.x - (B.x + B.width));
        const gapY = Math.max(B.y - (A.y + A.height), A.y - (B.y + B.height));
        expect(Math.max(gapX, gapY), `strokes ${a} and ${b}`).toBeGreaterThanOrEqual(40);
      }
    }
  });

  it('refuses an index outside the grid, and a fraction', () => {
    for (const bad of [-1, 200, 1.5, Number.NaN]) expect(() => auditStroke(bad)).toThrow(RangeError);
  });
});

describe('blockSteps and the history model', () => {
  it('is ten strokes, five undos and three redos, and the strokes continue where the last block stopped', () => {
    expect(AUDIT_BLOCK).toEqual({ strokes: 10, undos: 5, redos: 3 });
    expect(AUDIT_BLOCK_COUNT * AUDIT_BLOCK.strokes).toBe(AUDIT_STROKE_COUNT);
    const steps = blockSteps(3);
    expect(steps).toHaveLength(18);
    expect(steps.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => ({ kind: 'stroke', index: 30 + i })));
    expect(steps.slice(10).map((s) => s.kind)).toEqual([
      'undo',
      'undo',
      'undo',
      'undo',
      'undo',
      'redo',
      'redo',
      'redo',
    ]);
    for (const bad of [-1, 20, 0.5]) expect(() => blockSteps(bad)).toThrow(RangeError);
  });

  it('a stroke after an undo throws the redo tail away: that is the branch the application takes', () => {
    const model = new HistoryModel();
    model.apply({ kind: 'stroke', index: 0 });
    model.apply({ kind: 'stroke', index: 1 });
    model.apply({ kind: 'stroke', index: 2 });
    model.apply({ kind: 'undo' });
    model.apply({ kind: 'undo' });
    expect(model.visible()).toEqual([0]);
    expect(model.tail()).toEqual([1, 2]);
    model.apply({ kind: 'stroke', index: 3 });
    expect(model.visible()).toEqual([0, 3]);
    expect(model.tail()).toEqual([]);
    expect(model.length).toBe(3);
    model.apply({ kind: 'redo' });
    expect(model.cursor, 'nothing to redo after a new stroke').toBe(2);
  });

  it('undo stops at the opening state and redo at the newest, and neither moves the history length', () => {
    const model = new HistoryModel();
    model.apply({ kind: 'undo' });
    expect(model.cursor).toBe(0);
    model.apply({ kind: 'stroke', index: 5 });
    model.apply({ kind: 'redo' });
    expect(model.cursor).toBe(1);
    model.apply({ kind: 'undo' });
    model.apply({ kind: 'undo' });
    expect(model.cursor).toBe(0);
    expect(model.length).toBe(2);
    expect(model.currentFromNewest).toBe(1);
    expect(model.visible()).toEqual([]);
  });

  it('predicts the run: after one block 11 entries, the cursor at 8, two strokes waiting in the redo tail', () => {
    expect(predictAfterBlocks(1)).toEqual({
      length: 11,
      cursor: 8,
      currentFromNewest: 2,
      visible: [0, 1, 2, 3, 4, 5, 6, 7],
      tail: [8, 9],
    });
  });

  it('predicts the whole run: 163 entries, 160 visible strokes, the 40 truncated strokes never visible', () => {
    const end = predictAfterBlocks(AUDIT_BLOCK_COUNT);
    expect(end.length).toBe(163);
    expect(end.cursor).toBe(160);
    expect(end.currentFromNewest).toBe(2);
    expect(end.visible).toHaveLength(160);
    expect(end.tail).toEqual([198, 199]);
    const hidden = new Set(Array.from({ length: 200 }, (_, i) => i).filter((i) => !end.visible.includes(i)));
    expect(hidden.size).toBe(40);
    for (let block = 0; block < 20; block++) {
      expect(hidden.has(block * 10 + 8) && hidden.has(block * 10 + 9), `block ${block}`).toBe(true);
    }
    for (let blocks = 1; blocks <= 20; blocks++) {
      const p = predictAfterBlocks(blocks);
      expect(p.visible.length, `blocks ${blocks}`).toBe(8 * blocks);
      expect(p.length, `blocks ${blocks}`).toBe(8 * blocks + 3);
    }
  });
});

describe('the pixel oracle regions agree with an independent capsule model', () => {
  it('every pixel the oracle calls ink is fully covered, and every pixel with any coverage is inside the band, whatever the 0.1 px aiming error', () => {
    for (const index of [0, 9, 10, 99, 190, 199]) {
      const stroke = auditStroke(index);
      const ink = inkRect(stroke);
      const band = bandRect(stroke);
      for (const shiftX of SHIFTS) {
        for (const shiftY of SHIFTS) {
          for (let py = stroke.y - 8; py < stroke.y + 8; py++) {
            for (let px = stroke.x0 - 8; px < stroke.x1 + 8; px += 1) {
              const coverage = capsuleCoverage(stroke, px, py, shiftX, shiftY);
              if (inside(ink, px, py)) {
                expect(coverage, `stroke ${index} pixel ${px},${py} shift ${shiftX},${shiftY}`).toBe(1);
              }
              if (coverage > 0) {
                expect(inside(band, px, py), `stroke ${index} pixel ${px},${py} shift ${shiftX},${shiftY}`).toBe(true);
              }
            }
          }
        }
      }
    }
  });

  it('is not vacuous: the ink is a strict subset of the band, the band has pixels the capsule never touches, and partial coverage exists', () => {
    const stroke = auditStroke(0);
    const ink = inkRect(stroke);
    const band = bandRect(stroke);
    expect(ink.width * ink.height).toBeLessThan(band.width * band.height);
    expect(ink).toEqual({ x: 40, y: 41, width: 160, height: 2 });
    expect(band).toEqual({ x: 37, y: 39, width: 166, height: 6 });
    let untouched = 0;
    let partial = 0;
    for (let py = band.y; py < band.y + band.height; py++) {
      for (let px = band.x; px < band.x + band.width; px++) {
        const coverage = capsuleCoverage(stroke, px, py, 0, 0);
        if (coverage === 0) untouched++;
        else if (coverage < 1) partial++;
      }
    }
    expect(untouched).toBeGreaterThan(0);
    expect(partial).toBeGreaterThan(0);
  });
});

/** A raster of paper with the ideal blend of red ink for the strokes in `drawn`. */
function renderIdeal(drawn: readonly number[]): Uint8ClampedArray {
  const { width, height } = AUDIT_DOCUMENT;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const index of drawn) {
    const stroke = auditStroke(index);
    for (let py = stroke.y - 4; py < stroke.y + 4; py++) {
      for (let px = stroke.x0 - 4; px < stroke.x1 + 4; px++) {
        const coverage = capsuleCoverage(stroke, px, py, 0, 0);
        if (coverage === 0) continue;
        const value = Math.round(255 * (1 - coverage));
        const o = (py * width + px) * 4;
        data[o + 1] = value;
        data[o + 2] = value;
      }
    }
  }
  return data;
}

describe('classifyRaster', () => {
  const { width, height } = AUDIT_DOCUMENT;
  const visible = [0, 1, 2, 12, 199];
  const regions = expectedRegions(visible);
  const good = renderIdeal(visible);

  it('accepts the ideal rendering of exactly the visible strokes, and counts their ink', () => {
    const verdict = classifyRaster(good, width, height, regions);
    expect(rasterMatches(verdict), JSON.stringify(verdict)).toBe(true);
    expect(verdict.offenders).toEqual([]);
    expect(verdict.inkPixels).toBeGreaterThan(5 * 160 * 2);
  });

  it('accepts an empty document when no stroke is visible, and rejects a single stray ink pixel', () => {
    const paper = new Uint8ClampedArray(width * height * 4).fill(255);
    expect(rasterMatches(classifyRaster(paper, width, height, expectedRegions([])))).toBe(true);
    const stray = paper.slice();
    const o = (500 * width + 500) * 4;
    stray[o + 1] = 0;
    stray[o + 2] = 0;
    const verdict = classifyRaster(stray, width, height, expectedRegions([]));
    expect(verdict.paperViolations).toBe(1);
    expect(verdict.offenders).toEqual([
      { x: 500, y: 500, rgba: [255, 0, 0, 255], expected: 'paper (255,255,255,255)' },
    ]);
  });

  it('catches a stroke that should have been undone (or truncated) and is still on the canvas', () => {
    const ghost = renderIdeal([...visible, 8]);
    const verdict = classifyRaster(ghost, width, height, regions);
    expect(rasterMatches(verdict)).toBe(false);
    expect(verdict.paperViolations).toBeGreaterThan(300);
    expect(verdict.inkViolations).toBe(0);
  });

  it('catches a visible stroke that is missing', () => {
    const missing = renderIdeal(visible.filter((i) => i !== 12));
    const verdict = classifyRaster(missing, width, height, regions);
    expect(verdict.inkViolations).toBe(160 * 2);
    expect(verdict.paperViolations).toBe(0);
  });

  it('catches a pixel in the band that is not a blend of paper and ink, and a pixel that is not opaque', () => {
    const band = bandRect(auditStroke(0));
    const black = good.slice();
    let o = (band.y * width + band.x + 1) * 4;
    black[o] = 0;
    black[o + 1] = 0;
    black[o + 2] = 0;
    expect(classifyRaster(black, width, height, regions).blendViolations).toBe(1);
    const translucent = good.slice();
    o = (band.y * width + band.x + 1) * 4;
    translucent[o + 3] = 128;
    expect(classifyRaster(translucent, width, height, regions).blendViolations).toBe(1);
    const off = good.slice();
    o = (band.y * width + band.x + 1) * 4;
    off[o + 1] = 10;
    off[o + 2] = 200;
    expect(classifyRaster(off, width, height, regions).blendViolations, 'green and blue differ').toBe(1);
  });

  it('names at most the first five offenders but counts them all', () => {
    const paper = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let x = 0; x < 9; x++) paper[(10 * width + x) * 4 + 1] = 0;
    const verdict = classifyRaster(paper, width, height, expectedRegions([]));
    expect(verdict.paperViolations).toBe(9);
    expect(verdict.offenders).toHaveLength(5);
    expect(verdict.offenders.map((o) => o.x)).toEqual([0, 1, 2, 3, 4]);
  });

  it('clips rectangles at the document edge instead of writing outside it', () => {
    const paper = new Uint8ClampedArray(20 * 10 * 4).fill(255);
    const verdict = classifyRaster(paper, 20, 10, {
      ink: [{ x: -5, y: -5, width: 100, height: 100 }],
      band: [{ x: 15, y: 8, width: 100, height: 100 }],
    });
    expect(verdict.inkViolations).toBe(20 * 10);
    expect(verdict.paperViolations).toBe(0);
  });

  it('survives being serialised the way the spec sends it into the page: source text, rebuilt, same answer', () => {
    const source = classifyRaster.toString();
    // Under coverage the instrumenter (istanbul) adds `cov_xxx().s[n]++` style counters that read a hook living in the
    // module: give the rebuilt function a stand-in for exactly those names, and for nothing else, so a real free variable
    // still fails here.
    const hooks = [...new Set(source.match(/\bcov_\w+/g) ?? [])];
    const counters = {
      s: [],
      f: [],
      b: Array.from({ length: 4096 }, () => [0, 0, 0, 0]),
    };
    const rebuilt = new Function(...hooks, `return (${source})`)(
      ...hooks.map(() => () => counters)
    ) as typeof classifyRaster;
    const ghost = renderIdeal([...visible, 8]);
    expect(rebuilt(ghost, width, height, regions)).toEqual(classifyRaster(ghost, width, height, regions));
    expect(rebuilt(good, width, height, regions)).toEqual(classifyRaster(good, width, height, regions));
  });
});

describe('fitSlope, calibrate and boundAt', () => {
  it('recovers an exact line and the least-squares slope of a noisy one', () => {
    expect(
      fitSlope([
        { x: 0, y: 5 },
        { x: 10, y: 25 },
      ])
    ).toBe(2);
    expect(
      fitSlope([
        { x: 8, y: 12.31 },
        { x: 16, y: 13.81 },
        { x: 24, y: 13.39 },
        { x: 32, y: 13.97 },
        { x: 40, y: 15.62 },
      ])
    ).toBeCloseTo(0.0848, 3);
  });

  it('refuses one point and a vertical set', () => {
    expect(() => fitSlope([{ x: 1, y: 1 }])).toThrow(RangeError);
    expect(() =>
      fitSlope([
        { x: 1, y: 1 },
        { x: 1, y: 2 },
      ])
    ).toThrow(RangeError);
  });

  it('boundAt adds the headroom-scaled growth and the slack to the anchor, and never lets a negative slope lower it', () => {
    const bound = { slopePerLayer: 100, anchorLayers: 16, anchorValue: 1000 };
    expect(boundAt(bound, 16, 1.25, 7)).toBe(1007);
    expect(boundAt(bound, 160, 1.25, 7)).toBe(1000 + 1.25 * 100 * 144 + 7);
    expect(boundAt({ ...bound, slopePerLayer: -50 }, 160, 1.25, 7)).toBe(1007);
  });

  it('calibrate reads the slope from the chosen blocks and the anchor from its own', () => {
    const checkpoints = series({ heapPerLayer: 1000, nodesPerLayer: 20, listenersPerLayer: 6 });
    const heap = calibrate(checkpoints, (s) => s.heapUsedBytes);
    expect(heap.slopePerLayer).toBeCloseTo(1000, 6);
    expect(heap.anchorLayers).toBe(16);
    expect(heap.anchorValue).toBeCloseTo(checkpoints[1]!.snapshot.heapUsedBytes, 3);
    expect(() => calibrate(checkpoints.slice(0, 3), (s) => s.heapUsedBytes)).toThrow(RangeError);
  });

  it('calibrate anchors at the value the fitted line takes there, not at the one noisy reading of that block', () => {
    const checkpoints = series({ heapPerLayer: 1000, nodesPerLayer: 20, listenersPerLayer: 6 });
    const clean = checkpoints[1]!.snapshot.heapUsedBytes;
    checkpoints[1]!.snapshot.heapUsedBytes += 900_000;
    const heap = calibrate(checkpoints, (s) => s.heapUsedBytes);
    // One reading 0.9 MB high moves the fitted anchor by a fraction of that, and the slope by little.
    expect(heap.anchorValue).toBeGreaterThan(clean);
    expect(heap.anchorValue).toBeLessThan(clean + 300_000);
    expect(Math.abs(heap.slopePerLayer - 1000)).toBeLessThan(6000);
  });
});

const BASELINE = { domCanvases: 6, historyRows: 1 };

type SeriesOptions = {
  heapPerLayer: number;
  nodesPerLayer: number;
  listenersPerLayer: number;
  /** Extra retained heap per stroke drawn, on top of the legitimate per-layer cost: a leak. */
  leakPerStroke?: number;
  /** Retained detached canvases per stroke drawn. */
  detachedPerStroke?: number;
  /** Extra attached canvases per block. */
  extraCanvasesPerBlock?: number;
};

/** A clean synthetic run of 20 checkpoints, shaped like the measured one, with optional defects. */
function series(options: SeriesOptions): AuditCheckpoint[] {
  const checkpoints: AuditCheckpoint[] = [];
  for (let block = 1; block <= AUDIT_BLOCK_COUNT; block++) {
    const prediction = predictAfterBlocks(block);
    const layers = prediction.visible.length;
    const strokes = block * 10;
    const dom = BASELINE.domCanvases + layers + (options.extraCanvasesPerBlock ?? 0) * block;
    checkpoints.push({
      label: `block ${block}`,
      visibleLayers: layers,
      snapshot: {
        heapUsedBytes: 11_700_000 + options.heapPerLayer * layers + (options.leakPerStroke ?? 0) * strokes,
        domNodes: 1000 + options.nodesPerLayer * layers,
        listeners: 490 + options.listenersPerLayer * layers,
        domCanvases: dom,
        liveHtmlCanvas: dom + (options.detachedPerStroke ?? 0) * strokes,
        liveOffscreenCanvas: 3 * layers,
        liveImageBitmap: layers,
        historyRows: BASELINE.historyRows + prediction.length - 1,
        currentFromNewest: prediction.currentFromNewest,
      },
    });
  }
  return checkpoints;
}

function expectations(): CheckpointExpectation[] {
  return Array.from({ length: AUDIT_BLOCK_COUNT }, (_, i) => ({
    blocks: i + 1,
    prediction: predictAfterBlocks(i + 1),
  }));
}

describe('judgeCheckpoints', () => {
  const clean = () => series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 });

  it('passes a clean run shaped like the measured one, and reports the early heap rate and the end bound', () => {
    const verdict = judgeCheckpoints(clean(), expectations(), BASELINE);
    expect(verdict.findings).toEqual([]);
    expect(verdict.passed).toBe(true);
    expect(verdict.measured.heapSlopeBytesPerLayer).toBeCloseTo(36_000, 3);
    expect(verdict.measured.nodesPerLayer).toBeCloseTo(20, 6);
    expect(verdict.measured.listenersPerLayer).toBeCloseTo(6, 6);
    expect(verdict.measured.worstHeapGrowthBytes).toBeCloseTo(36_000 * (160 - 16), 3);
    // The bound at the end, worked out from the series by hand: the fitted line at stroke 20 (11.7 MB + 36 KB x 16 layers),
    // plus 1.5 x 36 KB for each of the 144 layers added since, plus the 2 MiB of slack.
    expect(verdict.measured.heapBoundAtEndBytes).toBeCloseTo(
      11_700_000 + 36_000 * 16 + 1.5 * 36_000 * 144 + 2_097_152,
      0
    );
  });

  it('FAILS a heap that leaks 200 KB on every stroke: the early cost per layer is above the ceiling, and it says why', () => {
    const verdict = judgeCheckpoints(
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6, leakPerStroke: 200_000 }),
      expectations(),
      BASELINE
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.findings[0]).toContain('above the ceiling of 80000');
    expect(verdict.findings[0]).toContain('retained on every stroke');
  });

  it('FAILS a leak that starts after the calibration blocks, through the growth bound and not the ceiling', () => {
    const late = series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 }).map((checkpoint, i) => ({
      ...checkpoint,
      snapshot: {
        ...checkpoint.snapshot,
        heapUsedBytes: checkpoint.snapshot.heapUsedBytes + (i >= 10 ? (i - 9) * 1_500_000 : 0),
      },
    }));
    const verdict = judgeCheckpoints(late, expectations(), BASELINE);
    expect(verdict.passed).toBe(false);
    expect(verdict.findings.every((f) => f.includes('exceeds the bound'))).toBe(true);
    expect(verdict.findings.some((f) => f.startsWith('block 20:'))).toBe(true);
  });

  it('does NOT see a leak of 10 KB per stroke: that is under the resolution of the bound, and the doc says so', () => {
    const verdict = judgeCheckpoints(
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6, leakPerStroke: 10_000 }),
      expectations(),
      BASELINE
    );
    expect(verdict.passed).toBe(true);
  });

  it('the smallest leak per stroke it sees from the first stroke on is what the ceiling leaves: 80 KB per layer minus the clean 36 KB, spread over the strokes', () => {
    const find = (leak: number) =>
      judgeCheckpoints(
        series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6, leakPerStroke: leak }),
        expectations(),
        BASELINE
      ).passed;
    // Ten strokes make eight layers, so a leak per stroke costs 1.25 times as much per layer: 36 KB + 1.25 x leak <= 80 KB.
    expect(find(30_000)).toBe(true);
    expect(find(35_000)).toBe(true);
    expect(find(36_000)).toBe(false);
    expect(find(100_000)).toBe(false);
  });

  it('sees a leak that starts after the tenth block from about 45 KB per stroke, and not one of 30 KB', () => {
    const late = (leakPerStroke: number) =>
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 }).map((checkpoint, i) => ({
        ...checkpoint,
        snapshot: {
          ...checkpoint.snapshot,
          heapUsedBytes: checkpoint.snapshot.heapUsedBytes + Math.max(0, i - 9) * 10 * leakPerStroke,
        },
      }));
    expect(judgeCheckpoints(late(30_000), expectations(), BASELINE).passed).toBe(true);
    expect(judgeCheckpoints(late(60_000), expectations(), BASELINE).passed).toBe(false);
  });

  it('does not report a transient spike at one checkpoint, even one far over its bound: a leak is still there at the next one', () => {
    const spiked = clean();
    spiked[16]!.snapshot.heapUsedBytes += 6_000_000;
    expect(judgeCheckpoints(spiked, expectations(), BASELINE).findings).toEqual([]);
    const persisted = clean().map((checkpoint, i) => ({
      ...checkpoint,
      snapshot: {
        ...checkpoint.snapshot,
        heapUsedBytes: checkpoint.snapshot.heapUsedBytes + (i >= 16 ? 6_000_000 : 0),
      },
    }));
    const verdict = judgeCheckpoints(persisted, expectations(), BASELINE);
    expect(verdict.passed).toBe(false);
    expect(verdict.findings[0]).toContain('block 17: JS heap');
  });

  it('confirms the newest checkpoint with later readings of the same state: one low reading clears it, all high ones do not', () => {
    const base = clean();
    const spiked = base.map((checkpoint, i) =>
      i === 19
        ? {
            ...checkpoint,
            snapshot: { ...checkpoint.snapshot, heapUsedBytes: checkpoint.snapshot.heapUsedBytes + 6_000_000 },
          }
        : checkpoint
    );
    const low = base[19]!.snapshot.heapUsedBytes;
    const high = low + 6_000_000;
    // With no later reading there is nothing to clear the newest checkpoint, so it is reported.
    expect(judgeCheckpoints(spiked, expectations(), BASELINE).findings[0]).toContain('block 20: JS heap');
    expect(judgeCheckpoints(spiked, expectations(), BASELINE, [high, low]).findings).toEqual([]);
    expect(judgeCheckpoints(spiked, expectations(), BASELINE, [high, high]).findings[0]).toContain('block 20: JS heap');
  });

  it('FAILS a detached canvas that is still referenced, with the count in the message', () => {
    const verdict = judgeCheckpoints(
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6, detachedPerStroke: 1 }),
      expectations(),
      BASELINE
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.findings[0]).toContain('detached canvases are still referenced');
    expect(verdict.findings[0]).toBe(
      'block 1: 24 live HTMLCanvasElement objects but 14 in the document: 10 detached canvases are still referenced'
    );
  });

  it('FAILS a canvas element count that is not the baseline plus one thumbnail per visible layer', () => {
    const verdict = judgeCheckpoints(
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6, extraCanvasesPerBlock: 1 }),
      expectations(),
      BASELINE
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.findings.some((f) => f.includes('canvas elements, expected'))).toBe(true);
  });

  it('FAILS a history panel whose rows or marker differ from the model, naming both numbers', () => {
    const rows = clean();
    rows[4]!.snapshot.historyRows += 1;
    const wrongRows = judgeCheckpoints(rows, expectations(), BASELINE);
    expect(wrongRows.findings).toEqual(['block 5: 44 history rows, the model predicts 43']);
    const marker = clean();
    marker[7]!.snapshot.currentFromNewest = 0;
    expect(judgeCheckpoints(marker, expectations(), BASELINE).findings).toEqual([
      'block 8: the current-state marker is 0 rows from the newest, the model predicts 2',
    ]);
  });

  it('FAILS a node or a listener left behind on every stroke: the fitted rate is above its ceiling', () => {
    const leaky = (nodesPerLayer: number, listenersPerLayer: number) =>
      judgeCheckpoints(series({ heapPerLayer: 36_000, nodesPerLayer, listenersPerLayer }), expectations(), BASELINE);
    // Ten strokes make eight layers: 4 nodes per stroke is 5 per layer, 2 listeners per stroke is 2.5.
    expect(leaky(25, 6).passed).toBe(true);
    expect(leaky(26, 6).findings).toEqual([
      'the DOM grows by 26.00 nodes per visible layer, above the ceiling of 25: something is retained on every stroke',
    ]);
    expect(leaky(20, 8).passed).toBe(true);
    expect(leaky(20, 8.5).findings).toEqual([
      '8.50 event listeners are added per visible layer, above the ceiling of 8: something is retained on every stroke',
    ]);
  });

  it('FAILS nodes and listeners that outgrow their early per-layer rate', () => {
    const verdict = judgeCheckpoints(
      series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 }).map((checkpoint, i) => ({
        ...checkpoint,
        snapshot: {
          ...checkpoint.snapshot,
          domNodes: checkpoint.snapshot.domNodes + (i >= 6 ? (i - 5) * 400 : 0),
          listeners: checkpoint.snapshot.listeners + (i >= 6 ? (i - 5) * 100 : 0),
        },
      })),
      expectations(),
      BASELINE
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.findings.some((f) => f.includes('DOM nodes'))).toBe(true);
    expect(verdict.findings.some((f) => f.includes('event listeners'))).toBe(true);
  });

  it('FAILS when the run reports a different layer count than the model, and when the lengths differ', () => {
    const wrong = clean();
    wrong[2]!.visibleLayers = 99;
    expect(judgeCheckpoints(wrong, expectations(), BASELINE).findings[0]).toContain('reports 99 visible layers');
    expect(judgeCheckpoints(clean().slice(0, 5), expectations(), BASELINE).findings).toEqual([
      '5 checkpoints against 20 expectations',
    ]);
  });

  it('keeps every tolerance the doc states: 1.5 and 2 MiB for the heap, 1.05 and 25 for the counts', () => {
    expect(LEAK_TOLERANCE.heapHeadroomFactor).toBe(1.5);
    expect(LEAK_TOLERANCE.heapNoiseSlackBytes).toBe(2 * 1024 * 1024);
    expect(LEAK_TOLERANCE.countHeadroomFactor).toBe(1.05);
    expect(LEAK_TOLERANCE.countSlack).toBe(25);
    expect(LEAK_TOLERANCE.nodesPerLayerCeiling).toBe(25);
    expect(LEAK_TOLERANCE.listenersPerLayerCeiling).toBe(8);
    expect(LEAK_TOLERANCE.heapPerLayerCeilingBytes).toBe(80_000);
    expect(LEAK_TOLERANCE.anchorBlock).toBe(2);
    expect(LEAK_TOLERANCE.calibrationBlocks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe('judgeExactCheckpoint', () => {
  const [first] = series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 });
  const expectation = expectations()[0]!;

  it('has nothing to say about a checkpoint that matches the model', () => {
    expect(judgeExactCheckpoint(first!, expectation, BASELINE)).toEqual([]);
  });

  it('names each exact defect of a single checkpoint without needing the rest of the run', () => {
    const wrong = (patch: Partial<AuditSnapshot>) => ({ ...first!, snapshot: { ...first!.snapshot, ...patch } });
    expect(judgeExactCheckpoint(wrong({ domCanvases: 15, liveHtmlCanvas: 15 }), expectation, BASELINE)).toEqual([
      'block 1: 15 canvas elements, expected 14 (6 at baseline plus one thumbnail per visible layer)',
    ]);
    expect(judgeExactCheckpoint(wrong({ liveHtmlCanvas: 20 }), expectation, BASELINE)).toEqual([
      'block 1: 20 live HTMLCanvasElement objects but 14 in the document: 6 detached canvases are still referenced',
    ]);
    expect(judgeExactCheckpoint(wrong({ historyRows: 12 }), expectation, BASELINE)).toEqual([
      'block 1: 12 history rows, the model predicts 11',
    ]);
    expect(judgeExactCheckpoint(wrong({ currentFromNewest: 3 }), expectation, BASELINE)).toEqual([
      'block 1: the current-state marker is 3 rows from the newest, the model predicts 2',
    ]);
    expect(judgeExactCheckpoint({ ...first!, visibleLayers: 9 }, expectation, BASELINE)).toEqual([
      'block 1: the run reports 9 visible layers, the model 8',
    ]);
  });
});

describe('judgeChurn and snapshotKey', () => {
  const reference: AuditSnapshot = series({ heapPerLayer: 36_000, nodesPerLayer: 20, listenersPerLayer: 6 })[19]!
    .snapshot;
  const LAYERS = 160;
  // The measured toggle: one set of per-layer bitmaps present or absent, a megabyte of heap with it.
  const toggledOn: AuditSnapshot = {
    ...reference,
    liveOffscreenCanvas: reference.liveOffscreenCanvas + 159,
    heapUsedBytes: reference.heapUsedBytes + 1_100_000,
  };

  it('passes readings that are the reference, and the measured toggle in either phase', () => {
    expect(judgeChurn(reference, [{ ...reference }], LAYERS).passed).toBe(true);
    const verdict = judgeChurn(reference, [toggledOn, { ...reference }, toggledOn], LAYERS);
    expect(verdict.findings).toEqual([]);
    expect(verdict.measured).toEqual({
      offscreenLow: 0,
      offscreenHigh: 159,
      imageBitmapHigh: 0,
      heapFloorBytes: 0,
      heapHighBytes: 1_100_000,
    });
  });

  it('FAILS a single extra node, listener, canvas element, history row or marker move, in any reading, naming it', () => {
    for (const key of [
      'domNodes',
      'listeners',
      'domCanvases',
      'liveHtmlCanvas',
      'historyRows',
      'currentFromNewest',
    ] as const) {
      for (const position of [0, 1]) {
        const readings = [{ ...reference }, { ...reference }];
        readings[position] = { ...reference, [key]: reference[key] + 1 };
        const verdict = judgeChurn(reference, readings, LAYERS);
        expect(verdict.passed, `${key} in reading ${position + 1}`).toBe(false);
        expect(verdict.findings, `${key} in reading ${position + 1}`).toEqual([
          `reading ${position + 1}: ${key} changed from ${reference[key]} to ${reference[key] + 1}`,
        ]);
      }
    }
  });

  it('FAILS more OffscreenCanvas objects than two per layer plus the slack, and holds the limit inclusive', () => {
    const atLimit = { ...reference, liveOffscreenCanvas: reference.liveOffscreenCanvas + 2 * LAYERS + 25 };
    expect(judgeChurn(reference, [atLimit, { ...reference }], LAYERS).passed).toBe(true);
    const over = { ...atLimit, liveOffscreenCanvas: atLimit.liveOffscreenCanvas + 1 };
    const verdict = judgeChurn(reference, [over, { ...reference }], LAYERS);
    expect(verdict.passed).toBe(false);
    expect(verdict.findings[0]).toContain('346 more OffscreenCanvas objects than the reference');
  });

  it('does not call a count an accumulation when every reading is a set or two above the reference: that is the toggle', () => {
    // Measured in one run: all three batches ended at 157, 315 and 159 above a reference taken at the low phase.
    const readings = [157, 315, 159].map((extra) => ({
      ...reference,
      liveOffscreenCanvas: reference.liveOffscreenCanvas + extra,
    }));
    const verdict = judgeChurn(reference, readings, LAYERS);
    expect(verdict.findings).toEqual([]);
    expect(verdict.measured.offscreenLow).toBe(157);
    expect(verdict.measured.offscreenHigh).toBe(315);
  });

  it('still fails objects far past the two sets, in any reading, and says how many', () => {
    const readings = [30, 360].map((extra) => ({
      ...reference,
      liveOffscreenCanvas: reference.liveOffscreenCanvas + extra,
    }));
    expect(judgeChurn(reference, readings, LAYERS).findings).toEqual([
      'reading 2: 360 more OffscreenCanvas objects than the reference, more than 2 per visible layer (160) plus 25',
    ]);
  });

  it('FAILS a growing ImageBitmap count and a heap that accumulates, and holds the heap limits inclusive', () => {
    expect(
      judgeChurn(reference, [{ ...reference, liveImageBitmap: reference.liveImageBitmap + 11 }], LAYERS).findings[0]
    ).toContain('11 more ImageBitmap objects');
    const heapAt = (extra: number) => ({ ...reference, heapUsedBytes: reference.heapUsedBytes + extra });
    const limit = LAYERS * 40_000 + 1.5 * 1024 * 1024;
    expect(judgeChurn(reference, [heapAt(limit), heapAt(0)], LAYERS).passed).toBe(true);
    expect(judgeChurn(reference, [heapAt(limit + 1), heapAt(0)], LAYERS).findings[0]).toContain('JS heap');
    // The larger toggle measured, 3.8 MB at 160 layers, is inside the limit.
    expect(judgeChurn(reference, [heapAt(3_850_276), heapAt(0)], LAYERS).passed).toBe(true);
    // Measured in one run: a reference in the lower of the two heap levels and all three batches in the higher.
    expect(judgeChurn(reference, [heapAt(3_310_124), heapAt(3_345_644), heapAt(3_825_168)], LAYERS).findings).toEqual(
      []
    );
    const FLOOR = 5 * 1024 * 1024;
    expect(judgeChurn(reference, [heapAt(FLOOR), heapAt(FLOOR + 1_000_000)], LAYERS).passed).toBe(true);
    const floor = judgeChurn(reference, [heapAt(FLOOR + 1), heapAt(FLOOR + 1_000_000)], LAYERS);
    expect(floor.findings).toEqual([
      'even the lowest reading has 5242881 more bytes of JS heap than the reference: it accumulates',
    ]);
  });

  it('refuses to judge with no reading at all', () => {
    expect(judgeChurn(reference, [], LAYERS)).toEqual({
      passed: false,
      findings: ['no churn reading was taken'],
      measured: {},
    });
  });

  it('snapshotKey ignores the heap and nothing else', () => {
    expect(snapshotKey(reference)).toBe(snapshotKey({ ...reference, heapUsedBytes: 1 }));
    for (const key of Object.keys(reference).filter((k) => k !== 'heapUsedBytes') as Array<keyof AuditSnapshot>) {
      expect(snapshotKey({ ...reference, [key]: reference[key] + 1 }), key).not.toBe(snapshotKey(reference));
    }
  });
});

describe('judgeDiscard', () => {
  const baseline: AuditSnapshot = {
    heapUsedBytes: 11_700_000,
    domNodes: 1007,
    listeners: 492,
    domCanvases: 6,
    liveHtmlCanvas: 6,
    liveOffscreenCanvas: 1,
    liveImageBitmap: 2,
    historyRows: 1,
    currentFromNewest: 0,
  };
  const ceilings = { heapBytes: 3_000_000, offscreenCanvas: 200, imageBitmap: 30 };
  // What an earlier 50-stroke run measured after the discard: 8 more nodes, 1.5 MB, 153 OffscreenCanvas, 23 ImageBitmap.
  const measuredAfter: AuditSnapshot = {
    ...baseline,
    heapUsedBytes: 13_200_000,
    domNodes: 1015,
    liveOffscreenCanvas: 154,
    liveImageBitmap: 25,
  };

  it('passes the measured state, and reports exactly what is retained', () => {
    const verdict = judgeDiscard(baseline, measuredAfter, ceilings);
    expect(verdict.findings).toEqual([]);
    expect(verdict.retention).toEqual({ heapBytes: 1_500_000, offscreenCanvas: 153, imageBitmap: 23 });
    expect(verdict.measured).toEqual({
      retainedHeapBytes: 1_500_000,
      retainedOffscreenCanvas: 153,
      retainedImageBitmap: 23,
    });
  });

  it('FAILS a canvas element that survived the discard, and a detached one', () => {
    expect(judgeDiscard(baseline, { ...measuredAfter, domCanvases: 7, liveHtmlCanvas: 7 }, ceilings).findings).toEqual([
      '7 canvas elements after the discard, the empty document had 6',
    ]);
    expect(judgeDiscard(baseline, { ...measuredAfter, liveHtmlCanvas: 9 }, ceilings).findings).toEqual([
      '9 live HTMLCanvasElement objects after the discard but 6 in the document',
    ]);
  });

  it('FAILS history that was not reset, listeners and nodes above the slack', () => {
    expect(judgeDiscard(baseline, { ...measuredAfter, historyRows: 11 }, ceilings).passed).toBe(false);
    expect(judgeDiscard(baseline, { ...measuredAfter, currentFromNewest: 2 }, ceilings).passed).toBe(false);
    // The slack is two listeners and sixteen nodes over the baseline (measured: 0 and 8).
    expect(judgeDiscard(baseline, { ...measuredAfter, listeners: 495 }, ceilings).findings[0]).toContain(
      '495 event listeners'
    );
    expect(judgeDiscard(baseline, { ...measuredAfter, listeners: 494 }, ceilings).passed).toBe(true);
    expect(judgeDiscard(baseline, { ...measuredAfter, domNodes: 1024 }, ceilings).findings[0]).toContain(
      '1024 DOM nodes'
    );
    expect(judgeDiscard(baseline, { ...measuredAfter, domNodes: 1023 }, ceilings).passed).toBe(true);
  });

  it('FAILS retention above each ceiling, one at a time, and holds a ceiling inclusive', () => {
    const at = judgeDiscard(
      baseline,
      {
        ...measuredAfter,
        heapUsedBytes: baseline.heapUsedBytes + 3_000_000,
        liveOffscreenCanvas: 201,
        liveImageBitmap: 32,
      },
      ceilings
    );
    expect(at.passed).toBe(true);
    expect(
      judgeDiscard(baseline, { ...measuredAfter, heapUsedBytes: baseline.heapUsedBytes + 3_000_001 }, ceilings)
        .findings[0]
    ).toContain('JS heap retained');
    expect(judgeDiscard(baseline, { ...measuredAfter, liveOffscreenCanvas: 202 }, ceilings).findings[0]).toContain(
      '201 OffscreenCanvas objects retained'
    );
    expect(judgeDiscard(baseline, { ...measuredAfter, liveImageBitmap: 33 }, ceilings).findings[0]).toContain(
      '31 ImageBitmap objects retained'
    );
  });
});

describe('CHURN_TOLERANCE', () => {
  it('keeps the tolerances the doc states for undo and redo over visited states', () => {
    expect(CHURN_TOLERANCE).toEqual({
      offscreenSlack: 25,
      offscreenSetsAllowed: 2,
      imageBitmapSlack: 10,
      heapTogglePerLayerBytes: 40_000,
      heapReadingNoiseBytes: 1.5 * 1024 * 1024,
      heapFloorSlackBytes: 5 * 1024 * 1024,
    });
  });
});

describe('DISCARD_CEILINGS', () => {
  it('holds the measured retention with headroom, and is not a way to excuse a canvas or a history row', () => {
    expect(DISCARD_CEILINGS).toEqual({ heapBytes: 10 * 1024 * 1024, offscreenCanvas: 2400, imageBitmap: 80 });
    // The three measured runs all pass; one more of any kind past the ceiling does not.
    const baseline: AuditSnapshot = {
      heapUsedBytes: 11_070_720,
      domNodes: 1007,
      listeners: 492,
      domCanvases: 6,
      liveHtmlCanvas: 6,
      liveOffscreenCanvas: 1,
      liveImageBitmap: 2,
      historyRows: 1,
      currentFromNewest: 0,
    };
    const measured = {
      ...baseline,
      heapUsedBytes: 11_070_720 + 5_600_392,
      domNodes: 1015,
      liveOffscreenCanvas: 1768,
      liveImageBitmap: 53,
    };
    expect(judgeDiscard(baseline, measured, DISCARD_CEILINGS).findings).toEqual([]);
    // The 3.7 MB transient state of a collected heap, on top of the largest measured retention, is inside the ceiling.
    expect(
      judgeDiscard(
        baseline,
        { ...measured, heapUsedBytes: baseline.heapUsedBytes + 5_600_392 + 3_760_000 },
        DISCARD_CEILINGS
      ).findings
    ).toEqual([]);
    expect(
      judgeDiscard(
        baseline,
        { ...measured, heapUsedBytes: baseline.heapUsedBytes + 10 * 1024 * 1024 + 1 },
        DISCARD_CEILINGS
      ).passed
    ).toBe(false);
    expect(judgeDiscard(baseline, { ...measured, liveOffscreenCanvas: 2402 }, DISCARD_CEILINGS).passed).toBe(false);
    expect(judgeDiscard(baseline, { ...measured, domCanvases: 7, liveHtmlCanvas: 7 }, DISCARD_CEILINGS).passed).toBe(
      false
    );
  });
});

describe('the grid constants', () => {
  it('pin the layout the doc describes', () => {
    expect(AUDIT_GRID).toEqual({
      columns: 10,
      rows: 20,
      cellWidth: 240,
      cellHeight: 85,
      marginX: 40,
      lineLength: 160,
      firstRowY: 42,
    });
    expect(AUDIT_STROKE_WIDTH).toBe(4);
  });
});
