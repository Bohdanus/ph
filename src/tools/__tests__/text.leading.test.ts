import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearTextRasterCache,
  domOverlayStyle,
  LEADING_MAX,
  LEADING_MIN,
  renderText,
  requiredHeightForLines,
  resolveTextStyle,
  text,
  textLineStep,
  type TextToolArgs,
} from '../text.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';

/** Ten px per character, and ink that grows with the size in `ctx.font`: 0.9em above, 0.2em below. */
const makeCtx = () => {
  const ctx: CanvasRenderingContext2D = makeMockCtx({
    measureText: vi.fn((value: string) => {
      const size = Number(/([\d.]+)px/.exec(ctx.font)?.[1]);
      return {
        width: value.length * 10,
        fontBoundingBoxAscent: size * 0.9,
        fontBoundingBoxDescent: size * 0.2,
      } as TextMetrics;
    }),
  });
  return ctx;
};

const args = (overrides: Partial<TextToolArgs> = {}): TextToolArgs => ({
  toolName: 'text',
  text: 'one\ntwo\nthree',
  align: 'left',
  bold: false,
  italic: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 20,
  lineHeight: 2,
  rect: { x1: 10, y1: 30, x2: 400, y2: 400 },
  ...overrides,
});

/** The y of every line `renderText` draws. */
function baselines(draft: TextToolArgs): number[] {
  const ctx = makeCtx();
  renderText(ctx, draft);
  return vi.mocked(ctx.fillText).mock.calls.map((call) => call[2]);
}

afterEach(() => {
  clearTextRasterCache();
  vi.unstubAllGlobals();
});

describe('fixed leading', () => {
  // The first baseline is y1 30 + padding 5 + ascent 18 = 53. The ratio 2 would step 40px.
  it('steps point text baselines by the fixed distance, not the ratio', () => {
    expect(baselines(args({ leading: 55 }))).toEqual([53, 108, 163]);
  });

  it('steps the wrapped lines of paragraph text by the fixed distance', () => {
    // The wrap width is 40px, four characters, so each word takes its own line.
    const paragraph = args({
      kind: 'paragraph',
      text: 'one two six',
      rect: { x1: 10, y1: 30, x2: 60, y2: 400 },
      leading: 31,
    });

    expect(baselines(paragraph)).toEqual([53, 84, 115]);
  });

  it('keeps the distance when the size changes', () => {
    // Only the ascent follows the size: 30 + 5 + 36 = 71 for the first baseline at 40px.
    expect(baselines(args({ fontSize: 40, leading: 55 }))).toEqual([71, 126, 181]);
  });

  it.each([
    ['absent', {}],
    ['undefined', { leading: undefined }],
    ['not a number', { leading: Number.NaN }],
    ['a string from a hand-edited record', { leading: '55' as unknown as number }],
  ])('draws by the ratio when the value is %s', (_name, overrides) => {
    expect(baselines(args(overrides))).toEqual([53, 93, 133]);
    expect(resolveTextStyle(args(overrides))).not.toHaveProperty('leading');
  });

  it('issues the same canvas calls for an absent field as for an undefined one', () => {
    const absent = makeCtx();
    const cleared = makeCtx();
    const decorated = { underline: true, strikethrough: true, align: 'center' as const, kind: 'paragraph' as const };

    renderText(absent, args(decorated));
    renderText(cleared, args({ ...decorated, leading: undefined }));

    expect(vi.mocked(cleared.fillText).mock.calls).toEqual(vi.mocked(absent.fillText).mock.calls);
    expect(vi.mocked(cleared.fillRect).mock.calls).toEqual(vi.mocked(absent.fillRect).mock.calls);
  });

  it('clamps a finite value outside the range', () => {
    expect(resolveTextStyle(args({ leading: -3 })).leading).toBe(LEADING_MIN);
    expect(resolveTextStyle(args({ leading: 1e9 })).leading).toBe(LEADING_MAX);
  });

  it('gives the in-place editor the line height the renderer steps by', () => {
    const draft = args({ leading: 55 });
    const [first, second] = baselines(draft);

    expect(textLineStep(resolveTextStyle(draft))).toBe(second! - first!);
    expect(domOverlayStyle(makeCtx(), resolveTextStyle(draft)).lineHeight).toBe(`${second! - first!}px`);
    expect(domOverlayStyle(makeCtx(), resolveTextStyle(draft), 0.5).lineHeight).toBe('27.5px');
  });

  it('adds one leading per further line to the box a single line has', () => {
    // At 20px the ratio 2 gives a first line box of 40, over 22 of ink.
    const style = resolveTextStyle(args({ leading: 55 }));

    expect(requiredHeightForLines(makeCtx(), style, 1)).toBe(50);
    expect(requiredHeightForLines(makeCtx(), style, 3)).toBe(160);
  });

  it('leaves the box as it was when the fixed value equals the distance the ratio gives', () => {
    const ratio = resolveTextStyle(args({ lineHeight: 1.2 }));
    const fixed = resolveTextStyle(args({ lineHeight: 1.2, leading: 24 }));

    expect(requiredHeightForLines(makeCtx(), fixed, 4)).toBe(requiredHeightForLines(makeCtx(), ratio, 4));
  });

  it('keeps the ink of every line in the box when the leading is under the ascent', () => {
    const draft = args({ lineHeight: 0.5, leading: 4, fontSize: 100 });
    const box = requiredHeightForLines(makeCtx(), resolveTextStyle(draft), 3);
    const lastBaseline = baselines(draft).at(-1)!;
    const inkBottom = lastBaseline + 100 * 0.2;

    expect(inkBottom).toBeLessThanOrEqual(draft.rect!.y1 + box);
  });

  it('rasterizes again when only the leading changes', () => {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        ctx = makeCtx();
        getContext() {
          return this.ctx;
        }
      }
    );
    const render = text({ size: { width: 400, height: 400 } });

    const ratio = render(args())[0];
    const fixed = render(args({ leading: 55 }))[0];

    expect(fixed).not.toBe(ratio);
    expect(render(args({ leading: 55 }))[0]).toBe(fixed);
  });
});
