// Point/paragraph conversion against an independent model of layout, written from the documented behaviour:
// a width TABLE (not a flat width per character), greedy wrap at whitespace runs, a break drops the run it breaks
// at, a line that fits is kept as typed, a line that wraps joins its words with single spaces. Seeded; the case
// count can be raised with TEXT_CONVERT_MODEL_CASES.
import { describe, expect, it } from 'vitest';
import { caretAfterConversion, convertTextKind } from '../textConvert.ts';
import { layoutText, resolveTextStyle, textWrapWidth, unwrapParagraphText, type TextToolArgs } from '../text.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';
import type { Ctx2D } from '../../contexts/general-types.ts';

const PAD = 5;
const ASCENT = 16;
const DESCENT = 4;
const IMAGE = { width: 2000, height: 1500 };
const CASES = Number(process.env.TEXT_CONVERT_MODEL_CASES ?? 250);

type Rect = { x1: number; y1: number; x2: number; y2: number };
type Style = {
  spacing: number;
  allCaps: boolean;
  fontSize: number;
  lineHeight: number;
  align: 'left' | 'center' | 'right';
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const clusters = (value: string) => [...segmenter.segment(value)].map((part) => part.segment);

function clusterWidth(cluster: string): number {
  const code = cluster.codePointAt(0)!;
  if (cluster === ' ' || cluster === '\u00A0') return 4;
  if (cluster === '\t') return 16;
  if (cluster.length === 1 && "il.,;:!'|".includes(cluster)) return 3;
  if (cluster.length === 1 && 'mwMW@'.includes(cluster)) return 14;
  if (code >= 0x1f000 || cluster.length > 2) return 20;
  if (code >= 0x4e00 && code <= 0x9fff) return 18;
  return 8;
}

const measureText = (value: string) =>
  ({
    width: clusters(value).reduce((total, cluster) => total + clusterWidth(cluster), 0),
    fontBoundingBoxAscent: ASCENT,
    fontBoundingBoxDescent: DESCENT,
    actualBoundingBoxAscent: 10,
  }) as TextMetrics;
const context = makeMockCtx({ measureText });
const canvasRef = { current: { getContext: () => context } as unknown as HTMLCanvasElement };

// ---- the model ---------------------------------------------------------------------------------------------

const shown = (value: string, style: Style) => (style.allCaps ? value.toUpperCase() : value);
function inkWidth(value: string, style: Style): number {
  const parts = clusters(shown(value, style));
  if (parts.length === 0) return 0;
  return parts.reduce((total, part) => total + clusterWidth(part), 0) + (parts.length - 1) * style.spacing;
}
const advance = (value: string, style: Style) => {
  const ink = inkWidth(value, style);
  return clusters(value).length === 0 ? 0 : ink + style.spacing;
};
const isBreak = (char: string) => /[^\S\u00A0]/.test(char);

type Piece = { text: string; from: number; to: number };
type Wrapped = { lines: string[]; pieces: Piece[]; tooWide: boolean };

function wrapHardLine(line: string, base: number, width: number, style: Style): Wrapped {
  const trimmed = (value: string) => value.replace(/[ \t]+$/, '');
  const fits = (value: string) => inkWidth(trimmed(value), style) <= width;
  if (fits(line))
    return { lines: [line], pieces: [{ text: line, from: base, to: base + line.length }], tooWide: false };

  type Word = { text: string; from: number; to: number; gapFrom: number; gapTo: number };
  const words: Word[] = [];
  let at = 0;
  for (;;) {
    let end = at;
    while (end < line.length && !isBreak(line[end]!)) end += 1;
    let gapEnd = end;
    while (gapEnd < line.length && isBreak(line[gapEnd]!)) gapEnd += 1;
    words.push({ text: line.slice(at, end), from: at, to: end, gapFrom: end, gapTo: gapEnd });
    if (gapEnd >= line.length) {
      if (gapEnd > end) words.push({ text: '', from: gapEnd, to: gapEnd, gapFrom: gapEnd, gapTo: gapEnd });
      break;
    }
    at = gapEnd;
  }

  const lines: string[] = [];
  const pieces: Piece[] = [];
  let current = '';
  let currentPieces: Piece[] = [];
  let lastGap: { from: number; to: number } | null = null;
  let tooWide = false;
  for (const piece of words) {
    const candidate = current === '' ? piece.text : `${current} ${piece.text}`;
    const wordPiece: Piece[] =
      piece.text === '' ? [] : [{ text: piece.text, from: base + piece.from, to: base + piece.to }];
    if (current !== '' && !fits(candidate)) {
      lines.push(current);
      pieces.push(...currentPieces, { text: '\n', from: base + lastGap!.from, to: base + lastGap!.to });
      current = piece.text;
      currentPieces = wordPiece;
    } else {
      currentPieces =
        current === ''
          ? wordPiece
          : [...currentPieces, { text: ' ', from: base + lastGap!.from, to: base + lastGap!.to }, ...wordPiece];
      current = candidate;
    }
    if (!fits(piece.text)) tooWide = true;
    lastGap = { from: piece.gapFrom, to: piece.gapTo };
  }
  lines.push(current);
  pieces.push(...currentPieces);
  return { lines, pieces, tooWide };
}

function layoutModel(text: string, width: number, style: Style): Wrapped {
  const lines: string[] = [];
  const pieces: Piece[] = [];
  let tooWide = false;
  let base = 0;
  text.split('\n').forEach((hard, index) => {
    if (index > 0) pieces.push({ text: '\n', from: base - 1, to: base });
    if (Number.isFinite(width) && width > 0) {
      const wrapped = wrapHardLine(hard, base, width, style);
      lines.push(...wrapped.lines);
      pieces.push(...wrapped.pieces);
      tooWide ||= wrapped.tooWide;
    } else {
      lines.push(hard);
      pieces.push({ text: hard, from: base, to: base + hard.length });
    }
    base += hard.length + 1;
  });
  return { lines, pieces, tooWide };
}

const requiredHeight = (lineCount: number, style: Style) =>
  Math.max(lineCount * style.fontSize * style.lineHeight, ASCENT + DESCENT) + 2 * PAD;

type Drawn = { line: string; x: number; y: number };
function drawnModel(text: string, rect: Rect, kind: 'point' | 'paragraph', angle: number, style: Style): Drawn[] {
  const width = kind === 'paragraph' ? rect.x2 - rect.x1 - 2 * PAD : Infinity;
  const left = rect.x1 + PAD;
  const right = rect.x2 - PAD;
  const centre = { x: (rect.x1 + rect.x2) / 2, y: (rect.y1 + rect.y2) / 2 };
  const turn = (angle * Math.PI) / 180;
  return layoutModel(text, width, style).lines.map((line, index) => {
    const span = advance(line, style);
    const x =
      style.align === 'center' ? left + (right - left - span) / 2 : style.align === 'right' ? right - span : left;
    const y = rect.y1 + PAD + ASCENT + index * style.fontSize * style.lineHeight;
    if (!angle) return { line: shown(line, style), x, y };
    const dx = x - centre.x;
    const dy = y - centre.y;
    return {
      line: shown(line, style),
      x: centre.x + dx * Math.cos(turn) - dy * Math.sin(turn),
      y: centre.y + dx * Math.sin(turn) + dy * Math.cos(turn),
    };
  });
}

/** The new offsets a caret at old offset `at` may take: exact outside a collapsed run, a span inside one. */
function caretSpan(pieces: Piece[], at: number): { low: number; high: number } {
  let low = 0;
  let high = 0;
  for (const piece of pieces) {
    if (piece.to <= at) {
      low += piece.text.length;
      high += piece.text.length;
    } else if (piece.from < at) {
      if (piece.to - piece.from === piece.text.length) {
        low += at - piece.from;
        high += at - piece.from;
      } else high += piece.text.length;
    }
  }
  return { low, high };
}

// ---- seeded input ------------------------------------------------------------------------------------------

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: Rng, values: readonly T[]): T => values[Math.floor(r() * values.length)]!;

