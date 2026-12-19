import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawLine, pointsBoundingPosOutward } from '../draw.ts';
import { draw, setupDrawCtx, type DrawToolArgs, type PenType } from '../../tools/draw.ts';
import { PAINT_SIZE_MAX } from '../../tools/brush.ts';
import type { Point } from '../../contexts/general-types.ts';

/**
 * PEWORK-1068: a user reported holes in a solid Draw stroke at large brush sizes. NOT REPRODUCED on
 * GPU-rasterised Chromium (Apple GPU, DPR 2). Interior antialiasing seams DO reproduce on software
 * raster (headless Chromium) for self-overlapping or jittered paths, at Size 10 to 300: a separate
 * defect of the engine's antialiasing of self-overlapping outlines, NOT fixed here, with no production
 * change. This file does not resolve the card. It pins the properties of the solid Pen command stream
 * that keep the app's own geometry free of gaps, at the common size and at the largest the Size slider
 * offers, so a later change that introduces one is caught before it reaches a raster:
 *
 * - one connected subpath: exactly one `beginPath`, one `moveTo`, one `stroke`, and no second subpath;
 * - a solid, round tip: empty dash, round cap and join, the slider's width unchanged;
 * - the crop the commit and the preview rasterize into contains the whole stroke, so no edge is cut;
 * - the cost of a stroke is O(points), the same at Size 10 and at Size 500;
 * - a recorded stroke replays the exact command stream it always did.
 *
 * Dashed Pen and Spray are the controls: their gaps and falloff are intentional and stay distinct.
 * The raster half (real pixels, preview against commit, Undo and Redo) is
 * `e2e/draw-large-stroke-continuity.spec.ts`.
 */

type Command =
  | { op: 'beginPath' }
  | { op: 'moveTo'; x: number; y: number }
  | { op: 'lineTo'; x: number; y: number }
  | { op: 'bezierCurveTo'; c1: Point; c2: Point; to: Point }
  | {
      op: 'stroke';
      lineWidth: number;
      lineCap: string;
      lineJoin: string;
      dash: number[];
      alpha: number;
      composite: string;
    }
  | { op: 'arc'; x: number; y: number; r: number }
  | { op: 'fill' }
  | { op: 'fillRect'; x: number; y: number; w: number; h: number };

/**
 * A recording 2D context. It keeps the state `setupDrawCtx` writes and snapshots it at `stroke()`, so a
 * test reads the state the stroke was actually drawn with, not the last value written.
 */
function recordingContext() {
  const commands: Command[] = [];
  let dash: number[] = [];
  const ctx = {
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    strokeStyle: '#000',
    fillStyle: '#000',
    imageSmoothingEnabled: true,
    setLineDash: (pattern: number[]) => {
      dash = [...pattern];
    },
    getLineDash: () => [...dash],
    beginPath: () => commands.push({ op: 'beginPath' }),
    moveTo: (x: number, y: number) => commands.push({ op: 'moveTo', x, y }),
    lineTo: (x: number, y: number) => commands.push({ op: 'lineTo', x, y }),
    bezierCurveTo: (c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number) =>
      commands.push({ op: 'bezierCurveTo', c1: { x: c1x, y: c1y }, c2: { x: c2x, y: c2y }, to: { x, y } }),
    stroke: () =>
      commands.push({
        op: 'stroke',
        lineWidth: ctx.lineWidth,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        dash: [...dash],
        alpha: ctx.globalAlpha,
        composite: ctx.globalCompositeOperation,
      }),
    arc: (x: number, y: number, r: number) => commands.push({ op: 'arc', x, y, r }),
    fill: () => commands.push({ op: 'fill' }),
    fillRect: (x: number, y: number, w: number, h: number) => commands.push({ op: 'fillRect', x, y, w, h }),
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    save: () => undefined,
    restore: () => undefined,
    setTransform: () => undefined,
    drawImage: () => undefined,
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, commands };
}

const COMMON_SIZE = 10;
const LARGE_SIZES = [300, PAINT_SIZE_MAX] as const;

