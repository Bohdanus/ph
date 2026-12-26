import { describe, expect, it, vi } from 'vitest';
import { convertTextKind } from '../textConvert.ts';
import { layoutText, renderText, resolveTextStyle, type TextToolArgs } from '../text.ts';
import { calculateNewRect } from '../../util/rect.ts';
import { TEXT_PADDING } from '../../util/constants.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';

/**
 * A fixed leading against an independent model of the stated behaviour:
 *
 * - the first baseline is where it is without a fixed leading: padding plus the font's ascent below the box top;
 * - each further line is one leading lower;
 * - a box that holds n lines is the box one line has, plus n - 1 leadings, and the box one line has is the
 *   taller of the ratio's line and the ink;
 * - with no fixed leading the step is the size times the ratio, and n lines take the taller of n steps and the ink.
 *
 * The context measures with a width TABLE, not a flat width per character, and ink that follows the size in
 * `ctx.font`: 0.9em above the baseline and 0.2em below. Set KK_LEADING_CASES for a heavier sweep.
 */

const CASES = Number(process.env.KK_LEADING_CASES ?? 120);
const IMAGE = { width: 4000, height: 3000 };
const WIDTHS: Record<string, number> = { ' ': 4, i: 3, l: 3, '.': 3, m: 14, w: 14, M: 14, W: 14 };
const ASCENT_EM = 0.9;
const DESCENT_EM = 0.2;

type Call = { line: string; x: number; y: number };

/** A context that records where every line is drawn, through the translate and rotate the renderer applies. */
function makeContext() {
  const calls: Call[] = [];
  const strokes: number[][] = [];
  let m = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const mul = (a: number[], b: number[]) => [
    a[0]! * b[0]! + a[2]! * b[1]!,
    a[1]! * b[0]! + a[3]! * b[1]!,
    a[0]! * b[2]! + a[2]! * b[3]!,
    a[1]! * b[2]! + a[3]! * b[3]!,
    a[0]! * b[4]! + a[2]! * b[5]! + a[4]!,
    a[1]! * b[4]! + a[3]! * b[5]! + a[5]!,
  ];
  const ctx: CanvasRenderingContext2D = makeMockCtx({
    measureText: vi.fn((value: string) => {
      const size = Number(/([\d.]+)px/.exec(ctx.font)?.[1]);
      return {
        width: [...value].reduce((total, ch) => total + (WIDTHS[ch] ?? 8), 0),
        fontBoundingBoxAscent: size * ASCENT_EM,
        fontBoundingBoxDescent: size * DESCENT_EM,
        actualBoundingBoxAscent: size * 0.7,
      } as TextMetrics;
    }),
    save: vi.fn(() => void stack.push(m)),
    restore: vi.fn(() => void (m = stack.pop() ?? m)),
    translate: vi.fn((e: number, f: number) => void (m = mul(m, [1, 0, 0, 1, e, f]))),
    rotate: vi.fn((a: number) => void (m = mul(m, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]))),
    fillText: vi.fn((line: string, x: number, y: number) => {
      calls.push({ line, x: m[0]! * x + m[2]! * y + m[4]!, y: m[1]! * x + m[3]! * y + m[5]! });
    }),
    strokeRect: vi.fn((...rect: number[]) => void strokes.push(rect)),
  });
  return { ctx, calls, strokes };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

/** The model. `leading` undefined is ratio mode. */
const inkOf = (size: number) => (ASCENT_EM + DESCENT_EM) * size;
const stepOf = (size: number, ratio: number, leading?: number) => leading ?? size * ratio;
function heightOf(lines: number, size: number, ratio: number, leading?: number) {
  const body =
    leading === undefined
      ? Math.max(lines * size * ratio, inkOf(size))
      : Math.max(size * ratio, inkOf(size)) + (lines - 1) * leading;
  return body + 2 * TEXT_PADDING;
}

