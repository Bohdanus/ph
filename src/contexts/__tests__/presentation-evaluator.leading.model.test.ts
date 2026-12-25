import { describe, expect, it } from 'vitest';
import { scaleTextArgs } from '../presentation-evaluator.ts';

/**
 * A fixed leading is a length in the unit of the type size, so it has to follow the size when a layer is
 * resized: the line step stays the same multiple of the size, whatever the shape of the resize.
 */
const SOURCE = { x: 0, y: 0, width: 400, height: 300 };
const to = (sx: number, sy: number) => ({ x: 0, y: 0, width: 400 * sx, height: 300 * sy });
const args = { toolName: 'text' as const, fontSize: 12, leading: 30, lineHeight: 1.2 };

describe('resizing a layer with a fixed leading', () => {
  it.each([
    [2, 2],
    [0.5, 0.5],
    [1 / 3, 1 / 3],
    [2, 0.5],
    [4, 1],
    [1, 9],
    [0.2, 1.7],
  ])('scales the size and the leading by the same factor for a resize of %s by %s', (sx, sy) => {
    const out = scaleTextArgs(args, SOURCE, to(sx, sy));
    const factor = Math.sqrt(sx * sy);

    expect(out.fontSize).toBeCloseTo(12 * factor, 9);
    expect(out.leading).toBeCloseTo(30 * factor, 9);
    expect(out.leading / out.fontSize).toBeCloseTo(30 / 12, 9);
  });

  it('keeps a 1 px leading proportional at half, double and a third', () => {
    for (const factor of [0.5, 2, 1 / 3]) {
      const out = scaleTextArgs({ ...args, leading: 1 }, SOURCE, to(factor, factor));
      expect(out.leading).toBeCloseTo(factor, 12);
    }
  });

  it('follows the size for a mirrored layer, and leaves the source record as it was', () => {
    const source = { ...args };
    const out = scaleTextArgs(source, SOURCE, { x: 0, y: 0, width: -800, height: 600 });

    expect(out.leading).toBeCloseTo(60, 9);
    expect(source).toEqual(args);
    expect(out).not.toBe(source);
  });

  it('adds nothing to text without a fixed leading, and passes a leading that is not a number through', () => {
    const resized = to(2, 2);
    expect(scaleTextArgs({ toolName: 'text' as const, fontSize: 12 }, SOURCE, resized)).not.toHaveProperty('leading');
    expect(scaleTextArgs({ ...args, leading: undefined }, SOURCE, resized).leading).toBeUndefined();
    expect(scaleTextArgs({ ...args, leading: null as unknown as number }, SOURCE, resized).leading).toBeNull();
    expect(scaleTextArgs({ ...args, leading: '30' as unknown as number }, SOURCE, resized).leading).toBe('30');
    expect(scaleTextArgs({ ...args, leading: Number.NaN }, SOURCE, resized).leading).toBeNaN();
  });

  it('does not scale anything when the source rectangle is unusable', () => {
    expect(scaleTextArgs(args, { x: 0, y: 0, width: 0, height: 300 }, to(2, 2))).toBe(args);
  });
});