const LETTERS = [...'abcdeilmnopqrstuwxyzMWAB0123456789'];
const SPECIAL = [
  '\u{1F600}',
  '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
  '\u{1F1FA}\u{1F1E6}',
  'e\u0301',
  '\u6F22\u5B57',
  '\u00DF',
];
function word(r: Rng): string {
  if (r() < 0.12) return pick(r, SPECIAL);
  let out = '';
  for (let i = int(r, 1, r() < 0.1 ? 22 : 9); i > 0; i -= 1) out += pick(r, LETTERS);
  if (r() < 0.06) out += `\u00A0${pick(r, LETTERS)}`;
  return out;
}
function gap(r: Rng): string {
  const x = r();
  if (x < 0.6) return ' ';
  if (x < 0.76) return '  ';
  if (x < 0.82) return '   ';
  if (x < 0.88) return '\t';
  if (x < 0.92) return ' \t ';
  return '\n';
}
function randomText(r: Rng): string {
  const count = int(r, 1, 14);
  let out = r() < 0.12 ? pick(r, [' ', '  ', '\t']) : '';
  for (let i = 0; i < count; i += 1) out += word(r) + (i < count - 1 ? gap(r) : '');
  if (r() < 0.2) out += pick(r, [' ', '  ', '\n', '\t']);
  return out;
}