const WORDS = ['alpha', 'be', 'mmm', 'i', 'wow', 'quick', 'fox', 'jumps', 'lll'];
function randomText(rand: () => number) {
  const lines = 1 + Math.floor(rand() * 4);
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    const words = Math.floor(rand() * 7);
    out.push(Array.from({ length: words }, () => pick(rand, WORDS)).join(rand() < 0.15 ? '  ' : ' '));
  }
  return out.join('\n') + (rand() < 0.2 ? '\n' : '') || 'alpha';
}

const base = (over: Partial<TextToolArgs>): TextToolArgs => ({
  toolName: 'text',
  text: 'one\ntwo\nthree',
  align: 'left',
  bold: false,
  italic: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 20,
  lineHeight: 1.2,
  ...over,
});

describe('fixed leading: a model of the line step and the box', () => {
  it('places every line, sizes the box, and decides the overflow icon as the model does (seeded)', () => {
    const rand = mulberry32(1319);
    let fixed = 0;
    let rotated = 0;
    for (let n = 0; n < CASES; n += 1) {
      const size = pick(rand, [12, 20, 33]);
      const ratio = pick(rand, [0.5, 1.2, 2.25]);
      const leading = pick(rand, [undefined, 0.4 * size, size, size * ratio, 1.7 * size, 3 * size, 13.37]);
      const kind = pick(rand, ['point', 'paragraph'] as const);
      const align = pick(rand, ['left', 'center', 'right'] as const);
      const angle = pick(rand, [0, 0, 30, -90]);
      const text = randomText(rand);
      const innerWidth = 60 + Math.floor(rand() * 100);
      const cx = 1500 + Math.floor(rand() * 1000);
      const cy = 1200 + Math.floor(rand() * 600);
      const drag = { x1: cx, y1: cy, x2: cx + innerWidth + 2 * TEXT_PADDING, y2: cy + 20 };
      const click = { x1: cx, y1: cy, x2: cx, y2: cy };
      const args = base({
        fontSize: size,
        lineHeight: ratio,
        kind,
        align,
        angle,
        text,
        ...(leading === undefined ? {} : { leading }),
      });
      const label = JSON.stringify({ n, size, ratio, leading, kind, align, angle, text });
      if (leading !== undefined) fixed += 1;
      if (angle) rotated += 1;

      const { ctx, calls, strokes } = makeContext();
      const canvasRef = { current: { getContext: () => ctx } as unknown as HTMLCanvasElement };
      const placed = { ...args, rect: kind === 'point' ? click : drag };
      const lines = layoutText(ctx, resolveTextStyle(placed), text, kind === 'point' ? Infinity : innerWidth).lines
        .length;

      // the box
      const box = calculateNewRect(placed, canvasRef, IMAGE)!;
      const need = heightOf(lines, size, ratio, leading);
      if (kind === 'point') {
        expect(box.y2 - box.y1, label).toBeCloseTo(need, 6);
        expect((box.y1 + box.y2) / 2, label).toBeCloseTo(cy, 6);
      } else {
        expect(box.y2 - box.y1, label).toBeCloseTo(Math.max(20, need), 6);
      }

      // the lines, through the rotation about the box centre
      renderText(ctx, { ...args, rect: box });
      expect(calls, label).toHaveLength(lines);
      const centre = { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 };
      const turn = (angle * Math.PI) / 180;
      calls.forEach((call, index) => {
        const local = box.y1 + TEXT_PADDING + ASCENT_EM * size + index * stepOf(size, ratio, leading);
        // the model's own x for a line drawn left aligned is the left padding; only y is under test here
        const dx = call.x - centre.x;
        const dy = call.y - centre.y;
        const unturnedY = Math.sin(-turn) * dx + Math.cos(-turn) * dy + centre.y;
        expect(unturnedY, `${label} line ${index}`).toBeCloseTo(local, 6);
      });

      // the overflow icon, for a box shorter or taller than the model's need by a hair
      if (kind === 'paragraph') {
        for (const [h, expected] of [
          [need - 0.5, true],
          [need + 0.5, false],
        ] as const) {
          strokes.length = 0;
          renderText(ctx, { ...args, rect: { ...drag, y2: drag.y1 + h } }, { overflowIndicator: true });
          expect(strokes.length > 0, `${label} box ${h}`).toBe(expected);
        }
      }
    }
    expect(fixed).toBeGreaterThan(CASES / 3);
    expect(rotated).toBeGreaterThan(CASES / 4);
  });

  it('holds the last line of a small leading inside the box, and a leading equal to the ratio step moves no line', () => {
    // 20px type: ink 22. Ratio 0.5 steps 10, a fixed 8 steps 8.
    const { ctx, calls } = makeContext();
    const canvasRef = { current: { getContext: () => ctx } as unknown as HTMLCanvasElement };
    const small = base({
      lineHeight: 0.5,
      leading: 8,
      text: 'a\nb\nc\nd',
      rect: { x1: 100, y1: 100, x2: 100, y2: 100 },
    });
    const box = calculateNewRect(small, canvasRef, IMAGE)!;
    // max(10, 22) + 3 * 8 + 10
    expect(box.y2 - box.y1).toBeCloseTo(56, 9);
    renderText(ctx, { ...small, rect: box });
    const lastBaseline = calls.at(-1)!.y;
    expect(lastBaseline + DESCENT_EM * 20).toBeLessThanOrEqual(box.y2 - TEXT_PADDING + 1e-9);

    const same = makeContext();
    const ratio = base({ lineHeight: 1.5, text: 'a\nb\nc', rect: { x1: 5, y1: 5, x2: 200, y2: 300 } });
    renderText(same.ctx, ratio);
    const first = same.calls.map((call) => call.y);
    same.calls.length = 0;
    renderText(same.ctx, { ...ratio, leading: 30 });
    expect(same.calls.map((call) => call.y)).toEqual(first);
  });

  it('keeps the box of a lone line and of an empty draft as the ratio gives it', () => {
    const { ctx } = makeContext();
    const canvasRef = { current: { getContext: () => ctx } as unknown as HTMLCanvasElement };
    const click = { x1: 300, y1: 300, x2: 300, y2: 300 };
    for (const text of ['', 'one line']) {
      for (const leading of [undefined, 3, 90]) {
        const args = base({
          fontSize: 20,
          lineHeight: 1.5,
          text,
          rect: click,
          ...(leading === undefined ? {} : { leading }),
        });
        const box = calculateNewRect(args, canvasRef, IMAGE)!;
        expect(box.y2 - box.y1, `${JSON.stringify({ text, leading })}`).toBeCloseTo(30 + 2 * TEXT_PADDING, 9);
      }
    }
  });

  it('draws values that are not a usable number as the ratio does, and folds the rest into the range', () => {
    const ys = (leading: unknown) => {
      const { ctx, calls } = makeContext();
      renderText(
        ctx,
        base({
          rect: { x1: 0, y1: 0, x2: 300, y2: 300 },
          ...(leading === 'ABSENT' ? {} : { leading: leading as number }),
        })
      );
      return calls.map((call) => call.y);
    };
    const ratioYs = ys('ABSENT');
    for (const junk of [
      undefined,
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '30',
      true,
      {},
      [],
    ]) {
      expect(ys(junk), String(junk)).toEqual(ratioYs);
    }
    const steps = (values: number[]) => values.slice(1).map((y, index) => y - values[index]!);
    expect(steps(ys(0))[0]).toBeCloseTo(0.01, 9);
    expect(steps(ys(-3))[0]).toBeCloseTo(0.01, 9);
    expect(steps(ys(0.01))[0]).toBeCloseTo(0.01, 9);
    expect(steps(ys(0.0099))[0]).toBeCloseTo(0.01, 9);
    expect(steps(ys(4999.99))[0]).toBeCloseTo(4999.99, 6);
    expect(steps(ys(4999.995))[0]).toBeCloseTo(4999.99, 6);
    expect(steps(ys(1e9))[0]).toBeCloseTo(4999.99, 6);
    expect(steps(ys(13.37))[0]).toBeCloseTo(13.37, 9);
  });

  it('converts between point and paragraph text without losing the leading or moving a line (seeded)', () => {
    const rand = mulberry32(2026);
    let converted = 0;
    let refused = 0;
    for (let n = 0; n < CASES; n += 1) {
      const size = pick(rand, [12, 20, 33]);
      const ratio = pick(rand, [0.5, 1.2, 2.25]);
      const leading = pick(rand, [0.4 * size, size, 1.7 * size, 13.37]);
      const kind = pick(rand, ['point', 'paragraph'] as const);
      const innerWidth = 60 + Math.floor(rand() * 140);
      const text = randomText(rand) || 'alpha beta';
      const { ctx, calls } = makeContext();
      const canvasRef = { current: { getContext: () => ctx } as unknown as HTMLCanvasElement };
      const drag = { x1: 1000, y1: 1000, x2: 1000 + innerWidth + 2 * TEXT_PADDING, y2: 1010 };
      const click = { x1: 1000, y1: 1000, x2: 1000, y2: 1000 };
      const args = base({ fontSize: size, lineHeight: ratio, leading, kind, text });
      const rect = calculateNewRect({ ...args, rect: kind === 'point' ? click : drag }, canvasRef, IMAGE)!;
      const layer = { ...args, rect };
      const label = JSON.stringify({ n, size, ratio, leading, kind, text });

      const result = convertTextKind(layer, canvasRef, IMAGE);
      if (!result.ok) {
        // only a paragraph whose text does not fit its box, or one word wider than the box, is refused
        refused += 1;
        expect(kind, label).toBe('paragraph');
        continue;
      }
      converted += 1;
      expect(result.args.leading, label).toBe(leading);
      const placed = (a: TextToolArgs) => {
        calls.length = 0;
        renderText(ctx, a);
        return calls.filter((call) => call.line.trim() !== '').map((call) => [Math.round(call.y * 1e6) / 1e6]);
      };
      expect(placed(result.args), label).toEqual(placed(layer));
      const lines = result.args.text!.split('\n').length;
      const height = result.args.rect!.y2 - result.args.rect!.y1;
      expect(height, label).toBeGreaterThanOrEqual(heightOf(lines, size, ratio, leading) - 1e-6);
    }
    expect(converted).toBeGreaterThan(CASES / 2);
    expect(converted + refused).toBe(CASES);
  });

  it('refuses a paragraph box that is a hair short of the model height for its lines, and accepts it at the height', () => {
    const { ctx } = makeContext();
    const canvasRef = { current: { getContext: () => ctx } as unknown as HTMLCanvasElement };
    // 20px type, ratio 1.2, leading 15: three lines need max(24, 22) + 2 * 15 + 10 = 64.
    const paragraph = base({ kind: 'paragraph', text: 'one\ntwo\nthree', leading: 15 });
    const need = heightOf(3, 20, 1.2, 15);
    expect(need).toBeCloseTo(64, 9);
    const at = (height: number) => ({ ...paragraph, rect: { x1: 100, y1: 100, x2: 300, y2: 100 + height } });

    expect(convertTextKind(at(need), canvasRef, IMAGE).ok).toBe(true);
    const short = convertTextKind(at(need - 0.01), canvasRef, IMAGE);
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.refusal.code).toBe('text-overflow');
    // The same box with no fixed leading needs max(3 * 24, 22) + 10 = 82.
    const { leading: _unset, ...ratioOnly } = paragraph;
    expect(convertTextKind({ ...ratioOnly, rect: at(need).rect }, canvasRef, IMAGE).ok).toBe(false);
  });
});
