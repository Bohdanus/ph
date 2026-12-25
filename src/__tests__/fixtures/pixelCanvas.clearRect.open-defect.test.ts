/**
 * Tripwires for the limits of the pixel canvas fixture's clearRect (PEWORK-1424).
 *
 * Goes in src/__tests__/fixtures/ beside canvas-contract.test.ts. No registration is needed: it is under src/.
 *
 * Each case is an `it.fails`: it passes today BECAUSE the fixture does not do what the Canvas 2D specification says. The
 * fixture's clearRect covers the same device pixels fillRect covers, which is the card's stated scope, so these are
 * limits shared with fillRect, not regressions of the change. They are recorded so that a test that clears under a
 * transform, with a negative size or with an infinite size is not mistaken for one the fixture models. When the fixture
 * learns one of them the case starts to fail: delete `.fails` and keep the assertion.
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

describe('pixel canvas fixture: clearRect limits it shares with fillRect', () => {
  it.fails('clears the rectangle a translate moved, not the untransformed one', () => {
    const context = opaque(4, 3);
    context.translate(2, 1);
    context.clearRect(0, 0, 1, 1);
    // A browser clears device pixel (2, 1), index 6.
    expect(alphas(context)).toEqual([255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 255, 255]);
  });

  it.fails('clears a rotated rectangle, not the axis-aligned one at the origin', () => {
    const context = opaque(4, 3);
    context.translate(3, 0);
    context.rotate(Math.PI / 2);
    context.clearRect(0, 0, 2, 1);
    // A browser clears device pixels (2, 0) and (2, 1), indexes 2 and 6.
    expect(alphas(context)).toEqual([255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255, 255]);
  });

  it.fails('normalises a negative width and height to the rectangle they span', () => {
    const context = opaque(4, 3);
    context.clearRect(2, 2, -2, -2);
    // A browser clears columns 0 and 1 of rows 0 and 1.
    expect(alphas(context)).toEqual([0, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  });

  it.fails('does nothing for an infinite width or height', () => {
    const context = opaque(4, 3);
    context.clearRect(0, 0, Infinity, Infinity);
    expect(alphas(context)).toEqual(new Array(12).fill(255));
  });
});
