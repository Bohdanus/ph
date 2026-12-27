/**
 * Open defects of the pixel canvas fixture's drawing state, each an `it.fails` tripwire that asserts what a canvas does.
 *
 * The fixture documents these as not modelled (see `PixelContext` — `coveredRuns()` and the composite and alpha
 * setters). They are listed here because the fixture neither throws nor warns for them: a test that relies on one draws
 * something different from a browser and still passes. When one is fixed its tripwire starts passing, `it.fails` then
 * fails, and the case must move to an ordinary test.
 */
import { describe, expect, it } from 'vitest';

import { PixelContext } from './pixelCanvas.ts';

/** The rows of a surface as pictures: '#' where the pixel is painted (alpha above zero). */
const picture = (context: PixelContext): string[] => {
  const rows: string[] = [];
  for (let row = 0; row < context.height; row += 1) {
    let text = '';
    for (let column = 0; column < context.width; column += 1) {
      text += context.pixels[(row * context.width + column) * 4 + 3] > 0 ? '#' : '.';
    }
    rows.push(text);
  }
  return rows;
};

const blank = (width: number, height: number) => {
  const context = new PixelContext(width, height);
  context.fillStyle = '#ffffff';
  return context;
};

/** A rectangular clip, written as a canvas takes it: the fixture's `rect` takes no arguments because it only records. */
const clipTo = (context: PixelContext, x: number, y: number, width: number, height: number): void => {
  const canvas = context as unknown as CanvasRenderingContext2D;
  canvas.beginPath();
  canvas.rect(x, y, width, height);
  canvas.clip();
};

describe('pixel canvas fixture: a transform call with a non-finite argument is ignored by a canvas', () => {
  it.fails.each([
    ['translate', (context: PixelContext) => context.translate(Number.NaN, 0)],
    ['scale', (context: PixelContext) => context.scale(Infinity, 1)],
    ['rotate', (context: PixelContext) => context.rotate(Number.NaN)],
    ['transform', (context: PixelContext) => context.transform(1, 0, 0, 1, 0, -Infinity)],
    ['setTransform', (context: PixelContext) => context.setTransform(Number.NaN, 0, 0, 1, 0, 0)],
  ])('%s leaves the transform as it was', (_name, call) => {
    const context = blank(4, 3);
    context.translate(1, 1);
    call(context);
    context.fillRect(0, 0, 1, 1);
    // The earlier translate still applies.
    expect(picture(context)).toEqual(['....', '.#..', '....']);
  });
});

describe('pixel canvas fixture: clip() restricts what is drawn', () => {
  it.fails('restricts fillRect to the clip rectangle', () => {
    const context = blank(4, 3);
    clipTo(context, 1, 1, 2, 1);
    context.fillRect(0, 0, 4, 3);
    expect(picture(context)).toEqual(['....', '.##.', '....']);
  });

  it.fails('restricts clearRect to the clip rectangle', () => {
    const context = blank(4, 3);
    context.fillRect(0, 0, 4, 3);
    clipTo(context, 1, 1, 2, 1);
    context.clearRect(0, 0, 4, 3);
    expect(picture(context)).toEqual(['####', '#..#', '####']);
  });
});

describe('pixel canvas fixture: the composite mode and the alpha are applied as a canvas applies them', () => {
  it.fails('destination-out with an opaque fill erases the covered pixels', () => {
    const context = blank(4, 3);
    context.fillRect(0, 0, 4, 3);
    context.globalCompositeOperation = 'destination-out';
    context.fillRect(0, 0, 2, 1);
    expect(picture(context)).toEqual(['..##', '####', '####']);
  });

  it.fails('ignores an assignment of a global alpha above 1', () => {
    const context = blank(2, 1);
    context.globalAlpha = 0.5;
    context.globalAlpha = 2;
    context.fillRect(0, 0, 1, 1);
    // Half of 255 may round either way.
    expect(Math.abs(context.pixels[3] - 128)).toBeLessThanOrEqual(1);
  });

  it.fails('ignores an assignment of a global alpha that is not a number', () => {
    const context = blank(2, 1);
    context.globalAlpha = 0.5;
    context.globalAlpha = Number.NaN;
    context.fillRect(0, 0, 1, 1);
    // Half of 255 may round either way.
    expect(Math.abs(context.pixels[3] - 128)).toBeLessThanOrEqual(1);
  });
});