/** Input paths in document pixels, written from their shapes, not from the renderer. */
const line = (count: number, from: Point, to: Point): Point[] =>
  Array.from({ length: count }, (_, i) => ({
    x: from.x + ((to.x - from.x) * i) / (count - 1),
    y: from.y + ((to.y - from.y) * i) / (count - 1),
  }));
const sine = (count: number): Point[] =>
  Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return { x: 200 + 1200 * t, y: 600 + 350 * Math.sin(t * Math.PI * 3) };
  });
/** A back-and-forth scribble whose turns are tighter than half of the large widths. */
const scribble = (count: number): Point[] =>
  Array.from({ length: count }, (_, i) => ({ x: 250 + i * 28, y: 600 + (i % 2 ? 230 : -230) }));

const PATHS: Record<string, Point[]> = {
  'straight dense': line(400, { x: 150, y: 600 }, { x: 1450, y: 600 }),
  'straight sparse': line(6, { x: 150, y: 600 }, { x: 1450, y: 600 }),
  'diagonal dense': line(400, { x: 150, y: 150 }, { x: 1450, y: 1050 }),
  'diagonal sparse': line(6, { x: 150, y: 150 }, { x: 1450, y: 1050 }),
  'curve dense': sine(300),
  'curve sparse': sine(14),
  scribble: scribble(40),
  'off the top edge': line(120, { x: -100, y: 20 }, { x: 1700, y: 60 }),
};

const penArgs = (points: Point[], lineWidth: number, penType: PenType = 'pen'): DrawToolArgs => ({
  toolName: 'draw',
  penType,
  color: '#000000',
  alpha: 1,
  lineWidth,
  lineDash: penType === 'pen-dashed' ? [5, 30] : null,
  points,
});

function render(args: DrawToolArgs) {
  const { ctx, commands } = recordingContext();
  setupDrawCtx(ctx, args);
  drawLine({ args, ctx });
  return commands;
}

/** Cubic Bezier point, evaluated from the Bernstein form. */
function cubicAt(p0: Point, c1: Point, c2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
  };
}

/** Flatten the recorded path into points no further apart than `step` along each segment's chord hull. */
function flatten(commands: Command[], step = 2): Point[] {
  const out: Point[] = [];
  let current: Point | null = null;
  for (const command of commands) {
    if (command.op === 'moveTo') {
      current = { x: command.x, y: command.y };
      out.push(current);
    } else if (command.op === 'lineTo' && current) {
      const to = { x: command.x, y: command.y };
      const n = Math.max(1, Math.ceil(Math.hypot(to.x - current.x, to.y - current.y) / step));
      for (let i = 1; i <= n; i++)
        out.push({ x: current.x + ((to.x - current.x) * i) / n, y: current.y + ((to.y - current.y) * i) / n });
      current = to;
    } else if (command.op === 'bezierCurveTo' && current) {
      const hull =
        Math.hypot(command.c1.x - current.x, command.c1.y - current.y) +
        Math.hypot(command.c2.x - command.c1.x, command.c2.y - command.c1.y) +
        Math.hypot(command.to.x - command.c2.x, command.to.y - command.c2.y);
      const n = Math.max(1, Math.ceil(hull / step));
      for (let i = 1; i <= n; i++) out.push(cubicAt(current, command.c1, command.c2, command.to, i / n));
      current = command.to;
    }
  }
  return out;
}

