/**
 * Review additions for the pixel canvas fixture's clearRect (PEWORK-1424).
 *
 * Goes in src/__tests__/fixtures/ beside canvas-contract.test.ts. No registration is needed: it is under src/.
 *
 * canvas-contract.test.ts pins clearRect with rectangles that are whole numbers, that end on the surface's bottom
 * edge and that are drawn with one fill style, one global alpha and one composite operation. These cases pin what
 * those leave open: the rectangle's four bounds (fractional edges, a rectangle that stops short of the bottom, one
 * that overhangs the left or right edge on a row that is not the last), a surface taller than it is wide, a clear that
 * does not depend on the drawing state, a context bound to a host that was resized, and that a clear is the same
 * rectangle a fill of the same arguments paints.
 */
import { describe, expect, it } from 'vitest';

import { PixelContext } from './pixelCanvas.ts';

/** mulberry32: a failing rectangle replays from its seed. */
const seeded = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Every pixel opaque-ish and distinct, so a cleared pixel and a kept pixel cannot be mistaken for each other. */
const painted = (width: number, height: number) => {
  const context = new PixelContext(width, height);
  for (let i = 0; i < width * height; i += 1) context.pixels.set([10 + i, 100 + i, 200 - i, 255 - (i % 2)], i * 4);
  return context;
};

/** Row-major pixel indexes whose four bytes are all zero. */
const zeroed = (context: PixelContext) => {
  const out: number[] = [];
  for (let i = 0; i < context.pixels.length / 4; i += 1) {
    if (context.pixels.slice(i * 4, i * 4 + 4).every((byte) => byte === 0)) out.push(i);
  }
  return out;
};

/** The surface as it was, with the listed pixels zeroed: every other byte must be exactly what it was. */
const expectOnly = (context: PixelContext, original: Uint8ClampedArray, cleared: readonly number[]) => {
  const expected = new Uint8ClampedArray(original);
  for (const index of cleared) expected.fill(0, index * 4, index * 4 + 4);
  expect(Array.from(context.pixels)).toEqual(Array.from(expected));
};

