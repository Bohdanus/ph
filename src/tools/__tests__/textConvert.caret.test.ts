// A line that wraps and ends in two or more spaces before a hard newline is unwrapped to one trailing space. A
// caret in that run must stay on its line: the dropped spaces never stand in for the hard newline.
import { describe, expect, it } from 'vitest';
import { caretAfterConversion } from '../textConvert.ts';
import { resolveTextStyle, unwrapParagraphText } from '../text.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';
import type { Ctx2D } from '../../contexts/general-types.ts';

const context = makeMockCtx({
  measureText: (value: string) =>
    ({ width: [...value].length * 8, fontBoundingBoxAscent: 16, fontBoundingBoxDescent: 4 }) as TextMetrics,
}) as unknown as Ctx2D;
const style = resolveTextStyle({
  toolName: 'text',
  align: 'left',
  bold: false,
  italic: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 20,
  lineHeight: 1.5,
});

describe('caretAfterConversion before a hard newline', () => {
  // 'aaa bbb' is 56 wide in a 40 wide box, so the line wraps and its trailing two spaces become one.
  const from = 'aaa bbb  \nccc';
  const to = unwrapParagraphText(context, style, from, 40);

  it('unwraps the wrapped line and keeps one trailing space, as the sweep assumes', () => {
    expect(to).toBe('aaa\nbbb \nccc');
  });

  it('keeps a single trailing space right', () => {
    const single = 'aaa bbb \nccc';
    const unwrapped = unwrapParagraphText(context, style, single, 40);
    expect(unwrapped).toBe('aaa\nbbb \nccc');
    expect(caretAfterConversion(single, unwrapped, 8)).toBe(8);
  });

  it('keeps a caret at the end of a line that ends in two spaces on that line', () => {
    // Offset 9 is just before the hard newline: after the unwrapped trailing space, before the newline.
    expect(caretAfterConversion(from, to, 9)).toBe(8);
  });

  it('keeps a caret in the middle of three trailing spaces on that line', () => {
    const triple = 'aaa bbb   \nccc';
    const unwrapped = unwrapParagraphText(context, style, triple, 40);
    expect(unwrapped).toBe('aaa\nbbb \nccc');
    expect(caretAfterConversion(triple, unwrapped, 9)).toBe(8);
  });

  it('keeps a caret on its line when the hard newline is CRLF', () => {
    const crlf = 'aaa bbb  \r\nccc';
    const unwrapped = unwrapParagraphText(context, style, crlf, 40);
    expect(unwrapped).toBe('aaa\nbbb \nccc');
    // Before and after the dropped carriage return, then past the newline.
    expect([9, 10, 11].map((offset) => caretAfterConversion(crlf, unwrapped, offset))).toEqual([8, 8, 9]);
  });

  it.each([
    ['leading spaces of the next line', 'aaa bbb  \n  ccc ddd', 'aaa\nbbb \nccc\nddd', [10, 11, 12], [9, 9, 9]],
    ['a blank line between', 'aaa bbb  \n\nccc', 'aaa\nbbb \n\nccc', [9, 10, 11], [8, 9, 10]],
    ['a wrap that left an empty line', 'aaaaaaa  \nccc', 'aaaaaaa\n\nccc', [7, 8, 9, 10], [7, 8, 8, 9]],
  ])('keeps the caret by its hard line: %s', (_name, typed, expected, offsets, carets) => {
    const unwrapped = unwrapParagraphText(context, style, typed, 40);
    expect(unwrapped).toBe(expected);
    expect(offsets.map((offset) => caretAfterConversion(typed, unwrapped, offset))).toEqual(carets);
  });
});
