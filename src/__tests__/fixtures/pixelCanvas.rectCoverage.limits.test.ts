/**
 * Rectangle coverage in the pixel canvas fixture: the transform API the coverage rule is built on, the oblique and
 * fractional cases whose rule the fixture documents, and the reads that must ignore the transform.
 *
 * Every expectation is a literal picture worked out from the canvas 2D definitions (a transformed rectangle is a
 * path; a pixel is covered when the path covers it) or, where the fixture documents a limit, from that documented
 * rule. A '#' is a pixel whose alpha is not zero, a '.' is a transparent one.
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
const opaque = (width: number, height: number) => {
  const context = blank(width, height);
  context.fillRect(0, 0, width, height);
  return context;
};
/** What a clear of the same rectangle leaves: the complement of what a fill of it paints. */
const survivors = (context: PixelContext): string[] =>
  picture(context).map((row) => Array.from(row, (cell) => (cell === '#' ? '.' : '#')).join(''));

type Apply = (context: PixelContext) => void;
type Rect = readonly [number, number, number, number];

/** A fill and a clear of one rectangle under one setup, as the picture the fill paints. */
const bothAgree = (width: number, height: number, apply: Apply, rect: Rect, painted: readonly string[]) => {
  const filled = blank(width, height);
  apply(filled);
  filled.fillRect(...rect);
  expect(picture(filled)).toEqual(painted);

  const cleared = opaque(width, height);
  apply(cleared);
  cleared.clearRect(...rect);
  expect(survivors(cleared)).toEqual(painted);
};

describe('pixel canvas fixture: the transform calls compose the way a canvas does', () => {
  it('translate after a scale moves in the scaled space', () => {
    // x' = 2 * (x + 1): the unit square lands on columns 2 and 3.
    bothAgree(
      4,
      3,
      (context) => {
        context.scale(2, 1);
        context.translate(1, 0);
      },
      [0, 0, 1, 1],
      ['..##', '....', '....']
    );
  });

  it('translate after a quarter turn moves along the turned axes', () => {
    // (x, y) -> rotate (-y, x) of (x, y - 2) = (2 - y, x): the unit square lands on column 1, row 0.
    bothAgree(
      4,
      3,
      (context) => {
        context.rotate(Math.PI / 2);
        context.translate(0, -2);
      },
      [0, 0, 1, 1],
      ['.#..', '....', '....']
    );
  });

  it('transform() multiplies the current matrix by the one given, in the given order', () => {
    // transform(0, 1, -1, 0, 3, 0): x' = 3 - y, y' = x.
    bothAgree(4, 3, (context) => context.transform(0, 1, -1, 0, 3, 0), [0, 0, 2, 1], ['..#.', '..#.', '....']);
    // Two translations add.
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(1, 0);
        context.transform(1, 0, 0, 1, 1, 1);
      },
      [0, 0, 1, 1],
      ['....', '..#.', '....']
    );
  });

  it('setTransform replaces the current matrix instead of composing with it', () => {
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(3, 0);
        context.scale(2, 2);
        context.setTransform(1, 0, 0, 1, 1, 0);
      },
      [0, 0, 1, 1],
      ['.#..', '....', '....']
    );
  });

  it('resetTransform returns to the identity', () => {
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(3, 2);
        context.resetTransform();
      },
      [0, 0, 1, 1],
      ['#...', '....', '....']
    );
  });

  it('a restore with nothing saved changes nothing and does not throw', () => {
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(1, 1);
        context.restore();
        context.restore();
      },
      [0, 0, 1, 1],
      ['....', '.#..', '....']
    );
  });

  it('restores the matrix that setTransform replaced', () => {
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(1, 0);
        context.save();
        context.setTransform(1, 0, 0, 1, 3, 2);
        context.restore();
      },
      [0, 0, 1, 1],
      ['.#..', '....', '....']
    );
  });
});

describe('pixel canvas fixture: a shear covers the pixels whose centre maps inside, edges half-open', () => {
  // x' = x + y: the 2 x 2 square becomes a parallelogram. Pixel (c, r) has its centre at user x = c - r, user y = r + 0.5,
  // so it is inside when 0 <= c - r < 2: the left edge counts, the right edge does not.
  const horizontal = (context: PixelContext) => context.setTransform(1, 0, 1, 1, 0, 0);
  // y' = x + y: the same square, sheared the other way. Pixel (c, r) is inside when 0 <= r - c < 2.
  const vertical = (context: PixelContext) => context.setTransform(1, 1, 0, 1, 0, 0);

  it('covers a row from the pixel whose centre sits on the left edge and stops before the right edge', () => {
    bothAgree(5, 3, horizontal, [0, 0, 2, 2], ['##...', '.##..', '.....']);
  });

  it('covers a column from the pixel whose centre sits on the top edge and stops before the bottom edge', () => {
    bothAgree(4, 4, vertical, [0, 0, 2, 2], ['#...', '##..', '.#..', '....']);
  });

  it('reaches the corner that extends the bounds the furthest', () => {
    // The corner (2, 2) maps to (4, 2): without it the bounds would end at column 2.
    bothAgree(6, 2, horizontal, [0, 0, 2, 2], ['##....', '.##...']);
  });

  it('spans a negative extent the same way', () => {
    bothAgree(5, 3, horizontal, [2, 2, -2, -2], ['##...', '.##..', '.....']);
  });
});