type Case = { args: TextToolArgs; style: Style; kind: 'point' | 'paragraph'; rect: Rect };
function randomCase(index: number): Case {
  const r = seeded(31337 + index * 17);
  const fontSize = pick(r, [20, 20, 12, 33]);
  const lineHeight = pick(r, [1.5, 1.5, 1, 0.5, 2]);
  const spacing = pick(r, [0, 0, 0, 2, -1]);
  const style: Style = {
    spacing,
    allCaps: r() < 0.12,
    fontSize,
    lineHeight,
    align: pick(r, ['left', 'center', 'right'] as const),
  };
  const kind = pick(r, ['point', 'paragraph'] as const);
  const text = randomText(r);
  const cx = int(r, 300, 1500);
  const cy = int(r, 250, 1200);
  let rect: Rect;
  if (kind === 'point') {
    const lines = layoutModel(text, Infinity, style).lines;
    const width = lines.reduce((widest, line) => Math.max(widest, inkWidth(line, style)), 0) + 2 * PAD;
    const height = requiredHeight(lines.length, style);
    rect = { x1: cx - width / 2, y1: cy - height / 2, x2: cx + width / 2, y2: cy + height / 2 };
  } else {
    const inner = int(r, 30, 320);
    const need = requiredHeight(layoutModel(text, inner, style).lines.length, style);
    const height = r() < 0.2 ? need * (0.4 + r() * 0.5) : need + (r() < 0.5 ? 0 : int(r, 1, 120));
    rect = { x1: cx, y1: cy, x2: cx + inner + 2 * PAD, y2: cy + height };
  }
  const args: TextToolArgs = {
    toolName: 'text',
    align: style.align,
    bold: false,
    italic: false,
    color: '#000000',
    fontFamily: 'Arial',
    fontSize,
    lineHeight,
    tracking: (spacing * 1000) / fontSize,
    allCaps: style.allCaps,
    angle: pick(r, [0, 0, 30, -90]),
    kind,
    text,
    rect,
  };
  return { args, style, kind, rect };
}

const sameDrawing = (a: Drawn[], b: Drawn[]) =>
  a.length === b.length &&
  a.every(
    (line, index) =>
      line.line === b[index]!.line && Math.abs(line.x - b[index]!.x) < 1e-3 && Math.abs(line.y - b[index]!.y) < 1e-3
  );

describe('the layout model and the unwrapped text', () => {
  it('wraps, flags overflow and unwraps as the model does', () => {
    const disagreements: string[] = [];
    for (let index = 0; index < CASES * 4; index += 1) {
      const { args, style } = randomCase(index);
      const width = 20 + ((index * 37) % 240);
      const model = layoutModel(args.text!, width, style);
      const real = layoutText(context as unknown as Ctx2D, resolveTextStyle(args), args.text!, width, 1e6);
      const wanted = style.allCaps ? model.lines.map((line) => line.toUpperCase()) : model.lines;
      if (JSON.stringify(real.lines) !== JSON.stringify(wanted))
        disagreements.push(`lines ${JSON.stringify([args.text, width])}`);
      if (real.overflow !== model.tooWide) disagreements.push(`overflow ${JSON.stringify([args.text, width])}`);
      const text = unwrapParagraphText(context as unknown as Ctx2D, resolveTextStyle(args), args.text!, width);
      if (text !== model.pieces.map((piece) => piece.text).join(''))
        disagreements.push(`unwrap ${JSON.stringify([args.text, width])}`);
    }
    expect(disagreements.slice(0, 5)).toEqual([]);
  });
});

