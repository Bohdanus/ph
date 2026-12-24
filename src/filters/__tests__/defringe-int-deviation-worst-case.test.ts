/**
 * PEWORK-1038 DF-2, from an independent review. The integer version leaves an isolated gated pixel whose
 * neighbours all carry integer weight 0, while the float version (weights about 1e-4, above its 1e-9 floor)
 * moves it. This 9 x 9 crop of an adversarial 4 px cell mosaic (listed below, so no generator is needed) makes
 * that difference 255 levels: a pure magenta pixel stays magenta in the integer version and turns green,
 * (0, 194, 42), in the float one. The documentation of the deviation cites this test.
 *
 * Only the centre pixel is asserted: it is the only pixel of the crop whose result does not depend on the crop's
 * border (halo = reach 1 + max(3, width 2 + 1) = 4 on every side).
 */
import { describe, expect, it } from 'vitest';
import { reduceColorFringingInt } from '../defringe-int.ts';
import { reduceColorFringing } from '../reduce-color-fringing.ts';

const ROWS = [
  '070408 070408 ff56f6 ff56f6 ff56f6 e9fff9 e9fff9 e9fff9 ff52ab',
  '070408 070408 ff56f6 ff56f6 ff56f6 e9fff9 e9fff9 e9fff9 ff52ab',
  '070408 070408 ff56f6 ff56f6 ff56f6 e9fff9 e9fff9 e9fff9 ff52ab',
  'ff0000 ff0000 ff00ff ff00ff ff00ff 42f865 42f865 42f865 efefb4',
  'ff0000 ff0000 ff00ff ff00ff ff00ff 42f865 42f865 42f865 efefb4',
  'ff0000 ff0000 ff00ff ff00ff ff00ff 42f865 42f865 42f865 efefb4',
  'fcd3c1 fcd3c1 cadbd8 cadbd8 cadbd8 66ca4c 66ca4c 66ca4c 24150c',
  'fcd3c1 fcd3c1 cadbd8 cadbd8 cadbd8 66ca4c 66ca4c 66ca4c 24150c',
  'fcd3c1 fcd3c1 cadbd8 cadbd8 cadbd8 66ca4c 66ca4c 66ca4c 24150c',
];

const image = (() => {
  const data = new Uint8ClampedArray(9 * 9 * 4);
  ROWS.forEach((row, y) =>
    row.split(' ').forEach((hex, x) => {
      const o = (y * 9 + x) * 4;
      data[o] = parseInt(hex.slice(0, 2), 16);
      data[o + 1] = parseInt(hex.slice(2, 4), 16);
      data[o + 2] = parseInt(hex.slice(4, 6), 16);
      data[o + 3] = 255;
    })
  );
  return { width: 9, height: 9, data };
})();

describe('reduceColorFringingInt: the deviation from the float version has no small bound', () => {
  it('a magenta pixel among gated neighbours: integer leaves it, float turns it green (255 levels apart)', () => {
    const params = { purpleAmount: 100, greenAmount: 100, fringeWidth: 2, reach: 1 };
    const centre = (4 * 9 + 4) * 4;
    const int = reduceColorFringingInt(image, params);
    const float = reduceColorFringing(image, params);
    expect(Array.from(image.data.subarray(centre, centre + 4))).toEqual([255, 0, 255, 255]);
    expect(Array.from(int.subarray(centre, centre + 4))).toEqual([255, 0, 255, 255]);
    expect(Array.from(float.subarray(centre, centre + 4))).toEqual([0, 194, 42, 255]);
    const worst = Math.max(...[0, 1, 2].map((c) => Math.abs(int[centre + c] - float[centre + c])));
    expect(worst).toBe(255);
  });
});
