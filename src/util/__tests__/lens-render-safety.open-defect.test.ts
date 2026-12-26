/**
 * PEWORK-1398 tripwires. Each `it.fails` states the behaviour the card asked for or the module's own promise, and passes today
 * because the behaviour is missing. When one starts to fail as a test (it.fails turns red once the behaviour exists), delete the
 * tripwire and land a real test in lens-render-safety.test.ts.
 */
import { describe, expect, it } from 'vitest';

import {
  LensInputError,
  warpLensCorrected,
  type LensGeometry,
  type LensRgbImage,
  type LensWarpOptions,
} from '../lens-geometry.ts';

function geometry(): LensGeometry {
  return { width: 60, height: 40, k1: 0, k2: 0, k3: 0, p1: 0, p2: 0, tcaRedScale: 1, tcaBlueScale: 1 };
}

function sourceFor(g: LensGeometry): LensRgbImage {
  return { width: g.width, height: g.height, data: new Float32Array(g.width * g.height * 3) };
}

describe('open defects in the lens warp (PEWORK-1398)', () => {
  // The card asks for bounded work and cancellation. The only bound is the memory and pixel cap; a warp that was admitted runs to
  // the end on the calling thread and has no way to be stopped. The option name below is a guess: replace it with the real one.
  it.fails('stops a warp whose abort signal has already fired, before it does any work', () => {
    const controller = new AbortController();
    controller.abort();
    const g = geometry();
    const options = { signal: controller.signal } as unknown as LensWarpOptions;
    expect(() => warpLensCorrected(sourceFor(g), g, options)).toThrow(/abort/i);
  });

  // Every other invalid input is a LensInputError with a code; a source without a data array is an untyped TypeError from a
  // destructuring. It can only come from a caller that ignores the types, and it still happens before any allocation.
  it.fails('refuses a source with no data array with a typed error', () => {
    const g = geometry();
    const broken = { width: g.width, height: g.height } as unknown as LensRgbImage;
    expect(() => warpLensCorrected(broken, g)).toThrow(LensInputError);
  });

  // The same for a limit that is not a number: the BigInt reaches `Math.min` and throws a TypeError instead of failing closed.
  it.fails('fails closed on a limit that is a BigInt, like every other value that is not a limit', () => {
    const g = geometry();
    const limits = { maxWorkingBytes: 10n } as unknown as LensWarpOptions['limits'];
    expect(() => warpLensCorrected(sourceFor(g), g, { limits })).toThrow(LensInputError);
  });
});
