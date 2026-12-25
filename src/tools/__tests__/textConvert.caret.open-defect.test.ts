// Open defect: the caret jumps to the next line. A line that wraps and ends in two or more spaces before a hard
// newline is unwrapped to one trailing space; the greedy walk lets the second dropped space stand in for the hard
// newline, so a caret at the end of that line lands at the start of the next. These are tripwires: each `it.fails`
// goes red when the mapping is fixed, and is then turned into an `it`.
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

  it.fails('keeps a caret at the end of a line that ends in two spaces on that line', () => {
    // Offset 9 is just before the hard newline: after the unwrapped trailing space, before the newline.
    expect(caretAfterConversion(from, to, 9)).toBe(8);
  });

  it.fails('keeps a caret in the middle of three trailing spaces on that line', () => {
    const triple = 'aaa bbb   \nccc';
    const unwrapped = unwrapParagraphText(context, style, triple, 40);
    expect(unwrapped).toBe('aaa\nbbb \nccc');
    expect(caretAfterConversion(triple, unwrapped, 9)).toBeLessThanOrEqual(8);
  });
});