describe('pixel canvas fixture: a rectangle that cannot be drawn covers nothing, wherever it would land', () => {
  const collapsing: ReadonlyArray<readonly [string, readonly [number, number, number, number, number, number]]> = [
    ['a matrix that collapses x onto a fractional column', [0, 0, 0, 1, 2.5, 0]],
    ['a matrix that collapses y onto a fractional row', [1, 0, 0, 0, 0, 1.5]],
    ['a matrix that collapses both axes onto one line', [1, 1, 1, 1, 0.5, 0]],
  ];
  it.each(collapsing)('under %s', (_name, matrix) => {
    bothAgree(4, 3, (context) => context.setTransform(...matrix), [0, 0, 4, 3], ['....', '....', '....']);
  });

  it.each([
    ['an infinite height under a shear', [0, 0, 2, Infinity]],
    ['an infinite width under a shear', [0, 0, Infinity, 2]],
    ['an infinite origin under a shear', [Infinity, 0, 2, 2]],
    ['a width that is not a number under a shear', [0, 0, Number.NaN, 2]],
  ] as const)('does not draw %s', (_name, rect) => {
    bothAgree(5, 3, (context) => context.setTransform(1, 0, 1, 1, 0, 0), rect, ['.....', '.....', '.....']);
  });
});

describe('pixel canvas fixture: fractional device edges', () => {
  // The fixture has no partial coverage: it covers every pixel the device rectangle touches. A browser antialiases
  // these edges, so these pictures pin the documented rule, not a browser's output.
  it('cover whole pixels under a quarter turn, as they do under a translate', () => {
    // x' = 0.25 - y, y' = x: the rectangle spans x' in [-0.75, 0.25], which does not reach the centre of column 0, yet
    // column 0 is touched. A rule that sampled pixel centres here would paint nothing.
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(0.25, 0);
        context.rotate(Math.PI / 2);
      },
      [0, 0, 2, 1],
      ['#...', '#...', '....']
    );
  });

  it('cover whole pixels under a mirror', () => {
    // x' = 2.5 - x: the unit square spans [1.5, 2.5], so columns 1 and 2 are touched.
    bothAgree(
      4,
      3,
      (context) => {
        context.translate(2.5, 0);
        context.scale(-1, 1);
      },
      [0, 0, 1, 1],
      ['.##.', '....', '....']
    );
  });

  it('do not treat an offset of a millionth of a pixel as float noise', () => {
    bothAgree(4, 3, (context) => context.translate(0.000001, 0), [0, 0, 1, 1], ['##..', '....', '....']);
  });

  it('are snapped when they are only the float noise of a scale: no extra column on the right', () => {
    // 1.1 * 100 is 110.00000000000001. The rectangle ends on column 110, not on 111.
    const width = 120;
    const filled = blank(width, 1);
    filled.scale(1.1, 1);
    filled.fillRect(0, 0, 100, 1);
    expect(picture(filled)[0].indexOf('.')).toBe(110);
    expect(picture(filled)[0].lastIndexOf('#')).toBe(109);
  });

  it('are snapped when they are only the float noise of a scale: no extra column on the left', () => {
    // 1.15 * 100 is 114.99999999999999. The rectangle starts on column 115, not on 114.
    const filled = blank(140, 1);
    filled.scale(1.15, 1);
    filled.fillRect(100, 0, 20, 1);
    expect(picture(filled)[0].indexOf('#')).toBe(115);
    expect(picture(filled)[0].lastIndexOf('#')).toBe(137);
  });

  it('are not snapped without a transform: a rectangle a hair past a pixel touches the next one', () => {
    // The untransformed path keeps its original rule, so the noise snap must not reach it.
    const filled = blank(4, 1);
    filled.fillRect(0, 0, 1.0000000001, 1);
    expect(picture(filled)).toEqual(['##..']);
  });
});

describe('pixel canvas fixture: reads and draws next to a transform', () => {
  it('getImageData reads device pixels, ignoring the transform', () => {
    const context = new PixelContext(4, 3);
    context.pixels.set([9, 8, 7, 255], 0);
    context.pixels.set([1, 2, 3, 255], (1 * 4 + 2) * 4);
    context.translate(2, 1);
    context.scale(2, 2);
    expect(Array.from(context.getImageData(0, 0, 1, 1).data)).toEqual([9, 8, 7, 255]);
    expect(Array.from(context.getImageData(2, 1, 1, 1).data)).toEqual([1, 2, 3, 255]);
  });

  it('putImageData writes device pixels, ignoring the transform', () => {
    const context = new PixelContext(4, 3);
    context.translate(2, 1);
    context.scale(2, 2);
    context.putImageData({ data: new Uint8ClampedArray([5, 6, 7, 255]), width: 1, height: 1 } as ImageData, 1, 0);
    expect(picture(context)).toEqual(['.#..', '....', '....']);
  });

  it.each([
    ['a translate', (context: PixelContext) => context.translate(2, 1)],
    ['a mirror', (context: PixelContext) => context.setTransform(-1, 0, 0, 1, 3, 0)],
    ['a quarter turn', (context: PixelContext) => context.setTransform(0, 1, -1, 0, 4, 0)],
    ['a scale', (context: PixelContext) => context.scale(2, 2)],
    ['a mirrored quarter turn', (context: PixelContext) => context.setTransform(0, -1, -1, 0, 3, 3)],
  ])('drawImage and fillRect put a 2 x 1 rectangle on the same pixels under %s', (_name, apply) => {
    const source = { width: 2, height: 1, pixels: new Uint8ClampedArray(8).fill(255) };
    const drawn = new PixelContext(6, 6);
    apply(drawn);
    drawn.drawImage(source, 0, 0);

    const filled = blank(6, 6);
    apply(filled);
    filled.fillRect(0, 0, 2, 1);

    expect(picture(drawn)).toEqual(picture(filled));
    expect(picture(filled).join('').split('#').length - 1).toBeGreaterThan(0);
  });
});
