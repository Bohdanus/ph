import { describe, expect, it } from 'vitest';
import { caretAfterConversion, convertTextKind } from '../textConvert.ts';
import { renderText, type TextToolArgs } from '../text.ts';
import {
  applyAffineTransform,
  IDENTITY_AFFINE_TRANSFORM,
  multiplyAffineTransforms,
  rotationAffineAroundPoint,
  type AffineTransform,
} from '../../contexts/affine-transform.ts';
import { calculateNewRect } from '../../util/rect.ts';
import { graphemes } from '../../util/string.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';
import type { RectXY } from '../../contexts/general-types.ts';

/** Ten px per grapheme, so a box's wrap width is a character count times ten. */
const measureText = (value: string) =>
  ({
    width: graphemes(value).length * 10,
    fontBoundingBoxAscent: 16,
    fontBoundingBoxDescent: 4,
    actualBoundingBoxAscent: 10,
  }) as TextMetrics;

const IMAGE = { width: 2000, height: 1500 };
const context = makeMockCtx({ measureText });
const canvasRef = { current: { getContext: () => context } as unknown as HTMLCanvasElement };

/**
 * Where `renderText` puts every line, in canvas space. This is the oracle for "nothing moved": it
 * reads the fillText calls through the transforms the renderer applied, and shares no arithmetic
 * with the conversion under test.
 */
function drawn(args: TextToolArgs) {
  const lines: { line: string; x: number; y: number }[] = [];
  let matrix: AffineTransform = IDENTITY_AFFINE_TRANSFORM;
  const stack: AffineTransform[] = [];
  const recorder = makeMockCtx({
    measureText,
    save: () => void stack.push(matrix),
    restore: () => void (matrix = stack.pop() ?? matrix),
    translate: (e: number, f: number) =>
      void (matrix = multiplyAffineTransforms(matrix, { a: 1, b: 0, c: 0, d: 1, e, f })),
    rotate: (angle: number) =>
      void (matrix = multiplyAffineTransforms(matrix, rotationAffineAroundPoint(angle, { x: 0, y: 0 }))),
    fillText: (line: string, x: number, y: number) =>
      void lines.push({ line, ...applyAffineTransform(matrix, { x, y }) }),
  });
  renderText(recorder, args);
  return lines;
}

function expectSameDrawing(actual: TextToolArgs, expected: TextToolArgs) {
  const before = drawn(expected);
  const after = drawn(actual);
  expect(before.length).toBeGreaterThan(0);
  expect(after.map(({ line }) => line)).toEqual(before.map(({ line }) => line));
  after.forEach((placed, index) => {
    expect(placed.x).toBeCloseTo(before[index]!.x, 4);
    expect(placed.y).toBeCloseTo(before[index]!.y, 4);
  });
}

const base = (overrides: Partial<TextToolArgs>): TextToolArgs => ({
  toolName: 'text',
  align: 'left',
  bold: false,
  italic: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 20,
  lineHeight: 1.5,
  ...overrides,
});

/** Point text as a click at (x, y) places it: a box hugging the ink. */
function pointText(overrides: Partial<TextToolArgs>, x = 700, y = 500): TextToolArgs {
  const args = base({ ...overrides, kind: 'point', rect: { x1: x, x2: x, y1: y, y2: y } });
  return { ...args, rect: calculateNewRect(args, canvasRef, IMAGE) };
}

/**
 * Paragraph text in a dragged box ten characters wide and a little more, grown to its lines as the
 * app grows it. The spare width and height give the point box a different size and centre.
 */
function paragraphText(overrides: Partial<TextToolArgs>, rect: RectXY = { x1: 300, y1: 200, x2: 417, y2: 420 }) {
  const args = base({ ...overrides, kind: 'paragraph', rect });
  return { ...args, rect: calculateNewRect(args, canvasRef, IMAGE) } as TextToolArgs;
}

