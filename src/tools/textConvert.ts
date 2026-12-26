/**
 * Type > Convert to Paragraph Text and Convert to Point Text, from Adobe's documented commands;
 * nothing here was measured in Photoshop.
 *
 * One rule for both directions: what is drawn does not move. Every line keeps its string and its
 * place, or the conversion is refused with a reason.
 */
import type { RefObject } from 'react';
import {
  getTextWidth,
  layoutText,
  requiredHeightForLines,
  resolveTextKind,
  resolveTextStyle,
  textWrapWidth,
  unwrapParagraphText,
  widestUnwrappedLine,
  type TextToolArgs,
} from './text.ts';
import { IDENTITY_AFFINE_TRANSFORM, isIdentityAffineTransform } from '../contexts/affine-transform.ts';
import type { AffineTransform } from '../contexts/affine-transform.ts';
import type { Ctx2D, RectXY, Size } from '../contexts/general-types.ts';
import type { RasterCommandRefusal, RasterCommandRefusalCode } from '../hooks/raster-command-refusal.ts';
import { TEXT_PADDING } from '../util/constants.ts';
import { calculateNewRect, rectCenter, rotatePointAround } from '../util/rect.ts';

export type TextConversion =
  Readonly<{ ok: true; args: TextToolArgs }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

/** Spare wrap width, so that float error in the box's edges cannot wrap the widest line. */
const WRAP_SLACK = 1e-6;
/** How far two box edges may differ, in document px, and still be the same edge. */
const SAME_EDGE = 1e-4;

const refuse = (code: RasterCommandRefusalCode, message: string): TextConversion => ({
  ok: false,
  refusal: { code, message },
});

const differs = (a: number, b: number) => Math.abs(a - b) > SAME_EDGE;

/**
 * A box of this size that draws every line where `rect` drew it: the top stays, and so does the edge
 * (or the centre) the alignment hangs the lines from.
 */
function anchoredBox(rect: RectXY, width: number, height: number, align: TextToolArgs['align']): RectXY {
  const anchored = align === 'right' ? rect.x2 - width : align === 'center' ? (rect.x1 + rect.x2 - width) / 2 : rect.x1;
  // The spare wrap width must not push a box that touches the canvas edge past it.
  const x1 = anchored < 0 && anchored > -SAME_EDGE ? 0 : anchored;
  return { x1, y1: rect.y1, x2: x1 + width, y2: rect.y1 + height };
}

/** Text turns about its box's centre, so a box that changes size has to move to keep the ink still. */
function keepRotatedInk(before: RectXY, after: RectXY, angle: number): RectXY {
  if (!angle) return after;
  const center = rectCenter(before);
  const turned = rotatePointAround(center, rectCenter(after), angle);
  const dx = center.x - turned.x;
  const dy = center.y - turned.y;
  return { x1: after.x1 + dx, y1: after.y1 + dy, x2: after.x2 + dx, y2: after.y2 + dy };
}

/**
 * The other kind of type layer, drawing the same lines in the same places.
 *
 * `args.rect` is in canvas space, as the live editor holds it. `transform` is the layer's own affine
 * transform: it is relative to the box's origin, so a transformed layer cannot have its origin moved.
 */