describe('pixel canvas fixture: clearRect bounds on a 4 x 3 surface', () => {
  it.each([
    ['stops above the bottom edge', [1, 0, 2, 2], [1, 2, 5, 6]],
    ['starts at the left edge', [0, 1, 2, 1], [4, 5]],
    ['overhangs the left edge', [-2, 1, 4, 1], [4, 5]],
    ['overhangs the right edge of a row that is not the last', [2, 0, 10, 1], [2, 3]],
    ['overhangs the bottom edge', [3, 1, 5, 9], [7, 11]],
    ['is the one pixel in the last row and column', [3, 2, 1, 1], [11]],
    ['is the whole surface', [0, 0, 4, 3], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
    ['has fractional edges: every pixel it touches', [0.5, 0.5, 1, 1], [0, 1, 4, 5]],
    ['starts and ends inside a pixel', [0.25, 0.25, 1.1, 0.1], [0, 1]],
    ['starts past the middle of a pixel', [1.75, 0.75, 0.5, 0.5], [1, 2, 5, 6]],
  ] as const)('a rectangle that %s clears exactly its pixels', (_name, [x, y, width, height], expected) => {
    const context = painted(4, 3);
    const original = new Uint8ClampedArray(context.pixels);
    context.clearRect(x, y, width, height);
    expectOnly(context, original, expected);
  });

  it.each([
    ['x', [Number.NaN, 0, 4, 3]],
    ['y', [0, Number.NaN, 4, 3]],
    ['width', [0, 0, Number.NaN, 3]],
    ['height', [0, 0, 4, Number.NaN]],
    ['x of minus infinity', [Number.NEGATIVE_INFINITY, 0, 4, 3]],
    ['height of zero', [0, 0, 4, 0]],
    ['y below the surface', [0, 3, 4, 3]],
    ['x right of the surface', [4, 0, 3, 3]],
  ] as const)('leaves every byte for a rectangle with a non-number or empty %s', (_name, [x, y, width, height]) => {
    const context = painted(4, 3);
    const original = new Uint8ClampedArray(context.pixels);
    context.clearRect(x, y, width, height);
    expectOnly(context, original, []);
  });
});

describe('pixel canvas fixture: clearRect on a surface taller than it is wide (2 x 4)', () => {
  it('clears every row of a rectangle that overhangs the bottom', () => {
    const context = painted(2, 4);
    context.clearRect(0, 0, 9, 9);
    expect(zeroed(context)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('clears a column through the rows in between', () => {
    const context = painted(2, 4);
    const original = new Uint8ClampedArray(context.pixels);
    context.clearRect(1, 1, 1, 2);
    expectOnly(context, original, [3, 5]);
  });
});

describe('pixel canvas fixture: clearRect does not depend on the drawing state', () => {
  const states: readonly (readonly [string, (context: PixelContext) => void])[] = [
    ['a global alpha of 0', (context) => void (context.globalAlpha = 0)],
    ['a global alpha of one half', (context) => void (context.globalAlpha = 0.5)],
    ['a transparent fill style', (context) => void (context.fillStyle = 'rgba(0, 0, 0, 0)')],
    ['the transparent keyword as fill style', (context) => void (context.fillStyle = 'transparent')],
    ['an eight-digit colour of alpha 0', (context) => void (context.fillStyle = '#ff000000')],
    ['the copy composite operation', (context) => void (context.globalCompositeOperation = 'copy')],
    ['the xor composite operation', (context) => void (context.globalCompositeOperation = 'xor')],
    [
      'the destination-out composite operation',
      (context) => void (context.globalCompositeOperation = 'destination-out'),
    ],
    ['the multiply composite operation', (context) => void (context.globalCompositeOperation = 'multiply')],
    ['the source-in composite operation', (context) => void (context.globalCompositeOperation = 'source-in')],
    [
      'a shadow',
      (context) => {
        context.shadowColor = 'red';
        context.shadowBlur = 4;
        context.shadowOffsetX = 3;
      },
    ],
    ['a filter', (context) => void (context.filter = 'blur(3px)')],
  ];

  it.each(states)('clears the same pixels under %s', (_name, apply) => {
    const context = painted(4, 3);
    const original = new Uint8ClampedArray(context.pixels);
    apply(context);
    context.clearRect(1, 0, 2, 2);
    expectOnly(context, original, [1, 2, 5, 6]);
  });

  it('clears the colour of a pixel whose alpha is already 0, which a transparent source-over fill leaves', () => {
    const context = new PixelContext(2, 1);
    context.pixels.set([80, 90, 100, 255, 1, 2, 3, 0]);
    context.fillStyle = 'rgba(0, 0, 0, 0)';
    context.fillRect(0, 0, 2, 1);
    expect(Array.from(context.pixels)).toEqual([80, 90, 100, 255, 1, 2, 3, 0]);
    context.clearRect(0, 0, 2, 1);
    expect(Array.from(context.pixels)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('pixel canvas fixture: clearRect on a context bound to a host', () => {
  it('works on the host-sized buffer after the host was resized', () => {
    const host = { width: 2, height: 2 };
    const context = new PixelContext(2, 2).attachHost(host);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 2, 2);
    host.width = 3;
    host.height = 3;
    context.clearRect(0, 0, 3, 3);
    expect(context.pixels.length).toBe(3 * 3 * 4);
    expect(zeroed(context)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('pixel canvas fixture: clearRect is the rectangle a fill of the same arguments paints', () => {
  it('clears exactly the pixels an opaque fillRect paints, for whole, fractional, negative, huge and non-number rectangles', () => {
    const next = seeded(1424);
    const wild = [Number.NaN, Infinity, -Infinity, 1e9, -1e9, 0, -0, 0.5, -0.5, 1.5, 7, -7, 2 ** 53, 1e300];
    for (let round = 0; round < 1500; round += 1) {
      const rect = [0, 0, 0, 0].map(() =>
        next() < 0.25 ? wild[Math.floor(next() * wild.length)] : (next() - 0.3) * 16
      ) as [number, number, number, number];
      const cleared = painted(5, 4);
      const original = new Uint8ClampedArray(cleared.pixels);
      cleared.clearRect(...rect);
      const filled = new PixelContext(5, 4);
      filled.fillStyle = '#ffffff';
      filled.fillRect(...rect);
      const covered = Array.from({ length: 20 }, (_unused, i) => i).filter((i) => filled.pixels[i * 4 + 3] !== 0);
      expectOnlyWithMessage(cleared, original, covered, `round ${round}, rectangle ${String(rect)}`);
    }
  });

  it('matches a per-pixel model for whole-number rectangles on random bytes', () => {
    const next = seeded(20261225);
    for (let round = 0; round < 400; round += 1) {
      const width = 6;
      const height = 5;
      const context = new PixelContext(width, height);
      for (let i = 0; i < context.pixels.length; i += 1)
        context.pixels[i] = next() < 0.15 ? 0 : 1 + Math.floor(next() * 255);
      const original = new Uint8ClampedArray(context.pixels);
      const x = Math.floor(next() * 17) - 6;
      const y = Math.floor(next() * 15) - 5;
      const w = 1 + Math.floor(next() * 10);
      const h = 1 + Math.floor(next() * 9);
      context.clearRect(x, y, w, h);
      const expected = new Uint8ClampedArray(original);
      for (let py = 0; py < height; py += 1) {
        for (let px = 0; px < width; px += 1) {
          if (px >= x && px < x + w && py >= y && py < y + h)
            expected.fill(0, (py * width + px) * 4, (py * width + px) * 4 + 4);
        }
      }
      expect(Array.from(context.pixels), `round ${round}, rectangle ${x},${y},${w},${h}`).toEqual(Array.from(expected));
    }
  });
});

function expectOnlyWithMessage(
  context: PixelContext,
  original: Uint8ClampedArray,
  cleared: readonly number[],
  message: string
) {
  const expected = new Uint8ClampedArray(original);
  for (const index of cleared) expected.fill(0, index * 4, index * 4 + 4);
  expect(Array.from(context.pixels), message).toEqual(Array.from(expected));
}