describe('convertTextKind against the model', () => {
  it('refuses, keeps the text, keeps every line where it was and fits the box the model gives', () => {
    const seen = { refused: 0, converted: 0 };
    const disagreements: string[] = [];
    for (let index = 0; index < CASES; index += 1) {
      const { args, style, kind, rect } = randomCase(index);
      // A paragraph box never lies outside the canvas it was clamped to.
      const dx = Math.max(0, -rect.x1) - Math.max(0, rect.x2 - IMAGE.width);
      const dy = Math.max(0, -rect.y1) - Math.max(0, rect.y2 - IMAGE.height);
      const placed: TextToolArgs = {
        ...args,
        rect: { x1: rect.x1 + dx, y1: rect.y1 + dy, x2: rect.x2 + dx, y2: rect.y2 + dy },
      };
      const box = placed.rect!;
      const result = convertTextKind(placed, canvasRef, IMAGE);
      const label = JSON.stringify([index, kind, placed.text]);

      const model = layoutModel(placed.text!, kind === 'paragraph' ? box.x2 - box.x1 - 2 * PAD : Infinity, style);
      const hidden =
        kind === 'paragraph' && (model.tooWide || requiredHeight(model.lines.length, style) > box.y2 - box.y1);
      if (hidden) {
        if (result.ok || result.refusal.code !== 'text-overflow')
          disagreements.push(`should refuse text-overflow ${label}`);
        seen.refused += 1;
        continue;
      }
      if (!result.ok) {
        // Only a rotated layer's shifted frame may leave the canvas where the model's own frame does not.
        if (!(result.refusal.code === 'text-outside-canvas' && (placed.angle || kind === 'point'))) {
          disagreements.push(`refused ${result.refusal.code} ${label}`);
        }
        continue;
      }
      seen.converted += 1;
      const out = result.args;
      const wantedText = kind === 'paragraph' ? model.pieces.map((piece) => piece.text).join('') : placed.text;
      if (out.kind !== (kind === 'point' ? 'paragraph' : 'point')) disagreements.push(`kind ${label}`);
      if (out.text !== wantedText) disagreements.push(`text ${label}`);
      const before = drawnModel(placed.text!, box, kind, placed.angle ?? 0, style);
      const after = drawnModel(out.text!, out.rect!, out.kind!, placed.angle ?? 0, style);
      if (!sameDrawing(before, after)) disagreements.push(`moved ${label}`);
      const now = layoutModel(
        out.text!,
        out.kind === 'paragraph' ? out.rect!.x2 - out.rect!.x1 - 2 * PAD : Infinity,
        style
      );
      if (now.tooWide || requiredHeight(now.lines.length, style) > out.rect!.y2 - out.rect!.y1 + 1e-3) {
        disagreements.push(`result overflows ${label}`);
      }
      if (!placed.angle) {
        // Point to paragraph takes the current bounds; paragraph to point hugs the widest line from the aligned edge.
        const widest = model.lines.reduce((most, line) => Math.max(most, inkWidth(line, style)), 0) + 2 * PAD;
        const high = requiredHeight(model.lines.length, style);
        const x1 =
          style.align === 'right'
            ? box.x2 - widest
            : style.align === 'center'
              ? (box.x1 + box.x2 - widest) / 2
              : box.x1;
        const wanted = kind === 'point' ? box : { x1, y1: box.y1, x2: x1 + widest, y2: box.y1 + high };
        for (const edge of ['x1', 'y1', 'x2', 'y2'] as const) {
          if (Math.abs(out.rect![edge] - wanted[edge]) > 1e-3) disagreements.push(`box ${edge} ${label}`);
        }
      }
      // There and back keeps every line where it was, and a point string comes back as it went.
      const back = convertTextKind(out, canvasRef, IMAGE);
      if (back.ok) {
        if (
          !sameDrawing(before, drawnModel(back.args.text!, back.args.rect!, back.args.kind!, placed.angle ?? 0, style))
        ) {
          disagreements.push(`round trip moved ${label}`);
        }
        if (kind === 'point' && back.args.text !== placed.text) disagreements.push(`round trip text ${label}`);
      } else if (back.refusal.code !== 'text-outside-canvas') {
        disagreements.push(`round trip refused ${back.refusal.code} ${label}`);
      }
    }
    expect(disagreements.slice(0, 5)).toEqual([]);
    expect(seen.refused).toBeGreaterThan(CASES / 10);
    expect(seen.converted).toBeGreaterThan(CASES / 3);
  });
});