export function convertTextKind(
  args: TextToolArgs,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  imageSize: Size,
  transform: AffineTransform = IDENTITY_AFFINE_TRANSFORM
): TextConversion {
  const { rect, text } = args;
  const ctx = canvasRef.current?.getContext('2d') as Ctx2D | null | undefined;
  if (!rect || !text || !ctx) return refuse('nothing-to-apply', 'There is no text to convert.');
  const style = resolveTextStyle(args);
  const toParagraph = resolveTextKind(args) === 'point';

  let converted: TextToolArgs;
  let box: RectXY;
  if (toParagraph) {
    // The current box, widened only if a line would not fit in it: nothing may wrap.
    const spare = widestUnwrappedLine(ctx, style, text) + WRAP_SLACK - textWrapWidth(rect);
    const height = requiredHeightForLines(ctx, style, text.split('\n').length);
    box = anchoredBox(rect, rect.x2 - rect.x1 + Math.max(0, spare), Math.max(rect.y2 - rect.y1, height), style.align);
    converted = { ...args, kind: 'paragraph' };
  } else {
    const wrapWidth = textWrapWidth(rect);
    const unwrapped = unwrapParagraphText(ctx, style, text, wrapWidth);
    const height = requiredHeightForLines(ctx, style, unwrapped.split('\n').length);
    if (layoutText(ctx, style, text, wrapWidth).overflow || height > rect.y2 - rect.y1 + SAME_EDGE) {
      return refuse(
        'text-overflow',
        'Some of this text overflows its box, and point text has no box to hide it. Make the box fit the text, then convert.'
      );
    }
    converted = { ...args, kind: 'point', text: unwrapped };
    const width = getTextWidth(ctx as CanvasRenderingContext2D, converted) + TEXT_PADDING * 2;
    box = anchoredBox(rect, width, height, style.align);
  }

  box = keepRotatedInk(rect, box, args.angle ?? 0);

  const linear = { ...transform, e: 0, f: 0 };
  if (!isIdentityAffineTransform(linear) && (differs(box.x1, rect.x1) || differs(box.y1, rect.y1))) {
    return refuse(
      'text-transformed',
      'This layer is rotated, scaled or skewed, and converting this text would move it.'
    );
  }

  converted = { ...converted, rect: box };
  // The box has to be one the next commit keeps: paragraph boxes are clamped to the canvas, and a
  // point box cannot start outside it.
  const settled = calculateNewRect(converted, canvasRef, imageSize);
  if (
    !settled ||
    differs(settled.x1, box.x1) ||
    differs(settled.y1, box.y1) ||
    differs(settled.x2, box.x2) ||
    differs(settled.y2, box.y2)
  ) {
    return refuse(
      'text-outside-canvas',
      'This text reaches past the canvas edge, so converting it would move it. Move it inside the canvas first.'
    );
  }
  return { ok: true, args: converted };
}

/** A run, possibly empty, of whitespace a wrap may drop or rewrite: every `\s` but NBSP, hard breaks included. */
const WHITESPACE_RUN = /[^\S\u00A0]*/y;

const whitespaceAt = (text: string, index: number): string => {
  WHITESPACE_RUN.lastIndex = index;
  return WHITESPACE_RUN.exec(text)![0];
};

/** Where a caret `offset` characters into the whitespace `run` sits in what a conversion `kept` of it. */
function caretInRun(run: string, kept: string, offset: number): number {
  const passed = run.slice(0, offset).split('\n');
  const breaks = kept.split('\n');
  // Hard breaks survive. A break the wrap added comes before them, so they are matched from the end.
  const added = breaks.length - run.split('\n').length;
  const lines = [breaks.slice(0, added + 1).join('\n'), ...breaks.slice(added + 1)];
  const line = passed.length - 1;
  const start = lines.slice(0, line).reduce((total, before) => total + before.length + 1, 0);
  return start + Math.min(passed[line]!.length, lines[line]!.length);
}

/**
 * Where a caret at `offset` of `from` sits in `to`, the same text after a conversion: `to` differs only
 * in whitespace that was dropped, or turned into a space or a line break. A hard break of `from` is
 * always one of `to`, so a caret never crosses it.
 */
export function caretAfterConversion(from: string, to: string, offset: number): number {
  let index = 0;
  let at = 0;
  while (index < offset && index < from.length) {
    const run = whitespaceAt(from, index);
    if (!run) {
      if (to[at] === from[index]) at += 1;
      index += 1;
      continue;
    }
    const kept = whitespaceAt(to, at);
    if (offset < index + run.length) return at + caretInRun(run, kept, offset - index);
    index += run.length;
    at += kept.length;
  }
  return at;
}