function converted(args: TextToolArgs, transform?: AffineTransform): TextToolArgs {
  const result = convertTextKind(args, canvasRef, IMAGE, transform);
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}`);
  return result.args;
}

const refusalCode = (args: TextToolArgs, transform?: AffineTransform) => {
  const result = convertTextKind(args, canvasRef, IMAGE, transform);
  return result.ok ? null : result.refusal.code;
};

function expectSameRect(actual: TextToolArgs, expected: TextToolArgs) {
  for (const edge of ['x1', 'y1', 'x2', 'y2'] as const) expect(actual.rect![edge]).toBeCloseTo(expected.rect![edge], 4);
}

const ALIGNMENTS = ['left', 'center', 'right'] as const;
const ANGLES = [0, 30, -90];

const POINT_TEXTS = {
  'multiple hard breaks and empty lines': 'One\n\nTwo three\n\n\nfour\n',
  'double and trailing spaces': 'Alpha  beta   \n  gamma ',
  'emoji and combining marks': 'Cafe\u0301 \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\n\u{1F1FA}\u{1F1E6} nai\u0308ve',
  'a long unbroken word': 'a Pneumonoultramicroscopicsilicovolcanoconiosis b',
};

const PARAGRAPH_TEXTS = {
  'soft wraps': ['The quick brown fox jumps over the lazy dog', 'The quick\nbrown fox\njumps over\nthe lazy\ndog'],
  'hard breaks, empty lines and soft wraps': ['one two\n\nthree four five six\n', 'one two\n\nthree four\nfive six\n'],
  'spaces at the wraps': ['Alpha  beta   gamma delta ', 'Alpha beta\ngamma\ndelta '],
  'leading and double spaces on a line that fits': ['  in  \nnext words here', '  in  \nnext words\nhere'],
  'emoji and combining marks': [
    'Cafe\u0301 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F1FA}\u{1F1E6} nai\u0308ve more',
    'Cafe\u0301 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F1FA}\u{1F1E6}\nnai\u0308ve more',
  ],
  'a long word alone on its line': ['a tenletters b', 'a\ntenletters\nb'],
  'a non-breaking space': ['weighs 1\u00A0kg here', 'weighs\n1\u00A0kg here'],
} as const;

describe('point text to paragraph text', () => {
  describe.each(Object.entries(POINT_TEXTS))('with %s', (_name, value) => {
    it.each(ALIGNMENTS.flatMap((align) => ANGLES.map((angle) => [align, angle] as const)))(
      'keeps every line in place (%s aligned, %s degrees), there and back',
      (align, angle) => {
        const point = pointText({ text: value, align, angle });
        const paragraph = converted(point);

        expect(paragraph.kind).toBe('paragraph');
        expect(paragraph.text).toBe(value);
        expectSameDrawing(paragraph, point);
        // The box is the layout's bounds, and it is one the next commit keeps.
        expectSameRect(paragraph, point);
        expectSameRect({ ...paragraph, rect: calculateNewRect(paragraph, canvasRef, IMAGE) }, paragraph);

        const back = converted(paragraph);
        expect(back.kind).toBe('point');
        expect(back.text).toBe(value);
        expectSameRect(back, point);
        expectSameDrawing(back, point);
      }
    );
  });

  it('keeps tracked and capitalised lines in place', () => {
    const point = pointText({ text: 'stra\u00DFe one\ntwo', align: 'right', tracking: 200, allCaps: true });
    const paragraph = converted(point);
    expect(paragraph.text).toBe('stra\u00DFe one\ntwo');
    expectSameDrawing(paragraph, point);
  });

  it('widens a box that is a little too narrow instead of wrapping', () => {
    const point = pointText({ text: 'Hello there', align: 'center' });
    const { x1, x2 } = point.rect!;
    // A box measured before the font had loaded.
    const narrow = { ...point, rect: { ...point.rect!, x1: x1 + 8, x2: x2 - 8 } };
    const paragraph = converted(narrow);
    expect(drawn(paragraph).map(({ line }) => line)).toEqual(['Hello there']);
    expectSameDrawing(paragraph, narrow);
  });

  it('refuses text reaching past the canvas edge, where a paragraph box cannot go', () => {
    const point = pointText({ text: 'Past the right edge' }, IMAGE.width - 4);
    expect(point.rect!.x2).toBeGreaterThan(IMAGE.width);
    expect(refusalCode(point)).toBe('text-outside-canvas');
  });
});

describe('paragraph text to point text', () => {
  describe.each(Object.entries(PARAGRAPH_TEXTS))('with %s', (_name, [value, unwrapped]) => {
    it.each(ALIGNMENTS.flatMap((align) => ANGLES.map((angle) => [align, angle] as const)))(
      'makes each soft wrap a line break without moving a line (%s aligned, %s degrees)',
      (align, angle) => {
        const paragraph = paragraphText({ text: value, align, angle });
        const point = converted(paragraph);

        expect(point.kind).toBe('point');
        expect(point.text).toBe(unwrapped);
        expectSameDrawing(point, paragraph);
        // The point box is one the next commit keeps.
        expectSameRect({ ...point, rect: calculateNewRect(point, canvasRef, IMAGE) }, point);

        const back = converted(point);
        expect(back.kind).toBe('paragraph');
        expect(back.text).toBe(unwrapped);
        expectSameDrawing(back, paragraph);
      }
    );
  });

  it.each(ALIGNMENTS)('keeps the typed case under All Caps (%s aligned)', (align) => {
    const paragraph = paragraphText({ text: 'Stra\u00DFe and more words', align, allCaps: true, tracking: -50 });
    const point = converted(paragraph);
    // STRASSE is a letter longer than Stra\u00DFe, so the breaks must be found in what is measured.
    expect(point.text).toBe('Stra\u00DFe and\nmore words');
    expectSameDrawing(point, paragraph);
  });

  it('refuses a word wider than the box rather than revealing it', () => {
    expect(refusalCode(paragraphText({ text: 'a incomprehensibility b' }))).toBe('text-overflow');
  });

  it('refuses lines that the canvas edge cut out of the box', () => {
    const paragraph = paragraphText(
      { text: 'one two three four five six seven eight nine ten' },
      { x1: 300, y1: IMAGE.height - 60, x2: 410, y2: IMAGE.height }
    );
    expect(refusalCode(paragraph)).toBe('text-overflow');
  });

  it('refuses to move the origin of a transformed layer, and converts where it stays', () => {
    const transform = rotationAffineAroundPoint(0.5, { x: 55, y: 30 });
    for (const align of ['center', 'right'] as const) {
      expect(refusalCode(paragraphText({ text: 'one two three', align }), transform)).toBe('text-transformed');
    }
    expect(refusalCode(paragraphText({ text: 'one two three' }), transform)).toBeNull();
    // A layer that was only nudged keeps its box's origin free to move.
    const nudge = { ...IDENTITY_AFFINE_TRANSFORM, e: 40, f: 9 };
    expect(refusalCode(paragraphText({ text: 'one two three', align: 'right' }), nudge)).toBeNull();
  });

  it('refuses an empty box', () => {
    expect(refusalCode(paragraphText({ text: '' }))).toBe('nothing-to-apply');
  });
});

describe('a turned paragraph whose unturned box reaches past the canvas (PEWORK-2212)', () => {
  it('converts to point text without moving, its ink being inside the canvas', () => {
    // Turned a quarter, the line stands upright about the box's centre, well inside the document.
    const paragraph = base({
      kind: 'paragraph',
      text: 'a'.repeat(37),
      angle: 90,
      rect: { x1: -90, y1: 300, x2: 310, y2: 400 },
    });

    const result = convertTextKind(paragraph, canvasRef, IMAGE);

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.args.rect!.x1).toBeLessThan(0);
    expectSameDrawing(result.args, paragraph);
  });
});

describe('conversion with a fixed leading', () => {
  const steps = (args: TextToolArgs) => {
    const ys = drawn(args).map(({ y }) => y);
    return ys.slice(1).map((y, index) => y - ys[index]!);
  };

  it.each(ALIGNMENTS)('keeps every baseline from point text and back (%s aligned)', (align) => {
    const point = pointText({ text: 'one\ntwo\nthree', align, leading: 55 });
    expect(steps(point)).toEqual([55, 55]);

    const paragraph = converted(point);
    expect(paragraph.leading).toBe(55);
    expectSameDrawing(paragraph, point);
    expectSameDrawing(converted(paragraph), point);
  });

  // 12 is under the measurer's 16 of ascent.
  it.each([12, 55])('keeps every baseline from wrapped paragraph text (leading %s)', (leading) => {
    const paragraph = paragraphText({ text: 'The quick brown fox jumps over the lazy dog', leading });
    const point = converted(paragraph);

    expect(steps(point)).toEqual([leading, leading, leading, leading]);
    expectSameDrawing(point, paragraph);
    expectSameDrawing(converted(point), paragraph);
  });
});

describe('caretAfterConversion', () => {
  it.each([
    ['single space at a wrap', 'Hello world', 'Hello\nworld', 8, 8],
    ['run of spaces at a wrap', 'Hello    world', 'Hello\nworld', 11, 8],
    ['run inside a line', 'a    b c', 'a b\nc', 6, 3],
    ['leading space dropped', '  hello', 'hello', 4, 2],
    ['trailing space dropped', 'hello   ', 'hello', 8, 5],
    ['nothing changed', 'a\n\nb', 'a\n\nb', 3, 3],
    ['inside the swallowed run', 'Hello    world', 'Hello\nworld', 7, 6],
  ])('keeps the caret by the same character: %s', (_name, from, to, offset, expected) => {
    expect(caretAfterConversion(from, to, offset)).toBe(expected);
  });
});