describe('solid Draw Pen continuity at the common and the largest sizes (PEWORK-1068)', () => {
  it('offers 500 as the largest Size, the value this file calls the maximum', () => {
    expect(PAINT_SIZE_MAX).toBe(500);
  });

  for (const [name, points] of Object.entries(PATHS)) {
    for (const lineWidth of [COMMON_SIZE, ...LARGE_SIZES]) {
      it(`${name} at Size ${lineWidth} is one connected, solid, round subpath`, () => {
        const commands = render(penArgs(points, lineWidth));

        // One subpath: a second `moveTo` or `beginPath` would start a new piece and leave a gap
        // between the pieces' caps; a second `stroke` would double-blend wherever two strokes overlap.
        expect(commands.filter((c) => c.op === 'beginPath')).toHaveLength(1);
        expect(commands.filter((c) => c.op === 'moveTo')).toHaveLength(1);
        expect(commands[0]).toEqual({ op: 'beginPath' });
        expect(commands[1]).toEqual({ op: 'moveTo', x: points[0].x, y: points[0].y });
        const strokes = commands.filter((c) => c.op === 'stroke');
        expect(strokes).toHaveLength(1);
        expect(commands[commands.length - 1]).toBe(strokes[0]);

        // Solid round tip at the slider's own width: no dash, no butt cap, no miter join.
        expect(strokes[0]).toEqual({
          op: 'stroke',
          lineWidth,
          lineCap: 'round',
          lineJoin: 'round',
          dash: [],
          alpha: 1,
          composite: 'source-over',
        });

        // The path visits every sample the pointer delivered: each Bezier ends on an even sample and
        // bends toward the odd one between, and a trailing pair is joined with straight lines. So the
        // subpath starts at the first sample and ends at the last, with no sample dropped from its ends.
        const segments = commands.filter((c) => c.op === 'bezierCurveTo' || c.op === 'lineTo');
        expect(segments.length).toBeGreaterThan(0);
        const last = segments[segments.length - 1];
        const end = last.op === 'bezierCurveTo' ? last.to : { x: last.x, y: last.y };
        expect(end).toEqual(points[points.length - 1]);
      });

      it(`${name} at Size ${lineWidth} fits the raster crop that commit and preview draw into`, () => {
        const commands = render(penArgs(points, lineWidth));
        const crop = pointsBoundingPosOutward({ points, lineWidth });
        const radius = lineWidth / 2;
        // Tolerance for the float error of flattening only; the crop's real margin is checked below.
        const epsilon = 1e-6;
        for (const p of flatten(commands)) {
          expect(p.x - radius).toBeGreaterThanOrEqual(crop.x - epsilon);
          expect(p.y - radius).toBeGreaterThanOrEqual(crop.y - epsilon);
          expect(p.x + radius).toBeLessThanOrEqual(crop.x + crop.width + epsilon);
          expect(p.y + radius).toBeLessThanOrEqual(crop.y + crop.height + epsilon);
        }
      });

      it(`${name} at Size ${lineWidth} pads the crop by the full line width, not by the radius`, () => {
        const crop = pointsBoundingPosOutward({ points, lineWidth });
        const xs = points.map((p) => p.x);
        const ys = points.map((p) => p.y);
        // Padding is the whole width, rounded outward by less than one pixel: a half-width pad would
        // leave each margin short by lineWidth / 2 >= 5 pixels, far outside this one-pixel window.
        const margins = [
          Math.min(...xs) - crop.x,
          Math.min(...ys) - crop.y,
          crop.x + crop.width - Math.max(...xs),
          crop.y + crop.height - Math.max(...ys),
        ];
        for (const margin of margins) {
          expect(margin).toBeGreaterThanOrEqual(lineWidth);
          expect(margin).toBeLessThan(lineWidth + 1);
        }
      });
    }

    it(`${name}: the stroke costs O(points), the same at Size ${COMMON_SIZE} and Size ${PAINT_SIZE_MAX}`, () => {
      const small = render(penArgs(points, COMMON_SIZE));
      const large = render(penArgs(points, PAINT_SIZE_MAX));
      expect(large.length).toBe(small.length);
      // n >= 3 samples make floor((n - 1) / 2) curves and one closing line when n - 1 is odd, plus
      // beginPath, moveTo and stroke: 3 + ceil((n - 1) / 2) commands, whatever the size.
      expect(large.length).toBe(3 + Math.ceil((points.length - 1) / 2));
    });
  }

  it('keeps a recorded stroke replaying the command stream it was recorded with', () => {
    // Hand-written from the smoothing contract: curves end on samples 2, 4, ... and take the sample
    // before as their second control point and the curve's own start as the first; a trailing sample is a line.
    const recorded = Object.freeze({
      ...penArgs(
        [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 20, y: 10 },
          { x: 30, y: 10 },
          { x: 40, y: 0 },
          { x: 50, y: 5 },
        ],
        PAINT_SIZE_MAX
      ),
    });
    const commands = render(recorded);
    expect(commands.slice(0, -1)).toEqual([
      { op: 'beginPath' },
      { op: 'moveTo', x: 0, y: 0 },
      { op: 'bezierCurveTo', c1: { x: 0, y: 0 }, c2: { x: 10, y: 0 }, to: { x: 20, y: 10 } },
      { op: 'bezierCurveTo', c1: { x: 20, y: 10 }, c2: { x: 30, y: 10 }, to: { x: 40, y: 0 } },
      { op: 'lineTo', x: 50, y: 5 },
    ]);
  });

  it('replays a recorded stroke with repeated samples without dropping them', () => {
    // A held mouse repeats its position; recorded strokes carry those repeats and must keep their
    // pairing. Removing a repeat would shift every later curve onto other control points.
    const recorded = Object.freeze(
      penArgs(
        [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 0 },
          { x: 20, y: 10 },
          { x: 30, y: 10 },
          { x: 30, y: 10 },
          { x: 40, y: 0 },
        ],
        PAINT_SIZE_MAX
      )
    );
    expect(render(recorded).slice(0, -1)).toEqual([
      { op: 'beginPath' },
      { op: 'moveTo', x: 0, y: 0 },
      { op: 'bezierCurveTo', c1: { x: 0, y: 0 }, c2: { x: 10, y: 0 }, to: { x: 10, y: 0 } },
      { op: 'bezierCurveTo', c1: { x: 10, y: 0 }, c2: { x: 20, y: 10 }, to: { x: 30, y: 10 } },
      { op: 'bezierCurveTo', c1: { x: 30, y: 10 }, c2: { x: 30, y: 10 }, to: { x: 40, y: 0 } },
    ]);
  });

  describe('the commit processor', () => {
    afterEach(() => vi.restoreAllMocks());

    it('rasterizes a large stroke with the same commands the overlay previews', () => {
      const points = PATHS['curve sparse'];
      const args = penArgs(points, PAINT_SIZE_MAX);
      const recorder = recordingContext();
      vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockReturnValue(
        recorder.ctx as unknown as OffscreenCanvasRenderingContext2D
      );

      draw({ size: { width: 1, height: 1 } })(args);

      expect(recorder.commands).toEqual(render(args));
    });
  });

  describe('controls: the intentional texture of the other pens stays distinct', () => {
    it('Dashed Pen strokes the same single subpath with its dash pattern and square caps', () => {
      const commands = render(penArgs(PATHS['straight dense'], PAINT_SIZE_MAX, 'pen-dashed'));
      const strokes = commands.filter((c) => c.op === 'stroke');
      expect(strokes).toHaveLength(1);
      expect(strokes[0]).toMatchObject({ dash: [5, 30], lineCap: 'square', lineJoin: 'round' });
    });

    it('a solid Pen after a Dashed Pen on one shared context strokes without the dash', () => {
      const { ctx, commands } = recordingContext();
      const dashed = penArgs(PATHS['straight sparse'], PAINT_SIZE_MAX, 'pen-dashed');
      setupDrawCtx(ctx, dashed);
      drawLine({ args: dashed, ctx });
      const solid = penArgs(PATHS['straight sparse'], PAINT_SIZE_MAX);
      setupDrawCtx(ctx, solid);
      drawLine({ args: solid, ctx });
      const strokes = commands.filter((c) => c.op === 'stroke');
      expect(strokes.map((s) => s.op === 'stroke' && s.dash)).toEqual([[5, 30], []]);
    });

    it('Spray deposits one soft dab per sample instead of a stroked path', () => {
      const points = PATHS['straight sparse'];
      const commands = render({ ...penArgs(points, PAINT_SIZE_MAX, 'spray'), alpha: 0.5 });
      expect(commands.filter((c) => c.op === 'stroke')).toHaveLength(0);
      expect(commands.filter((c) => c.op === 'moveTo')).toHaveLength(0);
      expect(commands.filter((c) => c.op === 'arc')).toEqual(
        points.map((p) => ({ op: 'arc', x: p.x, y: p.y, r: PAINT_SIZE_MAX / 2 }))
      );
    });
  });
});
