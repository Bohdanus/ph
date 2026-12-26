/**
 * The pixel canvas fixture's rectangles under a transform, a negative size and degenerate input.
 *
 * The first four cases were tripwires for limits of `clearRect` (PEWORK-1424). The rest pin the coverage `fillRect` and `clearRect` share (PEWORK-1505). What that coverage
 * does not model is listed on `PixelContext` — `coveredRuns()`.
 */
import { describe, expect, it } from 'vitest';

import { PixelContext } from './pixelCanvas.ts';

const opaque = (width: number, height: number) => {
  const context = new PixelContext(width, height);
  context.fillStyle = '#c86432';
  context.fillRect(0, 0, width, height);
  return context;
};
const alphas = (context: PixelContext) => Array.from(context.pixels).filter((_byte, i) => i % 4 === 3);

/** The RGBA `opaque()` paints, and the RGBA of a blank or cleared pixel. */
const P = [200, 100, 50, 255];
const Z = [0, 0, 0, 0];
const bytes = (context: PixelContext) => Array.from(context.pixels);

describe('pixel canvas fixture: clearRect under a transform, a negative size and a non-finite argument', () => {
  it('clears the rectangle a translate moved, not the untransformed one', () => {
    const context = opaque(4, 3);
    context.translate(2, 1);
    context.clearRect(0, 0, 1, 1);
    // A browser clears device pixel (2, 1), index 6.
    expect(alphas(context)).toEqual([255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 255, 255]);
  });

  it('clears a rotated rectangle, not the axis-aligned one at the origin', () => {
    const context = opaque(4, 3);
    context.translate(3, 0);
    context.rotate(Math.PI / 2);
    context.clearRect(0, 0, 2, 1);
    // A browser clears device pixels (2, 0) and (2, 1), indexes 2 and 6.
    expect(alphas(context)).toEqual([255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255, 255]);
  });

  it('normalises a negative width and height to the rectangle they span', () => {
    const context = opaque(4, 3);
    context.clearRect(2, 2, -2, -2);
    // A browser clears columns 0 and 1 of rows 0 and 1.
    expect(alphas(context)).toEqual([0, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  });

  it('does nothing for an infinite width or height', () => {
    const context = opaque(4, 3);
    context.clearRect(0, 0, Infinity, Infinity);
    expect(alphas(context)).toEqual(new Array(12).fill(255));
  });
});

describe('pixel canvas fixture: fillRect and clearRect cover the same transformed rectangle (4 x 3)', () => {
  it('writes the translated rectangle, byte for byte', () => {
    const filled = new PixelContext(4, 3);
    filled.translate(1, 1);
    filled.fillStyle = '#c86432';
    filled.fillRect(0, 0, 2, 1);
    expect(bytes(filled)).toEqual([Z, Z, Z, Z, Z, P, P, Z, Z, Z, Z, Z].flat());

    const cleared = opaque(4, 3);
    cleared.translate(1, 1);
    cleared.clearRect(0, 0, 2, 1);
    expect(bytes(cleared)).toEqual([P, P, P, P, P, Z, Z, P, P, P, P, P].flat());
  });

  it('writes the rotated rectangle, byte for byte', () => {
    const filled = new PixelContext(4, 3);
    filled.translate(3, 0);
    filled.rotate(Math.PI / 2);
    filled.fillStyle = '#c86432';
    filled.fillRect(0, 0, 2, 1);
    expect(bytes(filled)).toEqual([Z, Z, P, Z, Z, Z, P, Z, Z, Z, Z, Z].flat());

    const cleared = opaque(4, 3);
    cleared.translate(3, 0);
    cleared.rotate(Math.PI / 2);
    cleared.clearRect(0, 0, 2, 1);
    expect(bytes(cleared)).toEqual([P, P, Z, P, P, P, Z, P, P, P, P, P].flat());
  });

  type Case = readonly [
    name: string,
    apply: (context: PixelContext) => void,
    rect: readonly [number, number, number, number],
    covered: readonly [string, string, string],
  ];
  const none = ['....', '....', '....'] as const;
  const untouched = () => {};

  const cases: readonly Case[] = [
    [
      'a half turn',
      (context) => {
        context.translate(4, 3);
        context.rotate(Math.PI);
      },
      [0, 0, 2, 1],
      ['....', '....', '..##'],
    ],
    [
      'a quarter turn back, whose float noise must not add a column',
      (context) => {
        context.translate(0, 3);
        context.rotate(-Math.PI / 2);
      },
      [0, 0, 2, 1],
      ['....', '#...', '#...'],
    ],
    ['an axis scale', (context) => context.scale(2, 1), [1, 1, 1, 1], ['....', '..##', '....']],
    [
      'a mirroring scale',
      (context) => {
        context.translate(4, 0);
        context.scale(-1, 1);
      },
      [0, 0, 1, 2],
      ['...#', '...#', '....'],
    ],
    [
      'a fractional scale that lands on whole pixels',
      // (0.1 + 0.2) * 10 is one ulp over 3: the fourth column must stay untouched.
      (context) => context.scale(0.1 + 0.2, 0.1 + 0.2),
      [0, 0, 10, 20 / 3],
      ['###.', '###.', '....'],
    ],
    ['a setTransform', (context) => context.setTransform(1, 0, 0, 1, 2, 1), [0, 0, 1, 1], ['....', '..#.', '....']],
    ['a negative width', untouched, [3, 1, -2, 1], ['....', '.##.', '....']],
    ['a negative height', untouched, [1, 3, 1, -2], ['....', '.#..', '.#..']],
    [
      'a negative size under a translate',
      (context) => context.translate(1, 0),
      [2, 2, -2, -1],
      ['....', '.##.', '....'],
    ],
    ['an overhang past the right and bottom', (c) => c.translate(3, 2), [0, 0, 5, 5], ['....', '....', '...#']],
    ['an overhang past the left and top', (c) => c.translate(-3, -2), [0, 0, 4, 3], ['#...', '....', '....']],
    ['a translate off the surface', (context) => context.translate(10, 0), [0, 0, 2, 2], none],
    ['a quarter turn off the left edge', (context) => context.rotate(Math.PI / 2), [0, 0, 2, 2], none],
    [
      'a quarter turn back onto the surface',
      (context) => context.rotate(Math.PI / 2),
      [0, -1, 2, 1],
      ['#...', '#...', '....'],
    ],
    // NOT what a browser does: fractional edges cover every touched pixel whole, as they do untransformed.
    ['a half-pixel translate', (context) => context.translate(0.5, 0), [0, 0, 1, 1], ['##..', '....', '....']],
    // Pixel centres, not the bounding box (which is the whole surface). A browser antialiases the edges of this fill.
    [
      'an eighth turn',
      (context) => {
        context.translate(2, -0.25);
        context.rotate(Math.PI / 4);
      },
      [0, 0, 2, 2],
      ['.##.', '.##.', '....'],
    ],
    ['a width of zero', untouched, [0.5, 0, 0, 2], none],
    ['a height of zero', untouched, [0, 0.5, 2, 0], none],
    ['a width that is not a number', untouched, [0, 0, Number.NaN, 2], none],
    ['an infinite origin', untouched, [-Infinity, 0, 2, 2], none],
    ['an infinite height', untouched, [0, 0, 2, Infinity], none],
    ['a scale of zero', (context) => context.scale(0, 1), [0, 0, 4, 3], none],
    ['a collapsing matrix', (context) => context.setTransform(1, 1, 1, 1, 0, 0), [0, 0, 4, 3], none],
  ];

  it.each(cases)('under %s', (_name, apply, rect, covered) => {
    const inside = Array.from(covered.join(''), (cell) => cell === '#');

    const filled = new PixelContext(4, 3);
    apply(filled);
    filled.fillStyle = '#c86432';
    filled.fillRect(...rect);
    expect(bytes(filled)).toEqual(inside.flatMap((hit) => (hit ? P : Z)));

    const cleared = opaque(4, 3);
    apply(cleared);
    cleared.clearRect(...rect);
    expect(bytes(cleared)).toEqual(inside.flatMap((hit) => (hit ? Z : P)));
  });
});

describe('pixel canvas fixture: rectangles and the drawing state', () => {
  it('restores the transform, the fill style and the global alpha', () => {
    const context = opaque(4, 3);
    context.save();
    context.translate(2, 1);
    context.fillStyle = 'transparent';
    context.globalAlpha = 0;
    context.save();
    context.translate(1, 1);
    context.clearRect(0, 0, 1, 1);
    context.restore();
    context.clearRect(0, 0, 1, 1);
    context.restore();
    context.clearRect(0, 0, 1, 1);
    expect(bytes(context)).toEqual([Z, P, P, P, P, P, Z, P, P, P, P, Z].flat());

    context.fillRect(0, 0, 1, 1);
    expect(bytes(context)).toEqual([P, P, P, P, P, P, Z, P, P, P, P, Z].flat());
  });

  it.each([
    ['a transparent fill style', (context: PixelContext) => void (context.fillStyle = 'rgba(9, 9, 9, 0)')],
    ['a global alpha of 0', (context: PixelContext) => void (context.globalAlpha = 0)],
  ])('leaves every byte when filling with %s', (_name, apply) => {
    const context = new PixelContext(2, 1);
    context.pixels.set([80, 90, 100, 128, 1, 2, 3, 0]);
    context.translate(1, 0);
    apply(context);
    context.fillRect(-1, 0, 2, 1);
    expect(bytes(context)).toEqual([80, 90, 100, 128, 1, 2, 3, 0]);
  });

  it('zeroes all four channels on a clear, whatever alpha, fill style and composite mode say', () => {
    const context = new PixelContext(3, 1);
    context.pixels.set([80, 90, 100, 128, 1, 2, 3, 0, 4, 5, 6, 7]);
    context.globalAlpha = 0;
    context.fillStyle = 'transparent';
    context.globalCompositeOperation = 'destination-over';
    context.clearRect(0, 0, 2, 1);
    expect(bytes(context)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 4, 5, 6, 7]);
  });
});