describe('caretAfterConversion against the model', () => {
  it('keeps the caret by the same character, monotone, in range and never inside a surrogate pair', () => {
    const problems: string[] = [];
    for (let index = 0; index < CASES * 2; index += 1) {
      const { args, style } = randomCase(index + 5000);
      if (args.text!.length > 70) continue;
      const width = 20 + ((index * 53) % 220);
      const model = layoutModel(args.text!, width, style);
      const text = unwrapParagraphText(context as unknown as Ctx2D, resolveTextStyle(args), args.text!, width);
      let previous = -1;
      for (let at = 0; at <= args.text!.length; at += 1) {
        const caret = caretAfterConversion(args.text!, text, at);
        const span = caretSpan(model.pieces, at);
        // A caret after the first of several spaces that end a line directly before a hard newline is a known
        // defect, pinned in its own open-defect file; every other offset must sit inside the model's span.
        const beforeHardBreak = /^[ \t]*\n/.test(args.text!.slice(at)) && /[ \t]{2}$/.test(args.text!.slice(0, at));
        if (!beforeHardBreak && (caret < span.low || caret > span.high))
          problems.push(`span ${JSON.stringify([args.text, width, at, caret, span])}`);
        if (caret < previous || caret > text.length) problems.push(`order ${JSON.stringify([args.text, at])}`);
        const pair = (value: string, i: number) =>
          i > 0 && i < value.length && /[\uD800-\uDBFF]/.test(value[i - 1]!) && /[\uDC00-\uDFFF]/.test(value[i]!);
        if (pair(text, caret) && !pair(args.text!, at)) problems.push(`pair ${JSON.stringify([args.text, at])}`);
        previous = caret;
      }
      if (caretAfterConversion(args.text!, text, 0) !== 0) problems.push('start');
      if (caretAfterConversion(args.text!, text, args.text!.length) !== text.length)
        problems.push(`end ${JSON.stringify(args.text)}`);
    }
    expect(problems.slice(0, 5)).toEqual([]);
  });
});

