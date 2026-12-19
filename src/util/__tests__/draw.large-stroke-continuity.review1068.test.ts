// WHERE: new file src/util/__tests__/draw.large-stroke-continuity.additions.test.ts (or paste the three `it`s into
// src/util/__tests__/draw.large-stroke-continuity.test.ts, reusing its `recordingContext`/`penArgs`/`render`).
// Standalone on purpose: it carries its own recorder so it needs nothing from the card's file.
// Review of PEWORK-1068. Each test passes at HEAD b45c784fb and fails on the named mutant (see the review report):
//   - solid Pen with a stale lineDash ............ T05 (setupDrawCtx honours lineDash without the penType guard)
//   - draw() at backingScale 2 ................... T08 (setTransform(1,...)) and T09 (raster allocated at 1x)
//   - Spray fills every dab ...................... S03 (ctx.fill() removed)
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawLine } from '../draw.ts';
import { draw, setupDrawCtx, type DrawToolArgs } from '../../tools/draw.ts';
import type { Point } from '../../contexts/general-types.ts';

type Op = { op: string; args?: number[]; dash?: number[]; cap?: string };

function recorder() {
  const ops: Op[] = [];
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
    beginPath: () => ops.push({ op: 'beginPath' }),
    moveTo: () => ops.push({ op: 'moveTo' }),
    lineTo: () => ops.push({ op: 'lineTo' }),
    bezierCurveTo: () => ops.push({ op: 'bezierCurveTo' }),
    stroke: () => ops.push({ op: 'stroke', dash: [...dash], cap: ctx.lineCap }),
    arc: () => ops.push({ op: 'arc' }),
    fill: () => ops.push({ op: 'fill' }),
    fillRect: () => ops.push({ op: 'fillRect' }),
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    setTransform: (...args: number[]) => ops.push({ op: 'setTransform', args }),
    save: () => undefined,
    restore: () => undefined,
    drawImage: () => undefined,
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

const path = (count: number): Point[] =>
  Array.from({ length: count }, (_, i) => ({ x: 100 + i * 40, y: 200 + (i % 2 ? 30 : -30) }));

const args = (overrides: Partial<DrawToolArgs>): DrawToolArgs => ({
  toolName: 'draw',
  penType: 'pen',
  color: '#000000',
  alpha: 1,
  lineWidth: 500,
  lineDash: null,
  points: path(7),
  ...overrides,
});

describe('solid Draw Pen: extra pins found by the PEWORK-1068 review', () => {
  afterEach(() => vi.restoreAllMocks());

  it('strokes a solid Pen without a dash even when its args still carry a dash pair', () => {
    // A contaminated legacy preset can leave `lineDash` on a solid Pen (Draw.tsx normalises it on the next toolbar event).
    // A solid Pen that honoured it would leave the dashed gaps this card is about inside a "solid" stroke.
    const { ctx, ops } = recorder();
    const solidWithStaleDash = args({ penType: 'pen', lineDash: [5, 30] });
    setupDrawCtx(ctx, solidWithStaleDash);
    drawLine({ args: solidWithStaleDash, ctx });
    const strokes = ops.filter((o) => o.op === 'stroke');
    expect(strokes).toHaveLength(1);
    expect(strokes[0]).toMatchObject({ dash: [], cap: 'round' });
  });

  it('commits at the backing scale: raster allocated at size x scale and the path drawn under a scale transform', () => {
    // Unit tests otherwise run at scale 1, so a commit raster allocated at 1x, or a path drawn without the scale
    // transform, would only be seen by the 2x e2e run. A hi-DPI hole-free stroke depends on both.
    const { ctx, ops } = recorder();
    vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockReturnValue(
      ctx as unknown as OffscreenCanvasRenderingContext2D
    );

    const [canvas] = draw({ size: { width: 300, height: 200 }, backingScale: 2 })(args({}));

    expect(canvas.width).toBe(600);
    expect(canvas.height).toBe(400);
    const firstPathOp = ops.findIndex((o) => o.op === 'beginPath');
    expect(firstPathOp).toBeGreaterThan(-1);
    const transforms = ops.slice(0, firstPathOp).filter((o) => o.op === 'setTransform');
    expect(transforms).toEqual([{ op: 'setTransform', args: [2, 0, 0, 2, 0, 0] }]);
  });

  it('Spray control: every dab is filled, not only traced', () => {
    const { ctx, ops } = recorder();
    const spray = args({ penType: 'spray', alpha: 0.5, points: path(5) });
    setupDrawCtx(ctx, spray);
    drawLine({ args: spray, ctx });
    expect(ops.filter((o) => o.op === 'arc')).toHaveLength(5);
    expect(ops.filter((o) => o.op === 'fill')).toHaveLength(5);
  });
});