// The random cases above sit inside the canvas, on tight point boxes and whole-pixel coordinates. These pin the
// corners that only specific numbers reach.
describe('convertTextKind at the corners the random cases do not reach', () => {
  const style = resolveTextStyle({ fontSize: 20, lineHeight: 1.5 } as TextToolArgs);
  const plain = (overrides: Partial<TextToolArgs>): TextToolArgs => ({
    toolName: 'text',
    align: 'left',
    bold: false,
    italic: false,
    color: '#000000',
    fontFamily: 'Arial',
    fontSize: 20,
    lineHeight: 1.5,
    angle: 0,
    kind: 'point',
    text: 'hello',
    rect: { x1: 300, y1: 300, x2: 350, y2: 340 },
    ...overrides,
  });
  const rotation = (degrees: number) => {
    const turn = (degrees * Math.PI) / 180;
    return { a: Math.cos(turn), b: Math.sin(turn), c: -Math.sin(turn), d: Math.cos(turn), e: 0, f: 0 };
  };

  it('hands the text back unchanged when the box has no usable interior', () => {
    for (const width of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(unwrapParagraphText(context as unknown as Ctx2D, style, 'ab cd\nef', width), String(width)).toBe(
        'ab cd\nef'
      );
    }
  });

  it('widens a hugging point box that float rounding makes a hair too narrow for its own widest line', () => {
    for (const x1 of [123.45, 100.10731, 100.12924, 100.15117]) {
      const x2 = x1 + 40;
      // The premise: the rect's own wrap width comes out below the 30px word it was measured around.
      expect(x2 - x1 - 10, `premise at ${x1}`).toBeLessThan(30);
      const result = convertTextKind(plain({ rect: { x1, y1: 300, x2, y2: 340 } }), canvasRef, IMAGE);
      if (!result.ok) throw new Error(result.refusal.code);
      const laid = layoutText(context as unknown as Ctx2D, style, result.args.text!, textWrapWidth(result.args.rect!));
      expect(laid.lines, `at ${x1}`).toEqual(['hello']);
      expect(laid.overflow, `at ${x1}`).toBe(false);
    }
  });

  it('keeps a point box that is taller than its text when it becomes a paragraph box', () => {
    const result = convertTextKind(plain({ rect: { x1: 300, y1: 300, x2: 350, y2: 400 } }), canvasRef, IMAGE);
    if (!result.ok) throw new Error(result.refusal.code);
    expect(result.args.rect!.y2 - result.args.rect!.y1).toBe(100);
  });

  it('does not widen a box for the spaces that trail a line', () => {
    const hugging = { x1: 300, y1: 300, x2: 340, y2: 340 };
    const result = convertTextKind(plain({ text: 'hello   ', rect: hugging }), canvasRef, IMAGE);
    if (!result.ok) throw new Error(result.refusal.code);
    expect(result.args.rect!.x2 - result.args.rect!.x1).toBeCloseTo(40, 3);
  });

  it('refuses a box that reaches past any one canvas edge, and converts the same box inside', () => {
    const tight = { y1: 500, y2: 540 };
    const hanging: Record<string, Rect> = {
      right: { x1: 1960, ...tight, x2: 2010 },
      left: { x1: -30, ...tight, x2: 20 },
      bottom: { x1: 500, y1: 1480, x2: 550, y2: 1520 },
      top: { x1: 500, y1: -10, x2: 550, y2: 30 },
    };
    for (const [edge, rect] of Object.entries(hanging)) {
      const result = convertTextKind(plain({ rect }), canvasRef, IMAGE);
      expect(result.ok ? 'converted' : result.refusal.code, edge).toBe('text-outside-canvas');
    }
    expect(convertTextKind(plain({ rect: { x1: 1950, ...tight, x2: 2000 } }), canvasRef, IMAGE).ok).toBe(true);
    expect(convertTextKind(plain({ rect: { x1: 0, y1: 1460, x2: 50, y2: 1500 } }), canvasRef, IMAGE).ok).toBe(true);
  });

  it('never moves the origin of a transformed layer, whichever edge the turn would move it along', () => {
    const outcomes = new Set<string>();
    for (const angle of [0, 30, 90, 180, 270, -90]) {
      for (const align of ['left', 'center', 'right'] as const) {
        for (const kind of ['point', 'paragraph'] as const) {
          // A paragraph box taller than its one line needs: a centred one then keeps its middle column and
          // only changes height, so a half turn moves it along one axis only.
          const rect =
            kind === 'point' ? { x1: 300, y1: 300, x2: 350, y2: 340 } : { x1: 300, y1: 300, x2: 400, y2: 400 };
          const args = plain({ angle, align, kind, rect });
          const result = convertTextKind(args, canvasRef, IMAGE, rotation(40));
          const label = JSON.stringify([angle, align, kind]);
          outcomes.add(result.ok ? 'converted' : result.refusal.code);
          if (result.ok) {
            expect(Math.abs(result.args.rect!.x1 - rect.x1), label).toBeLessThan(1e-4);
            expect(Math.abs(result.args.rect!.y1 - rect.y1), label).toBeLessThan(1e-4);
          } else {
            expect(result.refusal.code, label).toBe('text-transformed');
          }
        }
      }
    }
    expect([...outcomes].sort()).toEqual(['converted', 'text-transformed']);
    // A centred paragraph box turned half a turn keeps its middle column, so only its top edge would move.
    const half = convertTextKind(
      plain({ angle: 180, align: 'center', kind: 'paragraph', rect: { x1: 300, y1: 300, x2: 400, y2: 400 } }),
      canvasRef,
      IMAGE,
      rotation(40)
    );
    expect(half.ok ? 'converted' : half.refusal.code).toBe('text-transformed');
  });
});
